#!/usr/bin/env node
// kala — one CLI across agy / cursor / grok / claude.
//
// Commands:
//   kala                      pick an installed agent and start
//   kala status               measured per-agent usage + handoff state summary
//   kala run <agent>          launch the agent (full TTY); on exit, classify
//                             and maybe hand off
//   kala recover              back at the shell after a limit hit
//   kala switch <agent>       hand off to <agent> now
//   kala resume [agent]       reopen a captured session
//   kala init [--force]       create .kala/state.yaml from git facts
//   kala --version            print the package version
//
// Loose coupling: the app name appears in the bin shim + this file only.
// Agents are addressed by key everywhere else.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { agentFor, cursorAgentFoldsIntoGrok, isInstalled, loadHookConfig, resolveExecutable, rosterKey, stateFile } from './config.ts';
import type { AgentConfig } from './config.ts';
import { readLedger } from './ledger.ts';
import { loadState, mergeState, blankState, saveState, captureSession, isThinState, externalStateFiles, externalStateNotice, mergeExternalState } from './state/state.ts';
import type { HandoffState } from './state/state.ts';
import { currentBranch, headRev, modifiedFiles, gitSummary, resolveRepoDir, ensureGitignored } from './state/git.ts';
import { rankTakers } from './router.ts';
import { pick } from './picker.ts';
import { runAgent, lastSessionText, normalizeSessionId, resumeAgent, sessionFresh } from './launch.ts';
import { sessionHintFor } from './ledger.ts';
import { scanChunk, classifyExit } from './trap.ts';
import { hasTrustGrant, promptTrustGrant, trustStatus, revokeTrust } from './trust.ts';
import { handoffInject, nextStepHint, summaryHint, injectRichPrompt, STANDING_ORDERS, externalStateInjectLine, sanitizeHandoffField } from './prompt.ts';
import { liveAskAndMerge, shouldSkipLiveAsk } from './liveask.ts';
import { readSingleKeyOrLine } from './util/ttyask.ts';
import { parseCliArgs } from './util/cliargs.ts';

let repoDir = process.cwd();
let activeFlags = new Set<string>();
const MAX_HANDOFF_HOPS = 8;

function fmt(n: number): string { return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n); }

function show(s: string, max: number): string {
  return sanitizeHandoffField(s, max);
}

function activeStatusPatch(s: HandoffState | null): Partial<HandoffState> {
  return s?.status === 'BLOCKED' ? { status: 'IN_PROGRESS' } : {};
}

/** `cursor` names the old Cursor CLI. When that binary is Grok Build, the
 *  pool, the store, and the launch are grok. */
function foldedAgent(key: string | null): string | null {
  if (key === 'cursor' && cursorAgentFoldsIntoGrok()) {
    console.error('kalaga: cursor-agent is Grok Build; using grok');
    return 'grok';
  }
  return key;
}

function shownOwner(key: string | null | undefined): string | null {
  if (!key) return null;
  return rosterKey(key);
}

interface LaunchHookSnapshot {
  startedAtMs: number;
  beforeFiredAt: string | null;
  beforeHead: string | null;
  beforeModifiedKey: string;
}

interface LaunchResult { agent: string; exitCode: number; hookSnap?: LaunchHookSnapshot }

async function snapshotBeforeLaunch(agentKey: string): Promise<LaunchHookSnapshot> {
  let beforeFiredAt: string | null = null;
  try {
    const { loadHookState } = await import('./hook.ts');
    beforeFiredAt = loadHookState(repoDir)?.lastFiredBy?.[agentKey] ?? null;
  } catch { /* fail-soft */ }
  return {
    startedAtMs: Date.now(),
    beforeFiredAt,
    beforeHead: headRev(repoDir),
    beforeModifiedKey: modifiedFiles(repoDir).join('\0'),
  };
}

