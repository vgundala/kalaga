// FEAT-004: `kala hooks install|status|uninstall` — opt-in, non-destructive
// project hook management for Claude Code (`.claude/settings.local.json`) and
// Antigravity (`.agents/hooks.json`).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { agentFor, isInstalled, loadHookConfig, resolveExecutable, resolveSpawnTarget } from './config.ts';
import type { HookConfig } from './config.ts';
import { loadHookState } from './hook.ts';
import { ensureGitignored } from './state/git.ts';
import { PI_EXTENSION_REL } from './adapters/pi-hook.ts';
export { PI_EXTENSION_REL };

export type HookAgentKey = 'claude' | 'agy' | 'cursor' | 'grok' | 'codex' | 'pi';
export const SUPPORTED_HOOK_AGENTS: HookAgentKey[] = ['claude', 'agy', 'cursor', 'grok', 'codex', 'pi'];

/** FEAT-011 §6: pi has no hooks.json — it has extensions. Pi auto-discovers
 *  `.pi/extensions/<name>/*.js`, but loads it only AFTER the project is
 *  trusted, so install must say so (like Grok's /hooks-trust). */
export const PI_TRUST_HINT =
  'pi loads .pi/extensions only after the project is trusted — open pi in this folder once, answer the trust prompt, then /reload';

/** Zero policy in the shim: kalaga decides when to nudge (edit threshold,
 *  staleness, cooldown). The shim only maps pi events to kalaga events and
 *  turns the answer into a custom_message entry at a boundary pi can act on. */
function piExtensionSource(kalaBin: string): string {
  return `// Managed by kalaga (kala hooks install --agents pi). Do not edit by hand.
// No policy lives here: kalaga decides when to nudge. See PI_TRUST_HINT.
import { execFileSync } from 'node:child_process';

const BIN = ${JSON.stringify(kalaBin)};
const EVENT_MAP = {
  turn_end: 'PostToolUse',
  agent_before_settle: 'Stop',
  session_before_compact: 'PreCompact',
};

function ask(piEvent, payload) {
  try {
    const out = execFileSync(BIN, ['_hook', '--agent', 'pi', '--event', EVENT_MAP[piEvent]], {
      input: JSON.stringify(payload ?? {}),
      encoding: 'utf8',
      timeout: 5000,
    });
    const j = JSON.parse(out || '{}');
    const ctx = j && j.hookSpecificOutput ? j.hookSpecificOutput.additionalContext : (j && j.reason);
    return typeof ctx === 'string' && ctx.trim() ? ctx : null;
  } catch {
    return null;
  }
}

function entry(text, display) {
  return { type: 'custom_message', customType: 'kalaga-checkpoint', content: text, display: display !== false };
}

export default function kalagaHooksExtension(pi) {
  // Only boundary events are actionable in pi; entries/continue on other events
  // are ignored. Nudges are gated by kalaga's policy, never unconditional —
  // an unconditional continue: true is an endless loop (extensions.md).
  pi.on('turn_end', async (event) => {
    const nudge = ask('turn_end', { toolName: event && event.toolName ? event.toolName : null });
    if (!nudge) return;
    return { entries: [entry(nudge, false)], continue: true };
  });

  pi.on('agent_before_settle', async () => {
    const nudge = ask('agent_before_settle', {});
    if (!nudge) return;
    return { entries: [entry(nudge, false)], continue: true };
  });

  // Compaction is the highest-value checkpoint on any vendor: it is about to
  // collapse the transcript. Best effort — pi proceeds with compaction either way.
  pi.on('session_before_compact', async () => {
    const nudge = ask('session_before_compact', {});
    if (!nudge) return;
    return { entries: [entry(nudge, true)] };
  });
}
`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function assertDirSafe(dir: string, label: string): fs.Stats | null {
  const st = lstatOrNull(dir);
  if (st) {
    if (st.isSymbolicLink()) throw new Error(`refusing to access ${label}: ${dir} is a symlink`);
    if (!st.isDirectory()) throw new Error(`refusing to access ${label}: ${dir} is not a directory`);
  }
  return st;
}

function assertFileSafe(file: string, label: string): fs.Stats | null {
  const st = lstatOrNull(file);
  if (st) {
    if (st.isSymbolicLink()) throw new Error(`refusing to access ${label}: ${file} is a symlink`);
    if (!st.isFile()) throw new Error(`refusing to access ${label}: ${file} is not a regular file`);
  }
  return st;
}

function assertAncestorsSafe(repoDir: string, targetFile: string, label: string): void {
  assertDirSafe(repoDir, label);
  const rel = path.relative(repoDir, targetFile);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`refusing to access ${label}: ${targetFile} escapes repo root`);
  }
  const dirRel = path.dirname(rel);
  if (dirRel && dirRel !== '.') {
    let cur = repoDir;
    for (const seg of dirRel.split(path.sep)) {
      cur = path.join(cur, seg);
      const st = lstatOrNull(cur);
      if (!st) break;
      if (st.isSymbolicLink()) throw new Error(`refusing to access ${label}: ${cur} is a symlink`);
      if (!st.isDirectory()) throw new Error(`refusing to access ${label}: ${cur} is not a directory`);
    }
  }
  assertFileSafe(targetFile, label);
}

function ensureSafeDirChain(repoDir: string, dir: string, label: string): void {
  const rel = path.relative(repoDir, dir);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`refusing to access ${label}: ${dir} escapes repo root`);
  }
  assertDirSafe(repoDir, label);
  if (!rel || rel === '.') return;
  let cur = repoDir;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    const st = assertDirSafe(cur, label);
    if (!st) {
      fs.mkdirSync(cur, { mode: 0o700 });
      assertDirSafe(cur, label);
    }
  }
}

function readJsonObjectSafe(repoDir: string, file: string, label: string): { obj: Record<string, unknown>; mode: number | null; exists: boolean } {
  assertAncestorsSafe(repoDir, file, label);
  const st = lstatOrNull(file);
  if (!st) return { obj: {}, mode: null, exists: false };

  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) {
    throw new Error(`cannot parse ${label} (${file}): file is empty/invalid JSON — aborting without overwriting`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`cannot parse ${label} (${file}): ${(e as Error).message} — aborting without overwriting`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`cannot parse ${label} (${file}): top-level JSON value must be an object — aborting without overwriting`);
  }
  return { obj: parsed, mode: st.mode & 0o777, exists: true };
}

