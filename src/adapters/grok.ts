import { LIMIT_PATTERNS } from '../limits.ts';
import type { AgentConfig } from '../config.ts';
import { liveAskArgv as liveAsk, resumeArgv as resume } from './argv.ts';
import { withinSessionTtl } from './ttl.ts';
import type { VendorAdapter } from './types.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveExecutable } from '../config.ts';
import { isValidSessionId } from '../util/sessionid.ts';
import { inWindow, normalizeEpochMs, repoPathVariants, tailStringLines, USAGE_MAX_BYTES } from './store-shared.ts';

const WINDOW_MS = 5 * 60 * 60 * 1000;
const META_MAX_BYTES = 256 * 1024;
const BLOB_MAX_BYTES = 512 * 1024;
const ACTIVE_AT_MAX_BYTES = 128;
const SUMMARY_MAX_BYTES = 8 * 1024;
const TAIL_BLOB_LIMIT = 200;

function grokHome(home = os.homedir()): string {
  return path.join(home, '.grok');
}

function normWorkspacePath(p: string): string {
  let s = p.trim();
  while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) {
    // Preserve Windows drive roots like "C:\"
    if (s.length === 3 && s[1] === ':') break;
    s = s.slice(0, -1);
  }
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function readBoundedUtf8(filePath: string, maxBytes: number): string | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

interface AgentHostSessionHit {
  sid: string;
  dir: string;
  lastUsed: number;
}

function listAgentHostSessions(repoDir: string, home = os.homedir()): AgentHostSessionHit[] {
  const sessionsRoot = path.join(grokHome(home), 'agent-host', 'sessions');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const variants = new Set(repoPathVariants(repoDir).map(normWorkspacePath));
  const hits: AgentHostSessionHit[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const sessionDir = path.join(sessionsRoot, ent.name);
    const metaPath = path.join(sessionDir, 'meta.json');
    const rawMeta = readBoundedUtf8(metaPath, META_MAX_BYTES);
    if (!rawMeta) continue;
    let meta: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawMeta) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      meta = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (meta.isArchived === true) continue;
    const sid = (typeof meta.sessionId === 'string' && isValidSessionId(meta.sessionId))
      ? meta.sessionId
      : (isValidSessionId(ent.name) ? ent.name : null);
    if (!sid) continue;
    if (!Array.isArray(meta.workspacePaths)) continue;
    const matched = meta.workspacePaths.some((wp) => typeof wp === 'string' && variants.has(normWorkspacePath(wp)));
    if (!matched) continue;
    let lastUsed = normalizeEpochMs(meta.updatedAtMs);
    if (lastUsed === null) {
      const activeRaw = readBoundedUtf8(path.join(sessionDir, 'grok-last-active-at'), ACTIVE_AT_MAX_BYTES);
      if (activeRaw) lastUsed = normalizeEpochMs(activeRaw.trim());
    }
    if (lastUsed === null) lastUsed = normalizeEpochMs(meta.createdAtMs);
    if (lastUsed === null) {
      try { lastUsed = fs.statSync(metaPath).mtimeMs; } catch { lastUsed = 0; }
    }
    hits.push({ sid, dir: sessionDir, lastUsed: lastUsed ?? 0 });
  }
  hits.sort((a, b) => b.lastUsed - a.lastUsed);
  return hits;
}

async function legacyGrokSessionHint(repoDir: string, home = os.homedir()): Promise<{ sid: string | null; lastUsed: number | null }> {
  const dbPath = path.join(grokHome(home), 'sessions', 'session_search.sqlite');
  try {
    const { ignoreSqliteExperimentalWarning } = await import('../util/sqlitewarn.ts');
    ignoreSqliteExperimentalWarning();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const variants = repoPathVariants(repoDir);
    const placeholders = variants.map(() => '?').join(', ');
    const row = db.prepare(
      `select session_id, updated_at from session_docs where cwd in (${placeholders}) order by updated_at desc limit 1`
    ).get(...variants) as { session_id?: unknown; updated_at?: unknown } | undefined;
    db.close();
    if (!row?.session_id) return { sid: null, lastUsed: null };
    const mtime = normalizeEpochMs(row.updated_at) ?? Date.now();
    return { sid: String(row.session_id), lastUsed: mtime };
  } catch {
    return { sid: null, lastUsed: null };
  }
}