async function warnIfHookDidNotFire(agentKey: string, tail: string, snap?: LaunchHookSnapshot): Promise<void> {
  if (!snap) return;
  try {
    if (!loadHookConfig().enabled) return;
    const { SUPPORTED_HOOK_AGENTS, hooksStatus, isAgentHookInstalled, hookRelPathFor } = await import('./hooks.ts');
    if (!SUPPORTED_HOOK_AGENTS.includes(agentKey as (typeof SUPPORTED_HOOK_AGENTS)[number])) return;
    const key = agentKey as (typeof SUPPORTED_HOOK_AGENTS)[number];
    if (!isAgentHookInstalled(hooksStatus(repoDir), key)) return;

    const headChanged = headRev(repoDir) !== snap.beforeHead;
    const filesChanged = modifiedFiles(repoDir).join('\0') !== snap.beforeModifiedKey;
    const sustainedWithTail = (Date.now() - snap.startedAtMs >= 15_000) && tail.length > 0;
    if (!headChanged && !filesChanged && !sustainedWithTail) return;

    const { loadHookState } = await import('./hook.ts');
    const afterFiredAt = loadHookState(repoDir)?.lastFiredBy?.[agentKey] ?? null;
    const firedMs = afterFiredAt ? Date.parse(afterFiredAt) : Number.NaN;
    const firedThisSession = Boolean(
      afterFiredAt &&
      afterFiredAt !== snap.beforeFiredAt &&
      Number.isFinite(firedMs) &&
      firedMs >= snap.startedAtMs,
    );
    if (!firedThisSession) {
      console.error(`kalaga: warning — ${agentKey} hook (${hookRelPathFor(key)}) is installed but did not fire during this session.`);
      console.error('  The CLI may have changed its hook location/format, or project hooks may not be trusted yet. Run: kala hooks status');
    }
  } catch { /* fail-soft */ }
}

async function ensureNewRepoSetup(targetRepoDir: string, installProjectHooks: boolean, isExplicitInit: boolean): Promise<void> {
  const gi = ensureGitignored(targetRepoDir, ['.kala/']);
  if (gi === 'created') console.error('kalaga: created .gitignore with .kala/');
  else if (gi === 'appended') console.error('kalaga: added .kala/ to .gitignore');

  if (!installProjectHooks) {
    console.error('kalaga: skipped checkpoint hooks (--no-hooks); install anytime with: kala hooks install');
    return;
  }
  if (!isExplicitInit && !loadHookConfig().enabled) return;

  const { SUPPORTED_HOOK_AGENTS, installHooks, hooksStatus, anyHooksInstalled, verifyInstalledHooks } = await import('./hooks.ts');
  if (!isExplicitInit) {
    try {
      if (anyHooksInstalled(hooksStatus(targetRepoDir))) return;
    } catch { /* fail-soft */ }
  }
  const installed = SUPPORTED_HOOK_AGENTS.filter((k) => isInstalled(agentFor(k)));
  if (installed.length === 0) {
    if (isExplicitInit) {
      console.error(`kalaga: no supported agent CLIs on PATH — skipped checkpoint hooks (install later: kala hooks install --agents ${SUPPORTED_HOOK_AGENTS.join(',')})`);
    }
    return;
  }
  try {
    const res = installHooks(targetRepoDir, { agents: installed });
    console.error(`kalaga: checkpoint hooks installed for: ${res.agents.join(', ')}`);
    console.error('  (keeps .kala/state.yaml updated automatically as agents work)');
    console.error('  status: kala hooks status  ·  remove anytime: kala hooks uninstall  ·  skip on init: kala init --no-hooks');
    const warnings = verifyInstalledHooks(targetRepoDir, hooksStatus(targetRepoDir), { runCliProbe: true })
      .filter((w) => res.agents.includes(w.agent) && w.code !== 'untrusted');
    for (const w of warnings) console.error(`kalaga: warning — ${w.message}`);
  } catch (e) {
    console.error(`kalaga: warning — could not install checkpoint hooks (${(e as Error).message}); run \`kala hooks install\` to retry`);
  }
}