function atomicWriteJson(repoDir: string, file: string, obj: Record<string, unknown>, existingMode: number | null, label: string): void {
  const dir = path.dirname(file);
  assertAncestorsSafe(repoDir, file, label);
  ensureSafeDirChain(repoDir, dir, label);
  assertFileSafe(file, label);

  const mode = existingMode ?? 0o600;
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode, flag: 'wx' });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** POSIX single-quote shell escaping (supports spaces and special chars safely). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Resolve the real absolute path to `bin/kala` and verify executability. */
export function resolveKalaBin(): string {
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'kala');
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    throw new Error(`cannot locate bin/kala at ${candidate}`);
  }
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error(`bin/kala is not a file: ${real}`);
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(real, fs.constants.X_OK);
    } catch {
      throw new Error(`bin/kala is not executable: ${real} (run: chmod +x ${real})`);
    }
  }
  return real;
}

export function parseHookAgentsArg(raw?: string): HookAgentKey[] {
  if (raw === undefined) return [...SUPPORTED_HOOK_AGENTS];
  const parts = raw.split(',').map((s) => s.trim());
  if (!parts.length || parts.some((p) => !p)) {
    throw new Error(`invalid --agents list '${raw}' (supported: ${SUPPORTED_HOOK_AGENTS.join(', ')})`);
  }
  const out: HookAgentKey[] = [];
  for (const p of parts) {
    if (!SUPPORTED_HOOK_AGENTS.includes(p as HookAgentKey)) {
      throw new Error(`unsupported hook agent '${p}' (supported: ${SUPPORTED_HOOK_AGENTS.join(', ')})`);
    }
    const key = p as HookAgentKey;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

function claudeCommand(kalaBin: string, event: 'PostToolUse' | 'Stop'): string {
  if (process.platform === 'win32') {
    return `"${process.execPath}" "${kalaBin}" _hook --agent claude --event ${event}`;
  }
  return `${shellQuote(kalaBin)} _hook --agent claude --event ${event}`;
}

function cursorCommand(kalaBin: string, event: 'PostToolUse' | 'Stop'): string {
  if (process.platform === 'win32') {
    return `"${process.execPath}" "${kalaBin}" _hook --agent cursor --event ${event}`;
  }
  return `${shellQuote(kalaBin)} _hook --agent cursor --event ${event}`;
}

function codexCommand(kalaBin: string, event: 'PostToolUse' | 'Stop'): string {
  if (process.platform === 'win32') {
    return `"${process.execPath}" "${kalaBin}" _hook --agent codex --event ${event}`;
  }
  return `${shellQuote(kalaBin)} _hook --agent codex --event ${event}`;
}

function grokHookHandler(kalaBin: string, event: 'PostToolUse' | 'Stop', cfg: HookConfig): Record<string, unknown> {
  if (process.platform === 'win32') {
    return {
      type: 'command',
      command: process.execPath,
      args: [kalaBin, '_hook', '--agent', 'grok', '--event', event],
      timeout: cfg.timeout_seconds,
    };
  }
  return {
    type: 'command',
    command: kalaBin,
    args: ['_hook', '--agent', 'grok', '--event', event],
    timeout: cfg.timeout_seconds,
  };
}

function agyCommand(kalaBin: string, event: 'PostToolUse' | 'PreInvocation' | 'Stop'): string {
  if (process.platform === 'win32') {
    return `if exist "${kalaBin}" ("${process.execPath}" "${kalaBin}" _hook --agent agy --event ${event}) else (echo {})`;
  }
  const q = shellQuote(kalaBin);
  return `[ -x ${q} ] && ${q} _hook --agent agy --event ${event} || printf '{}'`;
}

function isKalagaHookEntry(entry: unknown, agentKey: HookAgentKey): boolean {
  if (!isPlainObject(entry)) return false;
  if (typeof entry.command === 'string' && entry.command.includes(`_hook --agent ${agentKey}`)) {
    return true;
  }
  if (Array.isArray(entry.args)) {
    const idx = entry.args.indexOf('_hook');
    if (idx >= 0 && entry.args[idx + 1] === '--agent' && entry.args[idx + 2] === agentKey) {
      return true;
    }
  }
  return false;
}

function isKalagaClaudeHook(entry: unknown): boolean {
  return isKalagaHookEntry(entry, 'claude');
}

function stripKalagaFromFlatList(list: unknown, agentKey: HookAgentKey): { next: unknown[]; removed: number } {
  if (!Array.isArray(list)) return { next: [], removed: 0 };
  const next = list.filter((entry) => !isKalagaHookEntry(entry, agentKey));
  return { next, removed: list.length - next.length };
}

function stripKalagaFromClaudeEventList(list: unknown): { next: unknown[]; removed: number } {
  if (!Array.isArray(list)) return { next: [], removed: 0 };
  const next: unknown[] = [];
  let removed = 0;
  for (const group of list) {
    if (isPlainObject(group) && Array.isArray(group.hooks)) {
      const kept = group.hooks.filter((h) => !isKalagaClaudeHook(h));
      const delta = group.hooks.length - kept.length;
      removed += delta;
      if (kept.length > 0) {
        next.push({ ...group, hooks: kept });
      } else if (delta === 0) {
        // Preserve empty non-Kalaga user groups untouched.
        next.push(group);
      }
    } else {
      next.push(group);
    }
  }
  return { next, removed };
}

function installClaudeHooks(repoDir: string, kalaBin: string, cfg: HookConfig): void {
  const file = path.join(repoDir, '.claude', 'settings.local.json');
  const { obj, mode } = readJsonObjectSafe(repoDir, file, '.claude/settings.local.json');

  let hooksObj: Record<string, unknown>;
  if (obj.hooks === undefined) {
    hooksObj = {};
  } else if (isPlainObject(obj.hooks)) {
    hooksObj = { ...obj.hooks };
  } else {
    throw new Error(`cannot merge .claude/settings.local.json: "hooks" must be an object`);
  }

  for (const ev of ['PostToolUse', 'Stop'] as const) {
    if (hooksObj[ev] !== undefined && !Array.isArray(hooksObj[ev])) {
      throw new Error(`cannot merge .claude/settings.local.json: "hooks.${ev}" must be an array`);
    }
  }

  const post = stripKalagaFromClaudeEventList(hooksObj.PostToolUse).next;
  post.push({
    matcher: 'Edit|Write|MultiEdit|Bash',
    hooks: [
      {
        type: 'command',
        command: claudeCommand(kalaBin, 'PostToolUse'),
        timeout: cfg.timeout_seconds,
      },
    ],
  });

  const stop = stripKalagaFromClaudeEventList(hooksObj.Stop).next;
  stop.push({
    hooks: [
      {
        type: 'command',
        command: claudeCommand(kalaBin, 'Stop'),
        timeout: cfg.timeout_seconds,
      },
    ],
  });

  hooksObj.PostToolUse = post;
  hooksObj.Stop = stop;
  const nextObj: Record<string, unknown> = { ...obj, hooks: hooksObj };
  atomicWriteJson(repoDir, file, nextObj, mode, '.claude/settings.local.json');
}

function uninstallClaudeHooks(repoDir: string): boolean {
  const file = path.join(repoDir, '.claude', 'settings.local.json');
  const { obj, mode, exists } = readJsonObjectSafe(repoDir, file, '.claude/settings.local.json');
  if (!exists) return false;
  if (!isPlainObject(obj.hooks)) return false;

  const hooksObj: Record<string, unknown> = { ...obj.hooks };
  let totalRemoved = 0;

  for (const ev of ['PostToolUse', 'Stop'] as const) {
    if (hooksObj[ev] === undefined) continue;
    const { next, removed } = stripKalagaFromClaudeEventList(hooksObj[ev]);
    if (removed > 0) {
      totalRemoved += removed;
      if (next.length > 0) hooksObj[ev] = next;
      else delete hooksObj[ev];
    }
  }

  if (totalRemoved === 0) return false;

  const nextObj: Record<string, unknown> = { ...obj };
  if (Object.keys(hooksObj).length > 0) nextObj.hooks = hooksObj;
  else delete nextObj.hooks;

  atomicWriteJson(repoDir, file, nextObj, mode, '.claude/settings.local.json');
  return true;
}

export function isGitRepo(repoDir: string): boolean {
  const res = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: repoDir,
    encoding: 'utf8',
  });
  return res.status === 0 && res.stdout.trim() === 'true';
}