export async function grokSessionHint(repoDir: string, home = os.homedir()): Promise<{ sid: string | null; lastUsed: number | null }> {
  const hits = listAgentHostSessions(repoDir, home);
  if (hits.length > 0) {
    return { sid: hits[0].sid, lastUsed: hits[0].lastUsed || null };
  }
  return legacyGrokSessionHint(repoDir, home);
}

function grokBucketFreshTokens(u: Record<string, unknown>): number {
  const cached = typeof u.cachedReadTokens === 'number' ? u.cachedReadTokens : 0;
  if (typeof u.totalTokens === 'number') return Math.max(0, u.totalTokens - cached);
  const input = typeof u.inputTokens === 'number' ? u.inputTokens : 0;
  const output = typeof u.outputTokens === 'number' ? u.outputTokens : 0;
  const cacheCreate = typeof u.cacheCreationTokens === 'number' ? u.cacheCreationTokens : 0;
  return Math.max(0, input - cached) + output + cacheCreate;
}

/** Parse `grok usage <sid>` output (JSON in Grok Build >=1.0, or text fallback).
 *  Excludes cachedReadTokens so multi-call turns match Claude's fresh-token accounting. */
export function parseGrokTokenTotal(out: string, now?: number): number {
  const trimmed = out.trim();
  if (trimmed.startsWith('{')) {
    try {
      const j = JSON.parse(trimmed) as {
        updatedAt?: unknown;
        session?: Record<string, unknown>;
        turns?: Array<Record<string, unknown>>;
      };
      if (Array.isArray(j.turns) && j.turns.length > 0) {
        let sum = 0;
        for (const t of j.turns) {
          if (!t || typeof t !== 'object') continue;
          if (now !== undefined) {
            const ts = normalizeEpochMs(t.endedAt ?? j.updatedAt);
            if (ts !== null && !inWindow(ts, WINDOW_MS, now)) continue;
          }
          sum += grokBucketFreshTokens(t);
        }
        return sum;
      }
      if (j.session && typeof j.session === 'object') {
        if (now !== undefined) {
          const ts = normalizeEpochMs(j.updatedAt);
          if (ts !== null && !inWindow(ts, WINDOW_MS, now)) return 0;
        }
        return grokBucketFreshTokens(j.session);
      }
    } catch { /* fall through to text parser */ }
  }
  const lines = out.split(/\r?\n/);
  let total: number | null = null;
  let parts = 0;
  let sawPart = false;
  for (const line of lines) {
    if (!/tokens?/i.test(line)) continue;
    const num = line.match(/(\d[\d,]*)/);
    if (!num) continue;
    const v = parseInt(num[1].replace(/,/g, ''), 10);
    if (Number.isNaN(v)) continue;
    if (/\btotal\b/i.test(line)) { total = v; continue; }
    if (/\b(?:input|output)\b/i.test(line)) { sawPart = true; parts += v; }
  }
  if (total !== null) return total;
  if (sawPart) return parts;
  let sum = 0;
  const nums = out.match(/(\d[\d,]*)\s*tokens?/gi) ?? [];
  for (const n of nums) {
    const v = parseInt(n.replace(/[^\d]/g, ''), 10);
    if (!Number.isNaN(v)) sum += v;
  }
  return sum;
}