async function printStatus(): Promise<void> {
  const ledger = await readLedger(repoDir);
  const state = loadState(repoDir);
  const branch = show(currentBranch(repoDir) ?? '', 200);
  console.log(`kalaga · ${show(path.basename(repoDir), 200)}${branch ? ` · ${branch}` : ''}`);
  console.log('');
  let installedCount = 0;
  for (const u of ledger) {
    const owner = state?.owner && rosterKey(state.owner) === u.agent ? ' · owns handoff' : '';
    if (!u.installed) {
      const hint = u.agent === 'pi' ? ' (set PI_BIN or KALA_PI_BIN to its absolute path)' : '';
      console.log(`  ${u.agent.padEnd(8)} not installed — no CLI on PATH${hint}${owner}`);
      continue;
    }
    installedCount += 1;
    // FEAT-012 U4: measured tokens, session count, compaction count, and the
    // real context window of the model actually running. No ceiling, no
    // "left", no freshness verdict — a limit hit is the trigger, and it is not
    // predictable from token counts.
    const acc = u.exact ? 'logged' : 'est.';
    const parts: string[] = [`${u.tokens ? fmt(u.tokens) : '—'} tok`];
    if (u.sessions !== null) parts.push(`${u.sessions} sess`);
    if (u.compactions !== null) parts.push(`${u.compactions} compact`);
    if (u.contextWindow !== null) parts.push(`[ctx] ${fmt(u.contextWindow)}`);
    const model = u.model ? ` ${u.model}` : '';
    console.log(`  ${u.agent.padEnd(8)} ${parts.join(' · ')}  [${acc}]${model}${owner}`);
  }
  if (!installedCount) {
    console.log('');
    console.log('  no supported agent CLI on PATH — kala cannot launch anything yet.');
  }
  if (state) {
    const status = show(state.status, 40);
    const updated = show(state.updated, 40).slice(0, 16).replace('T', ' ');
    const goal = show(state.goal, 1000);
    const done0 = state.done?.[0] ? show(state.done[0], 300) : '';
    const next = show(state.next_step, 500);
    console.log('');
    const ownerLabel = state.owner ? rosterKey(state.owner) : '—';
    console.log(`  handoff: ${status} · owner=${ownerLabel} · ${state.modified_files.length} files · updated ${updated}`);
    console.log(`  goal: ${goal.slice(0, 80)}${goal.length > 80 ? '…' : ''}`);
    // FEAT-014: the outgoing summary is part of the contract, so it is shown.
    const sum = summaryHint(state);
    if (sum) console.log(`  ${sum.slice(0, 100)}${sum.length > 100 ? '…' : ''}`);
    const d0 = done0 ? ` — ${done0.slice(0, 60)}${done0.length > 60 ? '…' : ''}` : '';
    console.log(`  done: ${state.done?.length ? `${state.done.length}${d0}` : '—'}`);
    console.log(`  next: ${next.slice(0, 80)}`);
  } else {
    console.log('');
    console.log('  no handoff state — run: kala init');
  }
}

/** Persist the agent's current session id (if discoverable) into state.
 *  Never invents ids; best-effort, never fatal. */
async function captureFor(agentKey: string): Promise<void> {
  try {
    const cfg = agentFor(agentKey);
    const hint = await sessionHintFor(cfg, repoDir);
    if (!hint) return;
    const id = normalizeSessionId(cfg, hint);
    if (id) captureSession(repoDir, agentKey, id);
  } catch { /* capture is best-effort */ }
}

/** Best-effort absorb of repo-root external state into `.kala/state.yaml`.
 *  FEAT-009: call only at init / post-exit / handoff seams — never on the
 *  critical path that delays the first `runAgent` spawn. */
function absorbExternalState(): void {
  try {
    const external = mergeExternalState(repoDir);
    if (external) {
      mergeState(repoDir, external.patch, 'tailer');
      console.error(`  kalaga: absorbed external state from ${external.files.join(', ')} into .kala/state.yaml`);
    }
  } catch { /* fail-soft */ }
}

/** Refresh the warm state from git facts + the agent's own session tail.
 *  When `deadKey` is set (post-exit), also absorb external state (FEAT-009). */
async function refreshState(deadKey: string | null): Promise<HandoffState> {
  let text = '';
  let hit: ReturnType<typeof scanChunk> = null;
  if (deadKey) {
    const cfg = agentFor(deadKey);
    text = await lastSessionText(cfg, repoDir);
    hit = scanChunk(text.slice(-4000), cfg, null);
    if (hit) console.error(`  kalaga: limit hit — ${deadKey} (matched "${hit.matched}")`);
    absorbExternalState();
  }
  const cur = loadState(repoDir) ?? blankState(repoDir, currentBranch(repoDir));
  const limitNote = hit && deadKey ? `${deadKey} limit hit: ${hit.line}`.slice(0, 200) : null;
  if (deadKey) await captureFor(deadKey);
  return mergeState(repoDir, {
    modified_files: modifiedFiles(repoDir),
    branch: currentBranch(repoDir),
    status: deadKey ? 'BLOCKED' : cur.status,
    notes: cur.notes || gitSummary(repoDir),
    ...(limitNote && !cur.negative_constraints.includes(limitNote)
      ? { negative_constraints: [...cur.negative_constraints, limitNote] }
      : {}),
  }, 'tailer');
}