export function isPathGitignored(repoDir: string, relPath: string): boolean {
  const res = spawnSync('git', ['check-ignore', '-q', relPath], {
    cwd: repoDir,
    encoding: 'utf8',
  });
  return res.status === 0;
}

/** Auto-ignore a machine-local hook file: create/append `.gitignore`
 *  (pre-`git init` the file is absorbed into the repo later). True only when
 *  it could not be handled (e.g. `.gitignore` is a symlink) and the user
 *  still needs the manual warning. */
function ensureHookGitignored(repoDir: string, relPath: string): boolean {
  const how = ensureGitignored(repoDir, [relPath]);
  if (how === 'created' || how === 'appended') {
    console.error(`kalaga: added ${relPath} to .gitignore${how === 'created' ? ' (created)' : ''}`);
    return false;
  }
  if (how === 'ok' || isPathGitignored(repoDir, relPath)) return false;
  console.error(`kalaga: warning — ${relPath} is not gitignored; add it to .gitignore or .git/info/exclude so machine-local paths are not committed.`);
  return true;
}

function installAgyHooks(repoDir: string, kalaBin: string, cfg: HookConfig): { gitignoreWarning: boolean } {
  const file = path.join(repoDir, '.agents', 'hooks.json');
  const { obj, mode } = readJsonObjectSafe(repoDir, file, '.agents/hooks.json');

  const nextObj: Record<string, unknown> = {
    ...obj,
    'kalaga-checkpoint': {
      PostToolUse: [
        {
          matcher: 'edit_file|write_file|run_command',
          hooks: [
            {
              type: 'command',
              command: agyCommand(kalaBin, 'PostToolUse'),
              timeout: cfg.timeout_seconds,
            },
          ],
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: agyCommand(kalaBin, 'PreInvocation'),
          timeout: cfg.timeout_seconds,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: agyCommand(kalaBin, 'Stop'),
          timeout: cfg.timeout_seconds,
        },
      ],
    },
  };

  atomicWriteJson(repoDir, file, nextObj, mode, '.agents/hooks.json');
  return { gitignoreWarning: ensureHookGitignored(repoDir, '.agents/hooks.json') };
}

function installCursorHooks(repoDir: string, kalaBin: string, cfg: HookConfig): { gitignoreWarning: boolean } {
  const file = path.join(repoDir, '.cursor', 'hooks.json');
  const { obj, mode } = readJsonObjectSafe(repoDir, file, '.cursor/hooks.json');

  let hooksObj: Record<string, unknown>;
  if (obj.hooks === undefined) {
    hooksObj = {};
  } else if (isPlainObject(obj.hooks)) {
    hooksObj = { ...obj.hooks };
  } else {
    throw new Error('cannot merge .cursor/hooks.json: "hooks" must be an object');
  }

  for (const ev of ['postToolUse', 'stop'] as const) {
    if (hooksObj[ev] !== undefined && !Array.isArray(hooksObj[ev])) {
      throw new Error(`cannot merge .cursor/hooks.json: "hooks.${ev}" must be an array`);
    }
  }

  const post = stripKalagaFromFlatList(hooksObj.postToolUse, 'cursor').next;
  post.push({
    matcher: 'Write|Edit|Shell|StrReplace|Delete',
    command: cursorCommand(kalaBin, 'PostToolUse'),
    timeout: cfg.timeout_seconds,
  });

  const stop = stripKalagaFromFlatList(hooksObj.stop, 'cursor').next;
  stop.push({
    command: cursorCommand(kalaBin, 'Stop'),
    timeout: cfg.timeout_seconds,
  });

  hooksObj.postToolUse = post;
  hooksObj.stop = stop;
  const nextObj: Record<string, unknown> = {
    version: typeof obj.version === 'number' ? obj.version : 1,
    ...obj,
    hooks: hooksObj,
  };
  atomicWriteJson(repoDir, file, nextObj, mode, '.cursor/hooks.json');
  return { gitignoreWarning: ensureHookGitignored(repoDir, '.cursor/hooks.json') };
}

function uninstallCursorHooks(repoDir: string): boolean {
  const file = path.join(repoDir, '.cursor', 'hooks.json');
  const { obj, mode, exists } = readJsonObjectSafe(repoDir, file, '.cursor/hooks.json');
  if (!exists || !isPlainObject(obj.hooks)) return false;

  const hooksObj: Record<string, unknown> = { ...obj.hooks };
  let totalRemoved = 0;
  for (const ev of ['postToolUse', 'stop'] as const) {
    if (hooksObj[ev] === undefined) continue;
    const { next, removed } = stripKalagaFromFlatList(hooksObj[ev], 'cursor');
    if (removed > 0) {
      totalRemoved += removed;
      if (next.length > 0) hooksObj[ev] = next;
      else delete hooksObj[ev];
    }
  }
  if (totalRemoved === 0) return false;

  const nextObj: Record<string, unknown> = { ...obj };
  if (Object.keys(hooksObj).length > 0) nextObj.hooks = hooksObj;
  else delete nextObj.hooks;

  atomicWriteJson(repoDir, file, nextObj, mode, '.cursor/hooks.json');
  return true;
}

