import { LIMIT_PATTERNS } from '../limits.ts';
import type { AgentConfig } from '../config.ts';
import { resumeArgv as resume } from './argv.ts';
import { withinSessionTtl } from './ttl.ts';
import type { VendorAdapter } from './types.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tailBytes, USAGE_MAX_BYTES } from '../config.ts';
import { isValidSessionId } from '../util/sessionid.ts';
import { pullClaudeText } from './claude.ts';
import { inWindow, normalizeEpochMs, repoPathVariants, tailFile } from './store-shared.ts';

const WINDOW_MS = 5 * 60 * 60 * 1000;

export function codexHome(home = os.homedir()): string {
  const env = process.env.CODEX_HOME?.trim();
  return env ? path.resolve(env) : path.join(home, '.codex');
}

function findCodexStateDb(root: string): string | null {
  try {
    const files = fs.readdirSync(root).filter((f) => /^state_\d+\.sqlite$/.test(f));
    if (!files.length) return null;
    files.sort((a, b) => {
      const na = parseInt(a.replace(/\D+/g, ''), 10) || 0;
      const nb = parseInt(b.replace(/\D+/g, ''), 10) || 0;
      return nb - na;
    });
    return path.join(root, files[0]);
  } catch {
    return null;
  }
}

function findCodexRolloutFiles(sessionsDir: string, cap = 200): string[] {
  const out: { file: string; mtime: number }[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || out.length >= cap) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= cap) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { out.push({ file: full, mtime: fs.statSync(full).mtimeMs }); } catch { /* ignore */ }
      }
    }
  };
  walk(sessionsDir, 0);
  out.sort((a, b) => b.mtime - a.mtime);
  return out.map((x) => x.file);
}

export interface CodexThreadHit {
  sid: string | null;
  lastUsed: number | null;
  rolloutPath: string | null;
  dbTokens: number;
}

export async function codexSessionHint(repoDir: string, home = os.homedir()): Promise<CodexThreadHit> {
  const root = codexHome(home);
  const variants = repoPathVariants(repoDir);
  const dbPath = findCodexStateDb(root);
  if (dbPath) {
    try {
      const { ignoreSqliteExperimentalWarning } = await import('./util/sqlitewarn.ts');
      ignoreSqliteExperimentalWarning();
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const placeholders = variants.map(() => '?').join(', ');
      const row = db.prepare(
        `select id, updated_at, updated_at_ms, rollout_path, tokens_used from threads where cwd in (${placeholders}) order by updated_at desc limit 1`,
      ).get(...variants) as {
        id?: unknown;
        updated_at?: unknown;
        updated_at_ms?: unknown;
        rollout_path?: unknown;
        tokens_used?: unknown;
      } | undefined;
      db.close();
      if (row?.id && typeof row.id === 'string' && isValidSessionId(row.id)) {
        const lastUsed = normalizeEpochMs(row.updated_at_ms ?? row.updated_at) ?? Date.now();
        const rolloutPath = typeof row.rollout_path === 'string' && row.rollout_path.trim() ? row.rollout_path.trim() : null;
        const dbTokens = typeof row.tokens_used === 'number' && Number.isFinite(row.tokens_used) && row.tokens_used > 0
          ? Math.round(row.tokens_used)
          : 0;
        return { sid: row.id, lastUsed, rolloutPath, dbTokens };
      }
    } catch { /* fall back to rollout JSONL scan */ }
  }

  // Fallback: inspect recent rollout JSONLs under ~/.codex/sessions/
  const files = findCodexRolloutFiles(path.join(root, 'sessions'));
  for (const full of files) {
    try {
      const head = tailBytes(full, 64 * 1024);
      const firstLine = head.split('\n').find((l) => l.trim().startsWith('{'));
      if (!firstLine) continue;
      const j = JSON.parse(firstLine) as { type?: string; payload?: Record<string, unknown> };
      const pl = j.payload ?? (j as unknown as Record<string, unknown>);
      const cwd = typeof pl.cwd === 'string' ? pl.cwd : null;
      if (!cwd || !variants.includes(cwd)) continue;
      const rawId = typeof pl.session_id === 'string' ? pl.session_id : (typeof pl.id === 'string' ? pl.id : null);
      if (!rawId || !isValidSessionId(rawId)) continue;
      const mtime = fs.statSync(full).mtimeMs;
      return { sid: rawId, lastUsed: mtime || null, rolloutPath: full, dbTokens: 0 };
    } catch { /* ignore */ }
  }
  return { sid: null, lastUsed: null, rolloutPath: null, dbTokens: 0 };
}

