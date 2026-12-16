// Pi Coding Agent adapter (FEAT-011).
//
// Pi is a harness, not a subscription: one install can drive ChatGPT, Copilot,
// Google AI Ultra, Grok/XAI, and BYO/local providers. Kalaga therefore does not
// model it as a quota pool. What kalaga reports for pi is measured: tokens
// actually used, how many sessions this repo has, how many times the session
// was compacted, and the REAL context window of the model the session is
// running (128k and 384k modes read differently, from pi's own catalog).
import { PI_LIMIT_PATTERNS } from '../limits.ts';
// Type-only: importing config.ts at runtime here would close an import cycle
// (config → adapters/index → this module) and break a direct import of pi.ts.
import type { AgentConfig } from '../config.ts';
import { liveAskArgv as liveAsk, resumeArgv as resume } from './argv.ts';
import { withinSessionTtl } from './ttl.ts';
import type { UsageSnapshot, VendorAdapter } from './types.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inWindow, repoPathVariants, tailFile, USAGE_MAX_BYTES } from './store-shared.ts';

const WINDOW_MS = 5 * 60 * 60 * 1000;
// Discovery caps: pi keeps one dir per cwd, and a long-lived machine can hold
// many. Nothing here may run unbounded (OPS-001 O8 discipline).
const SESSION_DIRS_CAP = 64;
const SESSION_FILES_CAP = 400;
// Usage scan cap: bounded per-file tails, bounded file count (OPS-001 O8).
const USAGE_FILES_CAP = 32;
// Compaction entries sit wherever the compaction happened, so a tail read would
// miss them. Bounded full scan; when the budget runs out we report "unknown"
// (null) rather than a count that is quietly wrong.
const COMPACT_FILE_BYTES = 4 * 1024 * 1024;
const COMPACT_TOTAL_BYTES = 16 * 1024 * 1024;
const HEAD_BYTES = 8192;

/** Pi's agent dir. `PI_CODING_AGENT_DIR` overrides it (docs/cli.md). */
export function piAgentDir(home = os.homedir()): string {
  const env = process.env.PI_CODING_AGENT_DIR?.trim();
  return env ? path.resolve(env) : path.join(home, '.pi', 'agent');
}

/** Sessions root. `PI_CODING_AGENT_SESSION_DIR` overrides it. */
export function piSessionsRoot(agentDir = piAgentDir()): string {
  const env = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  return env ? path.resolve(env) : path.join(agentDir, 'sessions');
}

/** Pi's own encoding (session-manager.js getDefaultSessionDirPath): strip the
 *  leading separator, turn `/ \ :` into `-`, wrap in `--`. Used only as a fast
 *  path — matching always goes through the header `cwd`, never this name. */