async function grokUsage(repoDir: string): Promise<{ tokens: number; sessions?: number | null; lastUsed: number | null; sessionHint: string | null }> {
  const hits = listAgentHostSessions(repoDir);
  if (hits.length > 0) {
    const now = Date.now();
    const newest = hits[0];
    let tokens = 0;
    let newestHadUsage = false;
    for (const hit of hits) {
      if (hit.lastUsed !== 0 && !inWindow(hit.lastUsed, WINDOW_MS, now)) continue;
      const raw = readBoundedUtf8(path.join(hit.dir, 'usage.json'), USAGE_MAX_BYTES);
      if (raw !== null) {
        if (hit === newest) newestHadUsage = true;
        tokens += parseGrokTokenTotal(raw, now);
      }
    }
    if (!newestHadUsage && (newest.lastUsed === 0 || inWindow(newest.lastUsed, WINDOW_MS, now))) {
      const bin = resolveExecutable('grok');
      if (bin) {
        try {
          const out = execFileSync(bin, ['usage', newest.sid], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000,
          });
          tokens += parseGrokTokenTotal(out, now);
        } catch { /* grok usage failed → keep measured sum, still mark as seen */ }
      }
    }
    return { tokens, sessions: hits.length, lastUsed: newest.lastUsed || null, sessionHint: newest.sid };
  }

  const hint = await legacyGrokSessionHint(repoDir);
  if (!hint.sid || !isValidSessionId(hint.sid)) {
    return { tokens: 0, lastUsed: hint.lastUsed, sessionHint: null };
  }
  if (hint.lastUsed !== null && !inWindow(hint.lastUsed, WINDOW_MS)) {
    return { tokens: 0, lastUsed: hint.lastUsed, sessionHint: hint.sid };
  }
  let tokens = 0;
  const bin = resolveExecutable('grok');
  if (bin) {
    try {
      const out = execFileSync(bin, ['usage', hint.sid], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000,
      });
      tokens = parseGrokTokenTotal(out, Date.now());
    } catch { /* grok usage failed → 0, still mark as seen */ }
  }
  return { tokens, lastUsed: hint.lastUsed, sessionHint: hint.sid };
}

async function grokFresh(_repoDir: string, rec: { id: string; at: string }): Promise<boolean> {
  if (!withinSessionTtl(rec.at)) return false;
  if (!isValidSessionId(rec.id)) return false;
  let sawStore = false;
  const agentHostRoot = path.join(grokHome(), 'agent-host', 'sessions');
  if (fs.existsSync(agentHostRoot)) {
    sawStore = true;
    const sDir = path.join(agentHostRoot, rec.id);
    const metaPath = path.join(sDir, 'meta.json');
    if (fs.existsSync(metaPath)) {
      const rawMeta = readBoundedUtf8(metaPath, META_MAX_BYTES);
      if (rawMeta) {
        try {
          const meta = JSON.parse(rawMeta) as Record<string, unknown>;
          return meta?.isArchived !== true;
        } catch {
          return true;
        }
      }
      return true;
    }
    if (fs.existsSync(path.join(sDir, 'session.sqlite'))) return true;
  }
  const legacyDbPath = path.join(grokHome(), 'sessions', 'session_search.sqlite');
  if (fs.existsSync(legacyDbPath)) {
    sawStore = true;
    try {
      const { ignoreSqliteExperimentalWarning } = await import('../util/sqlitewarn.ts');
      ignoreSqliteExperimentalWarning();
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(legacyDbPath, { readOnly: true });
      const row = db.prepare('select 1 from session_docs where session_id = ? limit 1').get(rec.id);
      db.close();
      if (row !== undefined) return true;
    } catch {
      return true;
    }
  }
  return !sawStore;
}

/** Assistant text and explicit error strings from Grok 2.x cursorDiskKV blobs.
 *  User, system, tool messages, reasoning, and tool-call blocks are skipped so
 *  read files or prompts never trigger false-positive limit hits. */