function codexFreshTokensFromRollout(rolloutPath: string, now = Date.now()): number | null {
  try {
    if (!fs.statSync(rolloutPath).isFile()) return null;
    const fileMtime = fs.statSync(rolloutPath).mtimeMs;
    const lines = tailBytes(rolloutPath, USAGE_MAX_BYTES).split('\n');
    let sum = 0;
    let sawRecord = false;
    for (const line of lines) {
      if (!line.includes('"token_usage_record"')) continue;
      try {
        const j = JSON.parse(line) as { timestamp?: unknown; type?: string; payload?: Record<string, unknown> };
        if (j.type !== 'token_usage_record' || !j.payload || typeof j.payload !== 'object') continue;
        sawRecord = true;
        const ts = normalizeEpochMs(j.timestamp) ?? fileMtime;
        if (!inWindow(ts, WINDOW_MS, now)) continue;
        const u = j.payload.usage as Record<string, unknown> | undefined;
        if (!u || typeof u !== 'object') continue;
        const cached = typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : 0;
        const input = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
        const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
        const cacheWrite = typeof u.cache_write_input_tokens === 'number' ? u.cache_write_input_tokens : 0;
        sum += Math.max(0, input - cached) + output + cacheWrite;
      } catch { /* skip malformed line */ }
    }
    return sawRecord ? sum : null;
  } catch {
    return null;
  }
}

async function codexUsage(repoDir: string): Promise<{ tokens: number; lastUsed: number | null; sessionHint: string | null }> {
  const hint = await codexSessionHint(repoDir);
  if (!hint.sid || !isValidSessionId(hint.sid)) {
    return { tokens: 0, lastUsed: hint.lastUsed, sessionHint: null };
  }
  if (hint.lastUsed !== null && !inWindow(hint.lastUsed, WINDOW_MS)) {
    return { tokens: 0, lastUsed: hint.lastUsed, sessionHint: hint.sid };
  }
  let tokens = 0;
  if (hint.rolloutPath) {
    const rolloutTokens = codexFreshTokensFromRollout(hint.rolloutPath);
    if (rolloutTokens !== null) {
      tokens = rolloutTokens;
    } else {
      tokens = hint.dbTokens;
    }
  } else {
    tokens = hint.dbTokens;
  }
  return { tokens, lastUsed: hint.lastUsed, sessionHint: hint.sid };
}

/** Assistant text and error strings from a Codex rollout JSONL tail.
 *  User/developer messages, function_call inputs, and function_call_output
 *  payloads are discarded so source files read by the agent never trigger
 *  false-positive limit hits. */
export function codexPlainFromJsonl(raw: string): string {
  const parts: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const j = parsed as Record<string, unknown>;
    const type = typeof j.type === 'string' ? j.type : '';
    const pl = (j.payload && typeof j.payload === 'object' && !Array.isArray(j.payload))
      ? j.payload as Record<string, unknown>
      : j;
    const pType = typeof pl.type === 'string' ? pl.type : '';
    const role = typeof pl.role === 'string' ? pl.role : '';
    if (role === 'user' || role === 'developer' || role === 'tool') continue;
    if (pType === 'function_call' || pType === 'function_call_output') continue;

    if ((type === 'response_item' || pType === 'message') && role === 'assistant') {
      const text = pullClaudeText(pl.content);
      if (text) parts.push(text);
      continue;
    }
    if (type === 'event_msg' || pType === 'task_complete' || pType === 'error' || type === 'error') {
      if (typeof pl.last_agent_message === 'string' && pl.last_agent_message.trim()) {
        parts.push(pl.last_agent_message.trim());
      }
      if (typeof pl.error === 'string' && pl.error.trim()) {
        parts.push(pl.error.trim());
      } else if (pl.error && typeof pl.error === 'object') {
        const errObj = pl.error as Record<string, unknown>;
        const msg = typeof errObj.message === 'string' ? errObj.message.trim() : '';
        const info = typeof errObj.codex_error_info === 'string' ? errObj.codex_error_info.trim() : '';
        const code = typeof errObj.code === 'string' ? errObj.code.trim() : '';
        const combined = [msg, info, code].filter(Boolean).join(' ');
        if (combined) parts.push(combined);
      }
      if (typeof pl.message === 'string' && (pType === 'error' || type === 'error')) {
        parts.push(pl.message.trim());
      }
    }
  }
  return parts.join('\n');
}

