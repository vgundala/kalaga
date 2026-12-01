// Launch agents with a real TTY (stdio:inherit) — never pipe the TUI, because
// CLIs detect non-TTY stdout and degrade their UI. The trap is therefore
// store-based, not pipe-based: after the agent exits, we scan ITS OWN session
// log for the limit signature. This also lets `kala recover` work for agents
// the user launched directly, outside kala.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { resolveExecutable, resolveSpawnTarget, claudeProjectDir } from './config.ts';
import { adapterFor } from './adapters/index.ts';
import type { AgentConfig } from './config.ts';
import { isValidSessionId } from './util/sessionid.ts';

export { isValidSessionId };

/** Claude owns its own workspace-trust dialog. Kalaga's path grant does not
 *  suppress it (claude has no trustFlags). Warn before launch so a first-time
 *  "trust this folder?" prompt reads as expected, not a Kalaga bug. */
export function noteClaudeFolderTrust(agent: AgentConfig, repoDir: string = process.cwd()): void {
  if (agent.key !== 'claude') return;
  if (!fs.existsSync(claudeProjectDir(repoDir))) {
    console.error(
      "kalaga: Claude defaults to 'No, exit' on a new folder. Press Down, then Enter, to trust it — that's Claude's prompt, not Kalaga's.",
    );
    return;
  }
  console.error(
    "kalaga: Claude may ask you to trust this folder the first time — that's Claude's prompt, not Kalaga's. Choose Yes to continue.",
  );
}

function spawnAgent(resolved: string, args: string[], repoDir: string, key: string): Promise<number> {
  const target = resolveSpawnTarget(resolved, args);
  const env = { ...process.env };
  delete env.KALA_LIVE_ASK;
  return new Promise<number>((resolve) => {
    const child = spawn(target.file, target.args, {
      cwd: repoDir, stdio: 'inherit', env, shell: false,
    });
    child.on('error', (e) => { console.error(`kalaga: failed to start ${key}: ${e.message}`); resolve(127); });
    child.on('close', (code) => resolve(code ?? 0));
  });
}

/** Spawn the agent with full TTY and the handoff prompt as initial prompt.
 *  Blocks until it exits; returns its exit code.
 *  SEC-001 T4/T5: trustFlags appended only when `trust` is true (a recorded
 *  path grant). Never unconditional.
 *  SEC-001 B3: argv[0] is the once-resolved absolute path; a missing binary
 *  fails clearly instead of a raw spawn error.
 *  Most agents take a positional prompt; agy requires -i <prompt>. */
export function runAgent(agent: AgentConfig, repoDir: string, initialPrompt: string | null, trust = false): Promise<number> {
  const resolved = resolveExecutable(agent.interactive[0]);
  if (!resolved) {
    return new Promise((resolve) => {
      console.error(`kalaga: ${agent.key} binary not found (looked for '${agent.interactive[0]}') — install it or check PATH`);
      resolve(127);
    });
  }
  noteClaudeFolderTrust(agent, repoDir);
  const trustArgs = trust && agent.trustFlags.length ? agent.trustFlags : [];
  const args = [...trustArgs];
  if (initialPrompt) {
    if (agent.promptPrefix) args.push(agent.promptPrefix, initialPrompt);
    else args.push(initialPrompt);
  }
  return spawnAgent(resolved, args, repoDir, agent.key);
}

// ---------- FEAT-002: session capture + resume ----------

/** R2: vendor-native resume token. Claude jsonl names lose the suffix;
 *  other hints are already ids. Returns null if the result is not a safe id. */
export function normalizeSessionId(agent: AgentConfig, hint: string): string | null {
  const id = agent.key === 'claude' ? hint.replace(/\.jsonl$/, '') : hint;
  return isValidSessionId(id) ? id : null;
}

/** R6/R7: argv for resume-by-id (prefix flags + id), trustFlags applied by
 *  the caller via the `trust` arg to resumeAgent. Pure, testable.
 *  Caller must pass a validated id (see isValidSessionId). */
export function resumeArgv(agent: AgentConfig, id: string): string[] {
  return adapterFor(agent.key).resumeArgv(id);
}

/** R10 freshness: captured within 7 days AND (where checkable) the vendor
 *  artifact still exists. grok/cursor checks are best-effort — if the check
 *  itself fails, allow (fail open) and let the vendor error. */
export async function sessionFresh(agent: AgentConfig, repoDir: string, rec: { id: string; at: string }): Promise<boolean> {
  return adapterFor(agent.key).sessionFresh(repoDir, rec);
}

export async function resumeAgent(agent: AgentConfig, repoDir: string, id: string, trust = false): Promise<number> {
  if (!isValidSessionId(id)) {
    console.error(`kalaga: refusing resume — session id fails allowlist (flag-shaped or unsafe characters)`);
    return 2;
  }
  const resolved = resolveExecutable(agent.interactive[0]);
  if (!resolved) {
    console.error(`kalaga: ${agent.key} binary not found (looked for '${agent.interactive[0]}') — install it or check PATH`);
    return 127;
  }
  noteClaudeFolderTrust(agent, repoDir);
  const trustArgs = trust && agent.trustFlags.length ? agent.trustFlags : [];
  process.stderr.write(`kalaga → resume ${agent.key} (${id})\n`);
  return spawnAgent(resolved, [...trustArgs, ...resumeArgv(agent, id)], repoDir, agent.key);
}

// ---------- session-log tails: the raw text the trap scans after exit ----------
export { tailFile } from './adapters/store-shared.ts';
export { claudePlainFromJsonl } from './adapters/claude.ts';
export { codexPlainFromJsonl } from './adapters/codex.ts';

/** Recent session text for the trap. Empty string = nothing to scan. */
export async function lastSessionText(agent: AgentConfig, repoDir: string): Promise<string> {
  return adapterFor(agent.key).lastSessionText(repoDir);
}