const GROK_HOOK_REL = '.grok/hooks/kalaga-checkpoint.json';

function stripKalagaFromGroupedList(list: unknown, agentKey: HookAgentKey): { next: unknown[]; removed: number } {
  if (!Array.isArray(list)) return { next: [], removed: 0 };
  const next: unknown[] = [];
  let removed = 0;
  for (const group of list) {
    if (isPlainObject(group) && Array.isArray(group.hooks)) {
      const kept = group.hooks.filter((h) => !isKalagaHookEntry(h, agentKey));
      const delta = group.hooks.length - kept.length;
      removed += delta;
      if (kept.length > 0) next.push({ ...group, hooks: kept });
      else if (delta === 0) next.push(group);
    } else {
      next.push(group);
    }
  }
  return { next, removed };
}

function installGrokHooks(repoDir: string, kalaBin: string, cfg: HookConfig): { gitignoreWarning: boolean } {
  const file = path.join(repoDir, '.grok', 'hooks', 'kalaga-checkpoint.json');
  const { obj, mode } = readJsonObjectSafe(repoDir, file, GROK_HOOK_REL);

  let hooksObj: Record<string, unknown>;
  if (obj.hooks === undefined) {
    hooksObj = {};
  } else if (isPlainObject(obj.hooks)) {
    hooksObj = { ...obj.hooks };
  } else {
    throw new Error(`cannot merge ${GROK_HOOK_REL}: "hooks" must be an object`);
  }

  for (const ev of ['PostToolUse', 'Stop'] as const) {
    if (hooksObj[ev] !== undefined && !Array.isArray(hooksObj[ev])) {
      throw new Error(`cannot merge ${GROK_HOOK_REL}: "hooks.${ev}" must be an array`);
    }
  }

  const post = stripKalagaFromGroupedList(hooksObj.PostToolUse, 'grok').next;
  post.push({
    matcher: 'Edit|Write|MultiEdit|Bash|search_replace|write|run_terminal_command',
    hooks: [grokHookHandler(kalaBin, 'PostToolUse', cfg)],
  });

  const stop = stripKalagaFromGroupedList(hooksObj.Stop, 'grok').next;
  stop.push({
    hooks: [grokHookHandler(kalaBin, 'Stop', cfg)],
  });

  hooksObj.PostToolUse = post;
  hooksObj.Stop = stop;
  const nextObj: Record<string, unknown> = { ...obj, hooks: hooksObj };
  atomicWriteJson(repoDir, file, nextObj, mode, GROK_HOOK_REL);
  console.error('kalaga: note — Grok skips project hooks until this folder is trusted (/hooks-trust in Grok).');
  return { gitignoreWarning: ensureHookGitignored(repoDir, GROK_HOOK_REL) };
}

function uninstallGrokHooks(repoDir: string): boolean {
  const file = path.join(repoDir, '.grok', 'hooks', 'kalaga-checkpoint.json');
  const { obj, mode, exists } = readJsonObjectSafe(repoDir, file, GROK_HOOK_REL);
  if (!exists || !isPlainObject(obj.hooks)) return false;

  const hooksObj: Record<string, unknown> = { ...obj.hooks };
  let totalRemoved = 0;
  for (const ev of ['PostToolUse', 'Stop'] as const) {
    if (hooksObj[ev] === undefined) continue;
    const { next, removed } = stripKalagaFromGroupedList(hooksObj[ev], 'grok');
    if (removed > 0) {
      totalRemoved += removed;
      if (next.length > 0) hooksObj[ev] = next;
      else delete hooksObj[ev];
    }
  }
  if (totalRemoved === 0) return false;

  const nextObj: Record<string, unknown> = { ...obj };
  if (Object.keys(hooksObj).length > 0) nextObj.hooks = hooksObj;
  else delete nextObj.hooks;

  if (Object.keys(nextObj).length === 0) {
    assertAncestorsSafe(repoDir, file, GROK_HOOK_REL);
    fs.unlinkSync(file);
  } else {
    atomicWriteJson(repoDir, file, nextObj, mode, GROK_HOOK_REL);
  }
  return true;
}

const CODEX_HOOK_REL = '.codex/hooks.json';

function installCodexHooks(repoDir: string, kalaBin: string, cfg: HookConfig): { gitignoreWarning: boolean } {
  const file = path.join(repoDir, '.codex', 'hooks.json');
  const { obj, mode } = readJsonObjectSafe(repoDir, file, CODEX_HOOK_REL);

  let hooksObj: Record<string, unknown>;
  if (obj.hooks === undefined) {
    hooksObj = {};
  } else if (isPlainObject(obj.hooks)) {
    hooksObj = { ...obj.hooks };
  } else {
    throw new Error(`cannot merge ${CODEX_HOOK_REL}: "hooks" must be an object`);
  }

  for (const ev of ['PostToolUse', 'Stop'] as const) {
    if (hooksObj[ev] !== undefined && !Array.isArray(hooksObj[ev])) {
      throw new Error(`cannot merge ${CODEX_HOOK_REL}: "hooks.${ev}" must be an array`);
    }
  }

  const post = stripKalagaFromGroupedList(hooksObj.PostToolUse, 'codex').next;
  post.push({
    matcher: 'Bash|apply_patch|exec_command|Edit|Write|MultiEdit',
    hooks: [
      {
        type: 'command',
        command: codexCommand(kalaBin, 'PostToolUse'),
        timeout: cfg.timeout_seconds,
      },
    ],
  });

  const stop = stripKalagaFromGroupedList(hooksObj.Stop, 'codex').next;
  stop.push({
    hooks: [
      {
        type: 'command',
        command: codexCommand(kalaBin, 'Stop'),
        timeout: cfg.timeout_seconds,
      },
    ],
  });

  hooksObj.PostToolUse = post;
  hooksObj.Stop = stop;
  const nextObj: Record<string, unknown> = { ...obj, hooks: hooksObj };
  atomicWriteJson(repoDir, file, nextObj, mode, CODEX_HOOK_REL);
  return { gitignoreWarning: ensureHookGitignored(repoDir, CODEX_HOOK_REL) };
}