async function codexFresh(_repoDir: string, rec: { id: string; at: string }): Promise<boolean> {
  if (!withinSessionTtl(rec.at)) return false;
  const root = codexHome();
  try {
    const dbFiles = fs.readdirSync(root).filter((f) => /^state_\d+\.sqlite$/.test(f));
    if (dbFiles.length) {
      dbFiles.sort((a, b) => (parseInt(b.replace(/\D+/g, ''), 10) || 0) - (parseInt(a.replace(/\D+/g, ''), 10) || 0));
      const { ignoreSqliteExperimentalWarning } = await import('../util/sqlitewarn.ts');
      ignoreSqliteExperimentalWarning();
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(path.join(root, dbFiles[0]), { readOnly: true });
      const row = db.prepare('select rollout_path from threads where id = ? limit 1').get(rec.id) as { rollout_path?: unknown } | undefined;
      db.close();
      if (!row) return false;
      if (typeof row.rollout_path === 'string' && row.rollout_path.trim()) {
        return fs.existsSync(row.rollout_path.trim());
      }
      return true;
    }
  } catch { /* fall through */ }
  try {
    const sessRoot = path.join(root, 'sessions');
    const suffix = `-${rec.id}.jsonl`;
    const stack = [sessRoot];
    let scanned = 0;
    while (stack.length && scanned < 400) {
      const cur = stack.pop()!;
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        scanned++;
        if (e.isDirectory()) stack.push(path.join(cur, e.name));
        else if (e.isFile() && (e.name === `${rec.id}.jsonl` || e.name.endsWith(suffix))) return true;
      }
    }
  } catch { /* fail open */ }
  return true;
}

async function codexText(repoDir: string): Promise<string> {
  const hint = await codexSessionHint(repoDir);
  if (!hint.rolloutPath) return '';
  return codexPlainFromJsonl(tailFile(hint.rolloutPath));
}

/** Codex accepts `--trust` only under `codex exec`, not `codex <prompt>` / `codex resume`.
 *  Project trust is ~/.codex/config.toml; Kalaga path trust does not map to a global flag. */
function codexLiveAskArgv(prompt: string, sessionId: string | undefined, trust: boolean): string[] {
  const trustArgs = trust ? ['--trust'] : [];
  if (sessionId) {
    if (!isValidSessionId(sessionId)) throw new Error(`invalid session id for resume: ${JSON.stringify(sessionId)}`);
    return [...config.headlessResumePrefix!, ...trustArgs, sessionId, prompt];
  }
  return [...config.headless, ...trustArgs, prompt];
}

const config: AgentConfig = {
  key: 'codex',
  interactive: ['codex'],
  promptPrefix: '',
  trustFlags: [],
  headless: ['exec', '--sandbox', 'read-only'],
  resumeByIdPrefix: ['resume'],
  headlessResumePrefix: ['exec', '--sandbox', 'read-only', 'resume'],
  limitPatterns: [...LIMIT_PATTERNS],
  store: { kind: 'sqlite' },
};

export const codexAdapter: VendorAdapter = {
  key: 'codex',
  config,
  usage: codexUsage,
  sessionFresh: codexFresh,
  lastSessionText: codexText,
  resumeArgv: (id) => resume(config, id),
  liveAskArgv: codexLiveAskArgv,
};