/** Resolve whether to pass trust flags for this launch.
 *  A trust-capable agent with no grant prompts once. Agents with no
 *  trust flags are never "trusted" (nothing to pass). */
async function resolveTrust(agent: AgentConfig): Promise<boolean> {
  if (!agent.trustFlags.length) return false;
  return promptTrustGrant(repoDir);
}

async function offerHandoff(deadKey: string | null): Promise<LaunchResult | null> {
  await refreshState(deadKey);
  // A limit exit means that agent is exhausted. Do not live-ask it.
  const state = loadState(repoDir) ?? blankState(repoDir, null);
  const ledger = await readLedger(repoDir);
  const recs = rankTakers(ledger, deadKey, state.owner ?? null);
  if (!recs.length) { console.error('kalaga: no agents to take over.'); return null; }
  console.error(`  ${nextStepHint(state)}`);
  const choice = await pick(recs, ledger, deadKey);
  if (choice.stay) { console.error('kalaga: staying put — nothing launched.'); return null; }
  if (choice.wait) {
    const st = loadState(repoDir);
    const rec = deadKey ? st?.sessions?.[deadKey] : undefined;
    if (deadKey && rec?.id && (await sessionFresh(agentFor(deadKey), repoDir, rec))) {
      console.error(`kalaga: when the window resets → kala resume ${deadKey}`);
    } else {
      console.error(`kalaga: staying put — will reset; rerun kala run ${deadKey} later.`);
    }
    return null;
  }
  const next = agentFor(choice.agent);
  if (choice.agent !== deadKey && choice.agent !== state.owner && isThinState(state)) {
    console.error('kalaga: handoff state looks thin — taker may drift. Tell the current CLI to update .kala/state.yaml, or rely on live-ask/hooks.');
  }
  const fromOwner = shownOwner(state.owner ?? deadKey);
  console.error(`kalaga: writing handoff state…`);
  const st = mergeState(repoDir, { owner: next.key, ...activeStatusPatch(state) }, 'tailer');
  const trust = await resolveTrust(next);
  console.error(`kalaga → launching ${next.key} now`);
  const hookSnap = await snapshotBeforeLaunch(next.key);
  const exitCode = await runAgent(next, repoDir, handoffInject(st, injectRichPrompt(), fromOwner, externalStateFiles(repoDir)), trust);
  return { agent: next.key, exitCode, hookSnap };
}

/** One-line stderr notice of how the agent exited. */
function exitNotice(agentKey: string, exitCode: number, hit: ReturnType<typeof scanChunk>, hasTail: boolean): void {
  if (hit) console.error(`  kalaga: limit hit — ${agentKey} (matched "${hit.matched}")`);
  else if (!hasTail && exitCode !== 0) console.error(`  kalaga: ${agentKey} exited (code ${exitCode}) — no session log to scan`);
  else if (exitCode !== 0) console.error(`  kalaga: ${agentKey} exited (code ${exitCode}) — no limit signature in log.`);
  else console.error(`  kalaga: ${agentKey} exited cleanly (code 0).`);
}

/** `--assume-limit` gate. On a TTY the flag alone suffices. Off-TTY the flag
 *  is ignored unless KALA_ASSUME_LIMIT=1. */
function assumeLimitFlagged(): boolean {
  if (!activeFlags.has('--assume-limit')) return false;
  if (process.stdin.isTTY) return true;
  return process.env.KALA_ASSUME_LIMIT === '1';
}

async function confirmAssumeLimit(deadKey: string, exitCode: number): Promise<boolean> {
  if (assumeLimitFlagged()) return true;
  if (!process.stdin.isTTY) return false;
  process.stderr.write(`  assume it hit its limit? [y/N] `);
  const ans = await readSingleKeyOrLine();
  const ok = ans.trim().toLowerCase() === 'y';
  if (ok) console.error(`  kalaga: limit hit assumed — ${deadKey} (code ${exitCode}, no store to verify)`);
  return ok;
}

/** Shared post-exit flow. `hop` counts handoffs already taken so a loop of
 *  limit hits cannot recurse forever. At the cap we still capture the
 *  session and refresh git facts. */