function uninstallCodexHooks(repoDir: string): boolean {
  const file = path.join(repoDir, '.codex', 'hooks.json');
  const { obj, mode, exists } = readJsonObjectSafe(repoDir, file, CODEX_HOOK_REL);
  if (!exists || !isPlainObject(obj.hooks)) return false;

  const hooksObj: Record<string, unknown> = { ...obj.hooks };
  let totalRemoved = 0;
  for (const ev of ['PostToolUse', 'Stop'] as const) {
    if (hooksObj[ev] === undefined) continue;
    const { next, removed } = stripKalagaFromGroupedList(hooksObj[ev], 'codex');
    if (removed > 0) {
      totalRemoved += removed;
      if (next.length > 0) hooksObj[ev] = next;
      else delete hooksObj[ev];
    }
  }
  if (totalRemoved === 0) return false;

  const nextObj: Record<string, unknown> = { ...obj };
  if (Object.keys(hooksObj).length > 0) nextObj.hooks = hooksObj;
  else delete nextObj.hooks;

  if (Object.keys(nextObj).length === 0) {
    assertAncestorsSafe(repoDir, file, CODEX_HOOK_REL);
    fs.unlinkSync(file);
  } else {
    atomicWriteJson(repoDir, file, nextObj, mode, CODEX_HOOK_REL);
  }
  return true;
}

function uninstallAgyHooks(repoDir: string): boolean {
  const file = path.join(repoDir, '.agents', 'hooks.json');
  const { obj, mode, exists } = readJsonObjectSafe(repoDir, file, '.agents/hooks.json');
  if (!exists) return false;
  if (!Object.prototype.hasOwnProperty.call(obj, 'kalaga-checkpoint')) return false;

  const nextObj: Record<string, unknown> = { ...obj };
  delete nextObj['kalaga-checkpoint'];
  atomicWriteJson(repoDir, file, nextObj, mode, '.agents/hooks.json');
  return true;
}

export function defaultInstallAgents(): HookAgentKey[] {
  const installed = SUPPORTED_HOOK_AGENTS.filter((k) => isInstalled(agentFor(k)));
  if (installed.length === 0) {
    throw new Error(
      `no supported hook agents found on PATH (${SUPPORTED_HOOK_AGENTS.join(', ')}); pass --agents ${SUPPORTED_HOOK_AGENTS.join(',')} to install anyway`,
    );
  }
  return installed;
}

const PI_EXTENSION_LEGACY_RELS = [
  '.pi/extensions/kalaga-checkpoint/index.js',
  '.pi/extensions/kalaga-hooks-extension/index.js',
];

function removeManagedPiExtension(repoDir: string, rel: string): void {
  const file = path.join(repoDir, rel);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.includes('Managed by kalaga')) return;
    fs.unlinkSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

function installPiHooks(repoDir: string, kalaBin: string, _cfg: HookConfig): { gitignoreWarning: boolean } {
  for (const rel of PI_EXTENSION_LEGACY_RELS) removeManagedPiExtension(repoDir, rel);
  const file = path.join(repoDir, PI_EXTENSION_REL);
  assertAncestorsSafe(repoDir, file, PI_EXTENSION_REL);
  ensureSafeDirChain(repoDir, path.dirname(file), PI_EXTENSION_REL);
  fs.writeFileSync(file, piExtensionSource(kalaBin), { mode: 0o644 });
  return { gitignoreWarning: ensureHookGitignored(repoDir, PI_EXTENSION_REL) };
}

function uninstallPiHooks(repoDir: string): boolean {
  let removed = false;
  const candidates = [PI_EXTENSION_REL, ...PI_EXTENSION_LEGACY_RELS];
  for (const rel of candidates) {
    const file = path.join(repoDir, rel);
    let st: fs.Stats | null;
    try { st = lstatOrNull(file); } catch { continue; }
    if (!st) continue;
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.includes('Managed by kalaga')) continue;
    fs.unlinkSync(file);
    removed = true;
  }
  return removed;
}

export function installHooks(
  repoDir: string,
  opts: { agents?: HookAgentKey[]; kalaBin?: string; config?: HookConfig } = {},
): { agents: HookAgentKey[]; kalaBin: string; agyGitignoreWarning: boolean; cursorGitignoreWarning: boolean; grokGitignoreWarning: boolean; codexGitignoreWarning: boolean; piGitignoreWarning: boolean } {
  const agents = opts.agents ?? defaultInstallAgents();
  if (agents.length === 0) {
    throw new Error(`no hook agents specified (supported: ${SUPPORTED_HOOK_AGENTS.join(', ')})`);
  }
  const kalaBin = opts.kalaBin ?? resolveKalaBin();
  const cfg = opts.config ?? loadHookConfig();
  const gitignoreWarning: Record<HookAgentKey, boolean> = {
    claude: false, agy: false, cursor: false, grok: false, codex: false, pi: false,
  };
  const installByAgent: Record<HookAgentKey, (repo: string, bin: string, hookCfg: HookConfig) => { gitignoreWarning: boolean }> = {
    claude: (repo, bin, hookCfg) => { installClaudeHooks(repo, bin, hookCfg); return { gitignoreWarning: false }; },
    agy: installAgyHooks,
    cursor: installCursorHooks,
    grok: installGrokHooks,
    codex: installCodexHooks,
    pi: installPiHooks,
  };
  for (const agent of agents) {
    gitignoreWarning[agent] = installByAgent[agent](repoDir, kalaBin, cfg).gitignoreWarning;
  }
  return {
    agents,
    kalaBin,
    agyGitignoreWarning: gitignoreWarning.agy,
    cursorGitignoreWarning: gitignoreWarning.cursor,
    grokGitignoreWarning: gitignoreWarning.grok,
    codexGitignoreWarning: gitignoreWarning.codex,
    piGitignoreWarning: gitignoreWarning.pi,
  };
}

export function uninstallHooks(
  repoDir: string,
  opts: { agents?: HookAgentKey[] } = {},
): { removed: HookAgentKey[] } {
  const agents = opts.agents ?? [...SUPPORTED_HOOK_AGENTS];
  const removed: HookAgentKey[] = [];
  const uninstallByAgent: Record<HookAgentKey, (repo: string) => boolean> = {
    claude: uninstallClaudeHooks,
    agy: uninstallAgyHooks,
    cursor: uninstallCursorHooks,
    grok: uninstallGrokHooks,
    codex: uninstallCodexHooks,
    pi: uninstallPiHooks,
  };
  for (const agent of agents) {
    if (uninstallByAgent[agent](repoDir)) removed.push(agent);
  }
  return { removed };
}

export interface HooksStatusReport {
  claudeInstalled: boolean;
  claudeEvents: string[];
  claudeError: string | null;
  agyInstalled: boolean;
  agyError: string | null;
  cursorInstalled: boolean;
  cursorEvents: string[];
  cursorError: string | null;
  grokInstalled: boolean;
  grokEvents: string[];
  grokError: string | null;
  codexInstalled: boolean;
  codexEvents: string[];
  codexError: string | null;
  piInstalled: boolean;
  piEvents: string[];
  piError: string | null;
  stateExists: boolean;
  stateAgeMs: number | null;
  editsSinceCheckpoint: number;
  lastNudgeAt: string | null;
  lastFiredBy: Record<string, string>;
  config: HookConfig;
}