export function encodeSessionDirName(cwd: string): string {
  return `--${path.resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

function headBytes(file: string, max: number): string {
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, max);
    if (len <= 0) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, 0);
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}

function readWhole(file: string, max: number): { text: string; truncated: boolean } {
  try {
    const st = fs.statSync(file);
    if (st.size > max) return { text: headBytes(file, max), truncated: true };
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(st.size);
      fs.readSync(fd, buf, 0, st.size, 0);
      return { text: buf.toString('utf8'), truncated: false };
    } finally { fs.closeSync(fd); }
  } catch { return { text: '', truncated: false }; }
}

function parseLine(line: string): Record<string, unknown> | null {
  const t = line.trim();
  if (!t || t[0] !== '{') return null;
  try {
    const j: unknown = JSON.parse(t);
    return j && typeof j === 'object' && !Array.isArray(j) ? j as Record<string, unknown> : null;
  } catch { return null; }
}

/** Session header: `{"type":"session","id":…,"cwd":…}`. The cwd here is the
 *  only trustworthy repo identity — the directory name is lossy. */
export function piSessionHeader(file: string): { id: string | null; cwd: string | null } {
  const first = headBytes(file, HEAD_BYTES).split('\n', 1)[0] ?? '';
  const j = parseLine(first);
  if (!j || j.type !== 'session') return { id: null, cwd: null };
  return {
    id: typeof j.id === 'string' ? j.id : null,
    cwd: typeof j.cwd === 'string' ? j.cwd : null,
  };
}

export interface PiSessionHit {
  /** Newest-first list of session files whose header cwd is this repo. */
  files: string[];
  dir: string | null;
}

function listJsonl(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => path.join(dir, f));
  } catch { return []; }
}

/** Find this repo's pi sessions. The encoded dir name is only a hint — a
 *  symlinked or differently-spelled cwd breaks it — so every candidate dir is
 *  scanned and each file is confirmed by its header `cwd`. Counting only the
 *  encoded dir would silently undercount sessions. */
export function piSessionFiles(repoDir: string): PiSessionHit {
  const root = piSessionsRoot();
  const variants = repoPathVariants(path.resolve(repoDir));
  const matches = (cwd: string | null): boolean => !!cwd && variants.includes(path.resolve(cwd));

  let dirs: string[] = [];
  try {
    const encoded = path.join(root, encodeSessionDirName(repoDir));
    const rest = fs.readdirSync(root).map((d) => path.join(root, d)).filter((d) => d !== encoded);
    // The encoded dir first: when the cap truncates the walk, this repo's own
    // sessions still make the cut.
    dirs = [encoded, ...rest].slice(0, SESSION_DIRS_CAP);
  } catch { return { files: [], dir: null }; }

  const out: string[] = [];
  let scanned = 0;
  for (const dir of dirs) {
    if (out.length >= SESSION_FILES_CAP) break;
    const files = listJsonl(dir);
    for (const f of files) {
      if (scanned >= SESSION_FILES_CAP || out.length >= SESSION_FILES_CAP) break;
      scanned += 1;
      if (matches(piSessionHeader(f).cwd)) out.push(f);
    }
  }
  return { files: sortNewest(out), dir: dirs.length === 1 ? dirs[0] : null };
}

function sortNewest(files: string[]): string[] {
  const withMtime = files.map((f) => {
    try { return { f, m: fs.statSync(f).mtimeMs }; } catch { return { f, m: 0 }; }
  });
  withMtime.sort((a, b) => b.m - a.m);
  return withMtime.map((x) => x.f);
}

function assistantText(msg: Record<string, unknown>): string {
  const role = typeof msg.role === 'string' ? msg.role : '';
  if (role !== 'assistant') return '';
  const content = msg.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => {
      if (!c || typeof c !== 'object') return '';
      const o = c as Record<string, unknown>;
      if (o.type === 'tool_result' || o.type === 'tool_use' || o.type === 'thinking') return '';
      return typeof o.text === 'string' ? o.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Assistant text and error strings only. User prompts, toolResult payloads,
 *  and custom messages are discarded: files the agent merely READ can contain
 *  "rate limit reached" text, and the post-exit tail scan runs with a null exit
 *  code where scanChunk applies no prose filters (FEAT-011 P5/P9). */
export function piPlainFromJsonl(raw: string): string {
  const parts: string[] = [];
  for (const line of raw.split('\n')) {
    const j = parseLine(line);
    if (!j) continue;
    const type = typeof j.type === 'string' ? j.type : '';
    if (type === 'error' || typeof j.error === 'string') {
      const msg = typeof j.error === 'string' ? j.error : typeof j.message === 'string' ? j.message : '';
      if (msg) parts.push(msg);
      continue;
    }
    if (type !== 'message') continue;
    const m = j.message;
    if (!m || typeof m !== 'object') continue;
    const text = assistantText(m as Record<string, unknown>);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

export interface PiMetrics {
  tokens: number;
  sessions: number;
  compactions: number | null;
  lastUsed: number | null;
  sessionHint: string | null;
  model: string | null;
  contextWindow: number | null;
}

function countCompactions(files: string[]): number | null {
  let total = 0;
  let budget = COMPACT_TOTAL_BYTES;
  for (const f of files) {
    if (budget <= 0) return null;
    const { text, truncated } = readWhole(f, Math.min(COMPACT_FILE_BYTES, budget));
    budget -= text.length;
    if (truncated) return null; // incomplete scan — refuse to guess
    let count = 0;
    for (const line of text.split('\n')) {
      if (!line.startsWith('{"type":"compaction"')) continue;
      const j = parseLine(line);
      if (j && j.type === 'compaction') count += 1;
    }
    total += count;
  }
  return total;
}

/** Model the session is actually running: the last `model_change` (or assistant
 *  provider/model) in the newest session that records one — the newest session
 *  overall may be a header-only or resumed stub — else settings.json defaults. */
export function piActiveModel(
  files: string | string[] | null,
  agentDir = piAgentDir(),
): { model: string | null; contextWindow: number | null } {
  const list = files === null ? [] : Array.isArray(files) ? files : [files];
  let provider: string | null = null;
  let modelId: string | null = null;

  for (const file of list.slice(0, USAGE_FILES_CAP)) {
    provider = null;
    modelId = null;
    for (const line of tailFile(file).split('\n')) {
      const j = parseLine(line);
      if (!j) continue;
      if (j.type === 'model_change') {
        if (typeof j.provider === 'string') provider = j.provider;
        if (typeof j.modelId === 'string') modelId = j.modelId;
        continue;
      }
      if (j.type === 'message') {
        const m = j.message;
        if (m && typeof m === 'object') {
          const o = m as Record<string, unknown>;
          if (o.role === 'assistant') {
            if (typeof o.provider === 'string') provider = o.provider;
            if (typeof o.model === 'string') modelId = o.model;
          }
        }
      }
    }
    if (modelId) break;
  }

  if (!modelId) {
    try {
      const s: unknown = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
      if (s && typeof s === 'object') {
        const o = s as Record<string, unknown>;
        if (typeof o.defaultProvider === 'string') provider = provider ?? o.defaultProvider;
        if (typeof o.defaultModel === 'string') modelId = o.defaultModel;
      }
    } catch { /* no settings — no model */ }
  }

  if (!modelId) return { model: null, contextWindow: null };
  const model = provider ? `${provider}/${modelId}` : modelId;
  return { model, contextWindow: piContextWindowFor(provider, modelId, agentDir) };
}

/** Real context window from pi's own catalogs — no hardcoded table, no network.
 *  models.json (user providers) wins over models-store.json (built-ins). */
export function piContextWindowFor(provider: string | null, modelId: string, agentDir = piAgentDir()): number | null {
  const fromFile = (rel: string, preferProvider: boolean): number | null => {
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(path.join(agentDir, rel), 'utf8'));
      if (!raw || typeof raw !== 'object') return null;
      const groups: Record<string, unknown> = preferProvider
        ? ((raw as Record<string, unknown>).providers as Record<string, unknown> ?? raw as Record<string, unknown>)
        : (raw as Record<string, unknown>);
      for (const [gname, g] of Object.entries(groups)) {
        if (!g || typeof g !== 'object') continue;
        const models = (g as Record<string, unknown>).models;
        if (!Array.isArray(models)) continue;
        for (const m of models) {
          if (!m || typeof m !== 'object') continue;
          const o = m as Record<string, unknown>;
          if (o.id !== modelId) continue;
          if (preferProvider && provider && gname !== provider) continue;
          if (typeof o.contextWindow === 'number' && o.contextWindow > 0) return o.contextWindow;
        }
      }
      return null;
    } catch { return null; }
  };
  const own = fromFile('models.json', true);
  if (own !== null) return own;
  return fromFile('models-store.json', false);
}

export function piUsage(repoDir: string): PiMetrics {
  const hit = piSessionFiles(repoDir);
  const sessions = hit.files.length;
  if (!sessions) {
    return { tokens: 0, sessions: 0, compactions: null, lastUsed: null, sessionHint: null, model: null, contextWindow: null };
  }

  const newest = hit.files[0];
  let lastUsed: number | null = null;
  try { lastUsed = fs.statSync(newest).mtimeMs; } catch { /* */ }

  // Fresh work may span several sessions inside the window (crust hands off
  // mid-session), so scan every matching session, newest first, capped.
  let tokens = 0;
  const scanned = hit.files.slice(0, USAGE_FILES_CAP);
  for (const file of scanned) {
    for (const line of tailFile(file, USAGE_MAX_BYTES).split('\n')) {
      if (!line.includes('"usage"')) continue;
      const j = parseLine(line);
      if (!j || j.type !== 'message') continue;
      const m = j.message;
      if (!m || typeof m !== 'object') continue;
      const o = m as Record<string, unknown>;
      if (o.role !== 'assistant') continue;
      let ts = Number.NaN;
      if (typeof j.timestamp === 'string' || typeof j.timestamp === 'number') ts = Date.parse(String(j.timestamp));
      if (Number.isNaN(ts)) ts = lastUsed ?? 0;
      if (!inWindow(ts, WINDOW_MS)) continue;
      const u = o.usage;
      if (!u || typeof u !== 'object') continue;
      const us = u as Record<string, unknown>;
      // Fresh work only. `input` already excludes cacheRead, and totalTokens
      // includes it — summing totalTokens would inflate by orders of magnitude.
      tokens += num(us.input) + num(us.output) + num(us.cacheWrite);
    }
  }

  const { model, contextWindow } = piActiveModel(hit.files);
  return {
    tokens,
    sessions,
    compactions: countCompactions(hit.files),
    lastUsed,
    sessionHint: piSessionHeader(newest).id,
    model,
    contextWindow,
  };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

async function piFresh(repoDir: string, rec: { id: string; at: string }): Promise<boolean> {
  if (!withinSessionTtl(rec.at)) return false;
  return piSessionFiles(repoDir).files.some((f) => path.basename(f).endsWith(`_${rec.id}.jsonl`));
}

async function piText(repoDir: string): Promise<string> {
  const hit = piSessionFiles(repoDir);
  if (!hit.files.length) return '';
  return piPlainFromJsonl(tailFile(hit.files[0]));
}

const config: AgentConfig = {
  key: 'pi',
  interactive: ['pi'],
  resumeByIdPrefix: ['--session'],
  promptPrefix: '',
  trustFlags: ['--approve'],
  headless: ['--print', '--no-session', '--tools', 'read,grep,find,ls'],
  // Resume keeps recording: no --no-session, so the resumed session stays whole.
  headlessResumePrefix: ['--print', '--tools', 'read,grep,find,ls'],
  // Terminal provider quota errors only. NEVER LIMIT_PATTERNS: pi emits
  // "rate limit reached; retry in Ns" and "Compacting context" benignly while
  // auto-retrying, and a false limit here forces a handoff pi would compact through.
  limitPatterns: [...PI_LIMIT_PATTERNS],
  store: { kind: 'jsonl' },
};

export const piAdapter: VendorAdapter = {
  key: 'pi',
  config,
  usage: async (repoDir): Promise<UsageSnapshot> => {
    const m = piUsage(repoDir);
    return {
      tokens: m.tokens,
      lastUsed: m.lastUsed,
      sessionHint: m.sessionHint,
      sessions: m.sessions,
      compactions: m.compactions,
      contextWindow: m.contextWindow,
      model: m.model,
    };
  },
  sessionFresh: piFresh,
  lastSessionText: piText,
  resumeArgv: (id) => resume(config, id),
  liveAskArgv: (prompt, sessionId, trust) => liveAsk(config, prompt, sessionId, trust),
};