async function afterExit(agentKey: string, exitCode: number, hop = 0, hookSnap?: LaunchHookSnapshot): Promise<void> {
  await captureFor(agentKey);
  if (hop >= MAX_HANDOFF_HOPS) {
    await refreshState(null);
    console.error('kalaga: handoff hop limit reached — back to your shell.');
    return;
  }
  const cfg = agentFor(agentKey);
  const tail = (await lastSessionText(cfg, repoDir)).slice(-4000);
  await warnIfHookDidNotFire(agentKey, tail, hookSnap);
  const hit = tail ? scanChunk(tail, cfg, exitCode) : null;
  if (exitCode === 127 && !hit) {
    await refreshState(null);
    return;
  }
  const hasTail = tail !== '' && !(cfg.metadataOnlyStore && !hit) && !(assumeLimitFlagged() && !hit);
  const tier = classifyExit({ hit, exitCode, hasTail });
  exitNotice(agentKey, exitCode, hit, hasTail);

  if (tier === 'limit') {
    const launched = await offerHandoff(agentKey);
    if (launched) await afterExit(launched.agent, launched.exitCode, hop + 1, launched.hookSnap);
    return;
  }
  if (tier === 'suspect') {
    if (await confirmAssumeLimit(agentKey, exitCode)) {
      const launched = await offerHandoff(agentKey);
      if (launched) await afterExit(launched.agent, launched.exitCode, hop + 1, launched.hookSnap);
    } else await refreshState(null);
    return;
  }
  const st = await refreshState(null);
  const ledger = await readLedger(repoDir);
  // Prefer someone else. If this agent is the only one installed, fall back
  // to offering it again.
  let recs = rankTakers(ledger, agentKey, st.owner ?? null);
  if (!recs.length) recs = rankTakers(ledger, null, st.owner ?? null);
  if (!recs.length) { console.error('kalaga: nothing else to hand off to — back to your shell.'); return; }
  const choice = await pick(recs, ledger, null, {
    stayDefault: true,
    header: `  hand off, or stay?`,
  });
  if (choice.stay) { console.error('kalaga: staying put — nothing launched.'); return; }
  const next = agentFor(choice.agent);
  if (choice.agent !== st.owner && isThinState(st)) {
    console.error('kalaga: handoff state looks thin — taker may drift. Tell the current CLI to update .kala/state.yaml, or rely on live-ask/hooks.');
  }
  const fromOwner = shownOwner(st.owner);
  console.error(`kalaga: writing handoff state…`);
  const st2 = mergeState(repoDir, { owner: next.key, ...activeStatusPatch(st) });
  console.error(`  ${nextStepHint(st2)}`);
  const trust = await resolveTrust(next);
  console.error(`kalaga → launching ${next.key} now`);
  const nextSnap = await snapshotBeforeLaunch(next.key);
  const code = await runAgent(next, repoDir, handoffInject(st2, injectRichPrompt(), fromOwner, externalStateFiles(repoDir)), trust);
  await afterExit(next.key, code, hop + 1, nextSnap);
}

async function doStart(): Promise<void> {
  // Do not create .kala/state.yaml until the user actually picks an agent.
  const ledger = await readLedger(repoDir);
  const existing = loadState(repoDir);
  const installed = ledger.filter((u) => u.installed);
  if (!installed.length) {
    console.error('kalaga: no agent CLIs found on this machine (looked for agy, cursor-agent, grok, claude, codex, pi on PATH)');
    return;
  }
  const recs = rankTakers(ledger, null, existing?.owner ?? null);
  if (!recs.length) {
    console.error('kalaga: no installed agent can take over — the one that hit its limit is excluded (kala status)');
    return;
  }
  const choice = await pick(recs, ledger, null);
  if (choice.stay) { console.error('kalaga: staying put — nothing launched.'); return; }
  const next = agentFor(choice.agent);
  const fromOwner = shownOwner(existing?.owner);
  console.error(`kalaga: refreshing handoff state…`);
  const pre = await refreshState(null);
  const extra: Partial<HandoffState> = {
    ...activeStatusPatch(pre),
    modified_files: modifiedFiles(repoDir),
    branch: currentBranch(repoDir),
    notes: pre.notes || gitSummary(repoDir),
  };
  const st = mergeState(repoDir, { owner: next.key, ...extra });
  if (!existing) await ensureNewRepoSetup(repoDir, !activeFlags.has('--no-hooks'), false);
  const fresh = st.goal.startsWith('not captured');
  const trust = await resolveTrust(next);
  console.error(`kalaga → launching ${next.key} now`);
  if (fresh) console.error(`kalaga: ${STANDING_ORDERS}`);
  const external = externalStateFiles(repoDir);
  const prompt = fresh
    ? (existing ? `${STANDING_ORDERS}${external.length ? ` ${externalStateInjectLine(external)}` : ''}` : null)
    : handoffInject(st, injectRichPrompt(), fromOwner, external);
  const hookSnap = await snapshotBeforeLaunch(next.key);
  const exitCode = await runAgent(next, repoDir, prompt, trust);
  await afterExit(next.key, exitCode, 0, hookSnap);
}