export type HookWarningCode = 'missing_bin' | 'cli_not_loaded' | 'untrusted' | 'legacy_path';

export interface HookWarning {
  agent: HookAgentKey;
  code: HookWarningCode;
  message: string;
}

export function isAgentHookInstalled(st: HooksStatusReport, agent: HookAgentKey): boolean {
  switch (agent) {
    case 'claude': return st.claudeInstalled;
    case 'agy': return st.agyInstalled;
    case 'cursor': return st.cursorInstalled;
    case 'grok': return st.grokInstalled;
    case 'codex': return st.codexInstalled;
    case 'pi': return st.piInstalled;
  }
}

export function anyHooksInstalled(st: HooksStatusReport): boolean {
  return SUPPORTED_HOOK_AGENTS.some((k) => isAgentHookInstalled(st, k));
}

export function hookRelPathFor(agent: HookAgentKey): string {
  switch (agent) {
    case 'claude': return '.claude/settings.local.json';
    case 'agy': return '.agents/hooks.json';
    case 'cursor': return '.cursor/hooks.json';
    case 'grok': return GROK_HOOK_REL;
    case 'codex': return CODEX_HOOK_REL;
    case 'pi': return PI_EXTENSION_REL;
  }
}

function extractBinFromCommand(cmd: string): string | null {
  const idx = cmd.indexOf('_hook --agent');
  if (idx <= 0) return null;
  const prefix = cmd.slice(0, idx).trimEnd();
  if (!prefix) return null;
  // POSIX single-quoted token: '/path/with '\''quote'\'''
  if (prefix.endsWith("'")) {
    let i = prefix.length - 2;
    while (i >= 0) {
      if (prefix[i] === "'") {
        // Check escaped '\'' sequence going backward
        if (i >= 2 && prefix[i - 1] === '\\' && prefix[i - 2] === "'") {
          i -= 3;
          continue;
        }
        return prefix.slice(i + 1, -1).replace(/'\\''/g, "'");
      }
      i -= 1;
    }
  }
  // Windows double-quoted token: "C:\...\bin\kala"
  if (prefix.endsWith('"')) {
    const start = prefix.lastIndexOf('"', prefix.length - 2);
    if (start >= 0) return prefix.slice(start + 1, -1);
  }
  // Unquoted fallback: last whitespace-delimited token
  const parts = prefix.split(/\s+/);
  return parts[parts.length - 1] || null;
}

function findKalagaCommandInGrouped(obj: Record<string, unknown>, agent: HookAgentKey): Record<string, unknown> | null {
  if (!isPlainObject(obj.hooks)) return null;
  for (const list of Object.values(obj.hooks)) {
    if (!Array.isArray(list)) continue;
    for (const group of list) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      for (const h of group.hooks) {
        if (isKalagaHookEntry(h, agent) && isPlainObject(h)) return h;
      }
    }
  }
  return null;
}