export function grokPlainFromBlobs(blobs: Array<string | Uint8Array>): string {
  const parts: string[] = [];
  for (const blob of blobs) {
    let raw: string;
    if (typeof blob === 'string') {
      if (blob.length === 0 || blob.length > BLOB_MAX_BYTES) continue;
      raw = blob;
    } else if (blob instanceof Uint8Array) {
      if (blob.byteLength === 0 || blob.byteLength > BLOB_MAX_BYTES) continue;
      raw = Buffer.from(blob).toString('utf8');
    } else {
      continue;
    }
    const trimmed = raw.trimStart();
    if (!trimmed.startsWith('{')) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const j = parsed as Record<string, unknown>;
    const role = typeof j.role === 'string' ? j.role : '';
    if (role === 'user' || role === 'system' || role === 'tool') continue;
    if (role === 'assistant') {
      const content = j.content;
      if (typeof content === 'string') {
        if (content.trim()) parts.push(content.trim());
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (!b || typeof b !== 'object' || Array.isArray(b)) continue;
          const obj = b as Record<string, unknown>;
          if (obj.type === 'text' && typeof obj.text === 'string' && obj.text.trim()) {
            parts.push(obj.text.trim());
          }
        }
      }
    }
    if (typeof j.error === 'string' && j.error.trim()) {
      parts.push(j.error.trim());
    } else if (j.error && typeof j.error === 'object' && !Array.isArray(j.error)) {
      const errMsg = (j.error as Record<string, unknown>).message;
      if (typeof errMsg === 'string' && errMsg.trim()) parts.push(errMsg.trim());
    }
  }
  return tailStringLines(parts.join('\n'));
}

async function grokText(repoDir: string): Promise<string> {
  const hits = listAgentHostSessions(repoDir);
  if (hits.length > 0) {
    const dbPath = path.join(hits[0].dir, 'session.sqlite');
    if (fs.existsSync(dbPath)) {
      try {
        const { ignoreSqliteExperimentalWarning } = await import('../util/sqlitewarn.ts');
        ignoreSqliteExperimentalWarning();
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db.prepare('select value from cursorDiskKV order by rowid desc limit ?').all(TAIL_BLOB_LIMIT) as Array<{ value?: unknown }>;
        db.close();
        const blobs: Array<string | Uint8Array> = [];
        for (let i = rows.length - 1; i >= 0; i--) {
          const v = rows[i]?.value;
          if (typeof v === 'string' || v instanceof Uint8Array) blobs.push(v);
        }
        const extracted = grokPlainFromBlobs(blobs);
        if (extracted) return extracted;
      } catch { /* fall through to grok-last-turn-summary */ }
    }
    const summary = readBoundedUtf8(path.join(hits[0].dir, 'grok-last-turn-summary'), SUMMARY_MAX_BYTES);
    return summary ? summary.trim() : '';
  }

  try {
    const { ignoreSqliteExperimentalWarning } = await import('../util/sqlitewarn.ts');
    ignoreSqliteExperimentalWarning();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(grokHome(), 'sessions', 'session_search.sqlite'), { readOnly: true });
    const variants = repoPathVariants(repoDir);
    const placeholders = variants.map(() => '?').join(', ');
    const row = db.prepare(`select content from session_docs where cwd in (${placeholders}) order by updated_at desc limit 1`).get(...variants) as { content?: unknown } | undefined;
    db.close();
    return row?.content ? tailStringLines(String(row.content)) : '';
  } catch { return ''; }
}

const config: AgentConfig = {
  key: 'grok',
  interactive: ['grok'],
  promptPrefix: '',
  trustFlags: ['--trust'],
  headless: ['--permission-mode', 'plan', '--output-format', 'plain', '--reasoning-effort', 'low', '--max-turns', '1', '-p'],
  resumeByIdPrefix: ['-r'],
  limitPatterns: [...LIMIT_PATTERNS],
  store: { kind: 'sqlite' },
};

export const grokAdapter: VendorAdapter = {
  key: 'grok',
  config,
  usage: grokUsage,
  sessionFresh: grokFresh,
  lastSessionText: grokText,
  resumeArgv: (id) => resume(config, id),
  liveAskArgv: (prompt, sessionId, trust) => liveAsk(config, prompt, sessionId, trust),
};