async function doRun(agentKey: string): Promise<void> {
  const agent = agentFor(foldedAgent(agentKey) ?? agentKey);
  if (!resolveExecutable(agent.interactive[0])) {
    console.error(`kalaga: ${agent.key} binary not found (looked for '${agent.interactive[0]}') — install it or check PATH`);
    process.exitCode = 1;
    return;
  }
  const existed = loadState(repoDir);
  const pre = await refreshState(null);
  const fromOwner = shownOwner(existed?.owner);
  const owned = mergeState(repoDir, { owner: agent.key, ...activeStatusPatch(pre) });
  if (!existed) await ensureNewRepoSetup(repoDir, !activeFlags.has('--no-hooks'), false);
  const cold = owned.goal.startsWith('not captured');
  const external = externalStateFiles(repoDir);
  if (cold) console.error(`kalaga: ${STANDING_ORDERS}`);
  const prompt = cold
    ? (existed ? `${STANDING_ORDERS}${external.length ? ` ${externalStateInjectLine(external)}` : ''}` : null)
    : handoffInject(owned, injectRichPrompt(), fromOwner, external);
  const trust = await resolveTrust(agent);
  const hookSnap = await snapshotBeforeLaunch(agent.key);
  const exitCode = await runAgent(agent, repoDir, prompt, trust);
  await afterExit(agent.key, exitCode, 0, hookSnap);
}

async function doRecover(): Promise<void> {
  const state = loadState(repoDir);
  const ledger = await readLedger(repoDir);
  let dead: string | null = null;
  if (state?.owner) dead = state.owner;
  if (!dead) {
    const withUsage = ledger.filter((u) => u.lastUsed).sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
    if (withUsage[0]) dead = withUsage[0].agent;
  }
  if (!dead) { console.error('kalaga: no recent agent session found here — nothing to recover.'); return; }
  dead = foldedAgent(dead) ?? dead;
  const cfg = agentFor(dead);
  const tail = (await lastSessionText(cfg, repoDir)).slice(-4000);
  const hit = tail ? scanChunk(tail, cfg, null) : null;
  if (hit) {
    // verified limit hit — proceed to offerHandoff
  } else if (assumeLimitFlagged()) {
    console.error(`  kalaga: limit hit assumed — ${dead} (--assume-limit)`);
  } else if (!tail || cfg.metadataOnlyStore) {
    let ok = false;
    if (process.stdin.isTTY) {
      process.stderr.write(`  no verifiable session log for ${dead} — assume it hit its limit? [y/N] `);
      ok = (await readSingleKeyOrLine()).trim().toLowerCase() === 'y';
    }
    if (!ok) { console.error('kalaga: not assuming a limit hit — rerun with --assume-limit or confirm.'); return; }
    console.error(`  kalaga: limit hit assumed — ${dead} (no verifiable log)`);
  } else {
    console.error(`kalaga: ${dead} has no limit signature in its recent log — recover only after a limit hit.`);
    console.error('  (if it really did hit a limit, rerun with: kala recover --assume-limit)');
    return;
  }
  const launched = await offerHandoff(dead);
  if (launched) await afterExit(launched.agent, launched.exitCode, 1, launched.hookSnap);
}