function extractInstalledHookBin(repoDir: string, agent: HookAgentKey): string | null {
  const rel = hookRelPathFor(agent);
  const file = path.join(repoDir, rel);
  try {
    if (agent === 'pi') {
      const st = lstatOrNull(file);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) return null;
      const raw = fs.readFileSync(file, 'utf8');
      const m = raw.match(/const BIN = ("(?:\\.|[^"\\])*");/);
      if (!m) return null;
      const parsed = JSON.parse(m[1]) as unknown;
      return typeof parsed === 'string' && parsed ? parsed : null;
    }
    const { obj, exists } = readJsonObjectSafe(repoDir, file, rel);
    if (!exists) return null;
    if (agent === 'grok') {
      const h = findKalagaCommandInGrouped(obj, 'grok');
      if (!h) return null;
      if (Array.isArray(h.args)) {
        const hookIdx = h.args.indexOf('_hook');
        if (hookIdx === 1 && typeof h.args[0] === 'string' && h.args[0]) return h.args[0];
      }
      return typeof h.command === 'string' && h.command ? h.command : null;
    }
    if (agent === 'claude' || agent === 'codex') {
      const h = findKalagaCommandInGrouped(obj, agent);
      return h && typeof h.command === 'string' ? extractBinFromCommand(h.command) : null;
    }
    if (agent === 'cursor') {
      if (!isPlainObject(obj.hooks)) return null;
      for (const list of Object.values(obj.hooks)) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          if (isKalagaHookEntry(entry, 'cursor') && isPlainObject(entry) && typeof entry.command === 'string') {
            return extractBinFromCommand(entry.command);
          }
        }
      }
      return null;
    }
    if (agent === 'agy') {
      const kc = obj['kalaga-checkpoint'];
      if (!isPlainObject(kc)) return null;
      for (const list of Object.values(kc)) {
        if (!Array.isArray(list)) continue;
        for (const group of list) {
          if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
          for (const h of group.hooks) {
            if (isKalagaHookEntry(h, 'agy') && isPlainObject(h) && typeof h.command === 'string') {
              return extractBinFromCommand(h.command);
            }
          }
        }
      }
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

function probeGrokInspectHooks(repoDir: string): { projectTrusted: boolean | null; loadedKalaga: boolean | null } {
  const grokBin = resolveExecutable(agentFor('grok').interactive[0]);
  if (!grokBin) return { projectTrusted: null, loadedKalaga: null };
  try {
    const target = resolveSpawnTarget(grokBin, ['inspect', '--json']);
    const res = spawnSync(target.file, target.args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    if (res.status !== 0 || !res.stdout) return { projectTrusted: null, loadedKalaga: null };
    const parsed = JSON.parse(res.stdout) as unknown;
    if (!isPlainObject(parsed)) return { projectTrusted: null, loadedKalaga: null };
    const projectTrusted = typeof parsed.projectTrusted === 'boolean' ? parsed.projectTrusted : null;
    let loadedKalaga: boolean | null = null;
    if (Array.isArray(parsed.hooks)) {
      loadedKalaga = parsed.hooks.some((h) => {
        if (!isPlainObject(h)) return false;
        const src = isPlainObject(h.source) ? h.source : null;
        if (src?.type !== 'project') return false;
        const srcPath = typeof src.path === 'string' ? src.path.replace(/\\/g, '/') : '';
        const target = typeof h.target === 'string' ? h.target : '';
        return srcPath.includes('.grok/hooks') || /kala/i.test(target);
      });
    }
    return { projectTrusted, loadedKalaga };
  } catch {
    return { projectTrusted: null, loadedKalaga: null };
  }
}

const LEGACY_HOOK_CANDIDATES: ReadonlyArray<{ agent: HookAgentKey; rel: string }> = [
  { agent: 'grok', rel: '.grok/hooks.json' },
  { agent: 'pi', rel: '.pi/extensions/kalaga-checkpoint/index.js' },
  { agent: 'pi', rel: '.pi/extensions/kalaga-hooks-extension/index.js' },
  { agent: 'claude', rel: '.claude/hooks.json' },
];

/** Verify installed hooks aren't broken, orphaned at legacy paths, or silently
 *  ignored by the vendor CLI. Fail-soft: never throws. */
export function verifyInstalledHooks(
  repoDir: string,
  st: HooksStatusReport = hooksStatus(repoDir),
  opts: { runCliProbe?: boolean } = {},
): HookWarning[] {
  const warnings: HookWarning[] = [];

  for (const agent of SUPPORTED_HOOK_AGENTS) {
    if (!isAgentHookInstalled(st, agent)) continue;
    const binPath = extractInstalledHookBin(repoDir, agent);
    if (binPath && !fs.existsSync(binPath)) {
      warnings.push({
        agent,
        code: 'missing_bin',
        message: `${agent} hook (${hookRelPathFor(agent)}) points to missing kala binary (${binPath}) — run: kala hooks install --agents ${agent}`,
      });
    }
  }

  for (const cand of LEGACY_HOOK_CANDIDATES) {
    try {
      const full = path.join(repoDir, cand.rel);
      const fst = lstatOrNull(full);
      if (!fst || fst.isSymbolicLink() || !fst.isFile() || fst.size > 64 * 1024) continue;
      const raw = fs.readFileSync(full, 'utf8');
      if (raw.includes('_hook --agent') || raw.includes('Managed by kalaga')) {
        warnings.push({
          agent: cand.agent,
          code: 'legacy_path',
          message: `found Kalaga hook at legacy/wrong path (${cand.rel}) instead of ${hookRelPathFor(cand.agent)} — run: kala hooks install --agents ${cand.agent}`,
        });
      }
    } catch { /* ignore */ }
  }

  if (opts.runCliProbe !== false && st.grokInstalled && !st.grokError) {
    const probe = probeGrokInspectHooks(repoDir);
    if (probe.projectTrusted === false) {
      warnings.push({
        agent: 'grok',
        code: 'untrusted',
        message: 'Grok has not trusted this folder yet — project hooks are skipped until you run /hooks-trust in Grok',
      });
    } else if (probe.projectTrusted === true && probe.loadedKalaga === false) {
      warnings.push({
        agent: 'grok',
        code: 'cli_not_loaded',
        message: `Grok did not load ${GROK_HOOK_REL} — Grok CLI may have changed its hook path or schema`,
      });
    }
  }

  return warnings;
}

function shortStatusError(err: unknown, label: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  const cleaned = msg
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*—\s*aborting without overwriting$/, '')
    .trim();
  if (cleaned.endsWith('is a symlink')) return `${label} is a symlink`;
  if (cleaned.endsWith('is not a directory')) return `${path.dirname(label)} is not a directory`;
  if (cleaned.endsWith('is not a regular file')) return `${label} is not a regular file`;
  const colonIdx = cleaned.indexOf(': ');
  const concise = colonIdx >= 0 ? cleaned.slice(colonIdx + 2).trim() : cleaned;
  return (concise || cleaned || 'unknown error').slice(0, 120);
}

function countGroupedEvents(obj: Record<string, unknown>, agentKey: HookAgentKey, eventNames: readonly string[]): string[] {
  if (!isPlainObject(obj.hooks)) return [];
  const events: string[] = [];
  for (const ev of eventNames) {
    const list = obj.hooks[ev];
    if (!Array.isArray(list)) continue;
    const found = list.some(
      (g) => isPlainObject(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isKalagaHookEntry(h, agentKey)),
    );
    if (found) events.push(ev);
  }
  return events;
}

function countCursorEvents(obj: Record<string, unknown>): string[] {
  if (!isPlainObject(obj.hooks)) return [];
  const events: string[] = [];
  for (const [ev, label] of [['postToolUse', 'PostToolUse'], ['stop', 'Stop']] as const) {
    const list = obj.hooks[ev];
    if (!Array.isArray(list)) continue;
    if (list.some((entry) => isKalagaHookEntry(entry, 'cursor'))) events.push(label);
  }
  return events;
}

export function hooksStatus(repoDir: string, nowMs = Date.now()): HooksStatusReport {
  const claudeFile = path.join(repoDir, '.claude', 'settings.local.json');
  let claudeEvents: string[] = [];
  let claudeError: string | null = null;
  try {
    const claudeParsed = readJsonObjectSafe(repoDir, claudeFile, '.claude/settings.local.json');
    claudeEvents = claudeParsed.exists ? countGroupedEvents(claudeParsed.obj, 'claude', ['PostToolUse', 'Stop']) : [];
  } catch (e) {
    claudeError = shortStatusError(e, '.claude/settings.local.json');
  }

  const agyFile = path.join(repoDir, '.agents', 'hooks.json');
  let agyInstalled = false;
  let agyError: string | null = null;
  try {
    const agyParsed = readJsonObjectSafe(repoDir, agyFile, '.agents/hooks.json');
    agyInstalled = agyParsed.exists && Object.prototype.hasOwnProperty.call(agyParsed.obj, 'kalaga-checkpoint');
  } catch (e) {
    agyError = shortStatusError(e, '.agents/hooks.json');
  }

  const cursorFile = path.join(repoDir, '.cursor', 'hooks.json');
  let cursorEvents: string[] = [];
  let cursorError: string | null = null;
  try {
    const cursorParsed = readJsonObjectSafe(repoDir, cursorFile, '.cursor/hooks.json');
    cursorEvents = cursorParsed.exists ? countCursorEvents(cursorParsed.obj) : [];
  } catch (e) {
    cursorError = shortStatusError(e, '.cursor/hooks.json');
  }

  const grokFile = path.join(repoDir, '.grok', 'hooks', 'kalaga-checkpoint.json');
  let grokEvents: string[] = [];
  let grokError: string | null = null;
  try {
    const grokParsed = readJsonObjectSafe(repoDir, grokFile, GROK_HOOK_REL);
    grokEvents = grokParsed.exists ? countGroupedEvents(grokParsed.obj, 'grok', ['PostToolUse', 'Stop']) : [];
  } catch (e) {
    grokError = shortStatusError(e, GROK_HOOK_REL);
  }

  const codexFile = path.join(repoDir, '.codex', 'hooks.json');
  let codexEvents: string[] = [];
  let codexError: string | null = null;
  try {
    const codexParsed = readJsonObjectSafe(repoDir, codexFile, CODEX_HOOK_REL);
    codexEvents = codexParsed.exists ? countGroupedEvents(codexParsed.obj, 'codex', ['PostToolUse', 'Stop']) : [];
  } catch (e) {
    codexError = shortStatusError(e, CODEX_HOOK_REL);
  }

  const piFile = path.join(repoDir, PI_EXTENSION_REL);
  let piInstalled = false;
  let piEvents: string[] = [];
  let piError: string | null = null;
  try {
    if (lstatOrNull(piFile)?.isFile()) {
      const raw = fs.readFileSync(piFile, 'utf8').slice(0, 64 * 1024);
      if (raw.includes('Managed by kalaga')) {
        piInstalled = true;
        for (const ev of ['PostToolUse', 'Stop', 'PreCompact']) {
          if (raw.includes(`'${ev}'`)) piEvents.push(ev);
        }
      }
    }
  } catch (e) {
    piError = shortStatusError(e, PI_EXTENSION_REL);
  }

  const kalaDir = path.join(repoDir, '.kala');
  assertDirSafe(kalaDir, '.kala');
  const stateFile = path.join(kalaDir, 'state.yaml');
  const stateSt = assertFileSafe(stateFile, '.kala/state.yaml');
  const hookState = loadHookState(repoDir);

  return {
    claudeInstalled: claudeEvents.length > 0,
    claudeEvents,
    claudeError,
    agyInstalled,
    agyError,
    cursorInstalled: cursorEvents.length > 0,
    cursorEvents,
    cursorError,
    grokInstalled: grokEvents.length > 0,
    grokEvents,
    grokError,
    codexInstalled: codexEvents.length > 0,
    codexEvents,
    codexError,
    piInstalled,
    piEvents,
    piError,
    stateExists: Boolean(stateSt),
    stateAgeMs: stateSt ? Math.max(0, nowMs - stateSt.mtimeMs) : null,
    editsSinceCheckpoint: hookState?.editsSinceCheckpoint ?? 0,
    lastNudgeAt: hookState?.lastNudgeAt ?? null,
    lastFiredBy: hookState?.lastFiredBy ?? {},
    config: loadHookConfig(),
  };
}

function formatAge(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export function runHooksCli(sub: string | undefined, repoDir: string, flags: { agents?: string }): void {
  const mode = sub ?? 'status';
  if (mode === 'install') {
    const agents = flags.agents !== undefined ? parseHookAgentsArg(flags.agents) : undefined;
    const res = installHooks(repoDir, { agents });
    console.error(`kalaga: installed hooks for ${res.agents.join(', ')} (bin: ${res.kalaBin})`);
    if (res.agents.includes('pi')) console.error(`kalaga: note — ${PI_TRUST_HINT}`);
    const warnings = verifyInstalledHooks(repoDir, hooksStatus(repoDir), { runCliProbe: true })
      .filter((w) => res.agents.includes(w.agent) && w.code !== 'untrusted');
    for (const w of warnings) console.error(`kalaga: warning — ${w.message}`);
    return;
  }
  if (mode === 'uninstall') {
    const agents = parseHookAgentsArg(flags.agents);
    const res = uninstallHooks(repoDir, { agents });
    console.error(
      res.removed.length
        ? `kalaga: uninstalled hooks for ${res.removed.join(', ')}`
        : 'kalaga: no Kalaga hooks installed to remove',
    );
    return;
  }
  if (mode === 'status') {
    const st = hooksStatus(repoDir);
    const firedSuffix = (agent: HookAgentKey): string => {
      const raw = st.lastFiredBy[agent];
      if (!raw) return '';
      const ms = Date.parse(raw);
      return Number.isNaN(ms) ? '' : ` · last fired ${formatAge(Math.max(0, Date.now() - ms))}`;
    };
    const claudeDetail = st.claudeError
      ? `error (${st.claudeError})`
      : (st.claudeInstalled ? `installed (.claude/settings.local.json: ${st.claudeEvents.join(', ')})${firedSuffix('claude')}` : 'not installed');
    const agyDetail = st.agyError
      ? `error (${st.agyError})`
      : (st.agyInstalled ? `installed (.agents/hooks.json: kalaga-checkpoint)${firedSuffix('agy')}` : 'not installed');
    const cursorDetail = st.cursorError
      ? `error (${st.cursorError})`
      : (st.cursorInstalled ? `installed (.cursor/hooks.json: ${st.cursorEvents.join(', ')})${firedSuffix('cursor')}` : 'not installed');
    const grokDetail = st.grokError
      ? `error (${st.grokError})`
      : (st.grokInstalled ? `installed (${GROK_HOOK_REL}: ${st.grokEvents.join(', ')})${firedSuffix('grok')}` : 'not installed');
    const codexDetail = st.codexError
      ? `error (${st.codexError})`
      : (st.codexInstalled ? `installed (${CODEX_HOOK_REL}: ${st.codexEvents.join(', ')})${firedSuffix('codex')}` : 'not installed');
    console.log(`kalaga hooks · ${path.basename(repoDir)}`);
    console.log(`  claude: ${claudeDetail}`);
    console.log(`  agy:    ${agyDetail}`);
    console.log(`  cursor: ${cursorDetail}`);
    console.log(`  grok:   ${grokDetail}`);
    console.log(`  codex:  ${codexDetail}`);
    const piDetail = st.piError
      ? `error (${st.piError})`
      : (st.piInstalled ? `installed (${PI_EXTENSION_REL}: ${st.piEvents.join(', ')})${firedSuffix('pi')}` : 'not installed');
    console.log(`  pi:     ${piDetail}`);
    if (st.piInstalled) console.log(`  pi trust: ${PI_TRUST_HINT}`);
    if (st.stateExists && st.stateAgeMs !== null) {
      console.log(`  checkpoint: ${formatAge(st.stateAgeMs)} · edits since checkpoint: ${st.editsSinceCheckpoint}${st.lastNudgeAt ? ` · last nudge: ${st.lastNudgeAt}` : ''}`);
    } else {
      console.log('  checkpoint: no .kala/state.yaml (run: kala init)');
    }
    const warnings = verifyInstalledHooks(repoDir, st, { runCliProbe: true });
    for (const w of warnings) {
      console.log(`  warning [${w.agent}]: ${w.message}`);
    }
    console.log(
      `  config: enabled=${st.config.enabled} · threshold=${st.config.edit_threshold} · max_age=${st.config.max_age_minutes}m · cooldown=${st.config.cooldown_minutes}m · timeout=${st.config.timeout_seconds}s`,
    );
    return;
  }
  throw new Error(`unknown hooks subcommand '${mode}' (expected: install, status, uninstall)`);
}