async function doSwitch(agentKey: string): Promise<void> {
  agentKey = foldedAgent(agentKey) ?? agentKey;
  const agent = agentFor(agentKey);
  const pre = await refreshState(null);
  const prev = pre.owner ?? Object.keys(pre.sessions).sort((a, b) =>
    (pre.sessions[b]?.at ?? '').localeCompare(pre.sessions[a]?.at ?? ''))[0] ?? null;
  const prevRec = prev ? pre.sessions[prev] : undefined;
  if (
    prev && prev !== agentKey && isInstalled(agentFor(prev)) &&
    prevRec?.id && await sessionFresh(agentFor(prev), repoDir, prevRec)
  ) {
    const skipCheck = shouldSkipLiveAsk(repoDir, pre);
    if (skipCheck.skip) {
      console.error('  kalaga: skipping live-ask — .kala/state.yaml already checkpointed by hooks');
    } else {
      await liveAskAndMerge(agentFor(prev), repoDir, undefined, prevRec.id, hasTrustGrant(repoDir));
    }
  }
  absorbExternalState();
  const after = loadState(repoDir) ?? pre;
  if (isThinState(after)) {
    console.error('kalaga: handoff state looks thin — taker may drift. Tell the current CLI to update .kala/state.yaml, or rely on live-ask/hooks.');
  }
  if (!resolveExecutable(agent.interactive[0])) {
    console.error(`kalaga: ${agent.key} binary not found (looked for '${agent.interactive[0]}') — install it or check PATH`);
    process.exitCode = 1;
    return;
  }
  const fromOwner = shownOwner(pre.owner);
  const owned = mergeState(repoDir, { owner: agent.key, ...activeStatusPatch(after) });
  const trust = await resolveTrust(agent);
  const hookSnap = await snapshotBeforeLaunch(agent.key);
  const exitCode = await runAgent(agent, repoDir, handoffInject(owned, injectRichPrompt(), fromOwner, externalStateFiles(repoDir)), trust);
  await afterExit(agent.key, exitCode, 1, hookSnap);
}

async function doResume(agentKey: string | null): Promise<void> {
  const state = loadState(repoDir);
  const key = foldedAgent(agentKey ?? state?.owner ?? null);
  if (!key) {
    console.error('kalaga: no agent given and no owner in handoff state — usage: kala resume <agent>');
    return;
  }
  const agent = agentFor(key);
  const rec = state?.sessions?.[key];
  if (!rec?.id) {
    console.error(`kalaga: no captured session for ${key} — run it via kala first (kala run ${key})`);
    return;
  }
  if (!(await sessionFresh(agent, repoDir, rec))) {
    console.error(`kalaga: captured session for ${key} is stale (>7 days or artifact gone) — start fresh: kala run ${key}`);
    return;
  }
  if (!resolveExecutable(agent.interactive[0])) {
    console.error(`kalaga: ${agent.key} binary not found (looked for '${agent.interactive[0]}') — install it or check PATH`);
    process.exitCode = 1;
    return;
  }
  mergeState(repoDir, { owner: agent.key, ...activeStatusPatch(state) });
  const trust = await resolveTrust(agent);
  const hookSnap = await snapshotBeforeLaunch(agent.key);
  const exitCode = await resumeAgent(agent, repoDir, rec.id, trust);
  await afterExit(agent.key, exitCode, 0, hookSnap);
}

async function doInit(force: boolean, installProjectHooks = true): Promise<void> {
  const f = stateFile(repoDir);
  if (!force && fs.existsSync(f)) {
    let linked = false;
    try { linked = fs.lstatSync(f).isSymbolicLink(); } catch { linked = false; }
    if (!linked) {
      console.error('kalaga: .kala/state.yaml already exists (pass --force to reset)');
      return;
    }
  }
  const branch = currentBranch(repoDir);
  const s = blankState(repoDir, branch);
  s.modified_files = modifiedFiles(repoDir);
  s.notes = gitSummary(repoDir);
  saveState(repoDir, s);
  console.error(`kalaga: .kala/state.yaml created (branch=${branch ?? '—'}, ${s.modified_files.length} files)`);
  const external = externalStateFiles(repoDir);
  if (external.length) console.error(externalStateNotice(external));
  absorbExternalState();
  await ensureNewRepoSetup(repoDir, installProjectHooks, true);
}

function doTrust(args: string[]): void {
  const sub = args[0];
  if (sub === 'revoke') {
    const all = activeFlags.has('--all');
    revokeTrust(all ? null : (args[1] ?? null), all);
    console.error(all ? 'kalaga: all trust grants revoked' : `kalaga: trust revoked for ${args[1] ?? '(current dir)'}`);
    return;
  }
  const grants = trustStatus();
  if (!grants.length) { console.log('no trust grants — first cold launch of a trust-capable agent will ask'); return; }
  for (const g of grants) console.log(`${g.path}  (${g.granted_at.slice(0, 10)} → ${g.expires_at.slice(0, 10)})`);
}

function printVersion(): void {
  const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
  console.log(pkg.version ?? '0.0.0');
}

function printHelp(): void {
  console.log(`kalaga — local handoff across agy / cursor / grok / claude / codex / pi

  kala                      pick an installed agent and start
  kala init [--force] [--no-hooks]
                            create .kala/state.yaml + install checkpoint hooks
  kala status               measured usage per agent + handoff state
  kala run <agent>          interactive session; on exit, offer a handoff
  kala recover              trap after a limit (even if launched outside kala)
  kala switch <agent>       hand off to <agent> now
  kala resume [agent]       reopen a captured session by id (default: owner)
  kala trust [status|revoke <path>|revoke --all]
  kala hooks install [--agents claude,agy,cursor,grok,codex,pi]
                            install/merge checkpoint hooks in this repo
  kala hooks status         show installed hooks + last checkpoint age
  kala hooks uninstall      remove Kalaga hooks (preserve user hooks)
  kala --version            print version

  Flags (before or after the command):
    -v, --version           print version
    --assume-limit          on a TTY, treat a store-less exit as a limit hit
    --force                 kala init replaces an existing state file
    --no-hooks              skip automatic checkpoint hook setup on new repos / kala init
    --agents <list>         comma-separated hook agents (claude,agy,cursor,grok,codex,pi)

  Usage for Claude, Grok, Codex, and Pi is labeled [logged] (what the local
  store recorded); a separate Cursor CLI is [est.]; agy tokens stay unset.
  There is no ceiling and no "left" figure — status prints tokens, session
  count, compaction count, and Pi's [ctx] window for the active model, which is
  information, not a budget. Session ids come from ~/.gemini/antigravity-cli
  when present (resume / live-ask). PI_BIN / KALA_PI_BIN override the pi path.

  .kala/state.yaml carries one contract line: summarize what you did, show
  next_step, and ask the user to approve it or override it with their own next
  step. The agent asks you, in its own UI — kalaga renders no prompt.

  When cursor-agent and grok are the same executable, Kalaga keeps one grok
  pool. kala run cursor launches grok. A different cursor-agent binary stays
  the Cursor adapter.

  Requires Node ≥ 22.18 (LTS 22 / 24 / 26). Docs: README.md · SECURITY.md`);
}

async function main(): Promise<void> {
  const raw = process.argv.slice(2);
  if (raw[0] === '_hook') {
    const { runHookCli } = await import('./hook.ts');
    await runHookCli(raw.slice(1));
    return;
  }
  const parsed = parseCliArgs(raw);
  if (parsed.action === 'version') { printVersion(); return; }
  if (parsed.action === 'help') { printHelp(); return; }
  if (parsed.action === 'error') {
    printHelp();
    process.exitCode = 2;
    return;
  }
  activeFlags = parsed.flags;
  const { positionals, flagValues } = parsed;
  repoDir = resolveRepoDir();
  const [cmd, ...rest] = positionals;
  if (cmd !== '_hook' && (flagValues.has('--agent') || flagValues.has('--event'))) {
    printHelp();
    process.exitCode = 2;
    return;
  }
  if (cmd !== 'hooks' && flagValues.has('--agents')) {
    printHelp();
    process.exitCode = 2;
    return;
  }
  switch (cmd) {
    case '_hook': {
      const { runHookCli } = await import('./hook.ts');
      const hookArgs: string[] = [];
      const ag = flagValues.get('--agent');
      const ev = flagValues.get('--event');
      if (ag !== undefined) hookArgs.push('--agent', ag);
      if (ev !== undefined) hookArgs.push('--event', ev);
      await runHookCli(hookArgs);
      break;
    }
    case 'hooks': {
      const { runHooksCli } = await import('./hooks.ts');
      runHooksCli(rest[0], repoDir, { agents: flagValues.get('--agents') });
      break;
    }
    case 'status': await printStatus(); break;
    case 'run': if (!rest[0]) throw new Error('usage: kala run <agent>'); await doRun(rest[0]); break;
    case 'recover': await doRecover(); break;
    case 'switch': if (!rest[0]) throw new Error('usage: kala switch <agent>'); await doSwitch(rest[0]); break;
    case 'resume': await doResume(rest[0] ?? null); break;
    case 'trust': doTrust(rest); break;
    case 'init': await doInit(activeFlags.has('--force'), !activeFlags.has('--no-hooks')); break;
    case 'help':
      printHelp();
      break;
    case undefined:
      await doStart();
      break;
    default:
      printHelp();
      process.exitCode = 2;
  }
}

main().catch((e) => { console.error(`kalaga: ${e.message}`); process.exit(1); });
