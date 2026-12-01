import { LIMIT_PATTERNS } from '../limits.ts';
import type { AgentConfig } from '../config.ts';
import { liveAskArgv as liveAsk, resumeArgv as resume } from './argv.ts';
import { withinSessionTtl } from './ttl.ts';
import type { VendorAdapter } from './types.ts';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveExecutable } from '../config.ts';
import { isValidSessionId } from '../util/sessionid.ts';
import { inWindow, normalizeEpochMs, repoPathVariants, tailStringLines } from './store-shared.ts';

const WINDOW_MS = 5 * 60 * 60 * 1000;

export async function grokSessionHint(repoDir: string): Promise<{ sid: string | null; lastUsed: number | null }> {
  const dbPath = path.join(os.homedir(), '.grok', 'sessions', 'session_search.sqlite');
  try {
    const { ignoreSqliteExperimentalWarning } = await import('./util/sqlitewarn.ts');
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

async function grokUsage(repoDir: string): Promise<{ tokens: number; lastUsed: number | null; sessionHint: string | null }> {
  const hint = await grokSessionHint(repoDir);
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
  try {
    const { ignoreSqliteExperimentalWarning } = await import('../util/sqlitewarn.ts');
    ignoreSqliteExperimentalWarning();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(os.homedir(), '.grok', 'sessions', 'session_search.sqlite'), { readOnly: true });
    const row = db.prepare('select 1 from session_docs where session_id = ? limit 1').get(rec.id);
    db.close();
    return row !== undefined;
  } catch { return true; }
}

async function grokText(repoDir: string): Promise<string> {
  try {
    const { ignoreSqliteExperimentalWarning } = await import('../util/sqlitewarn.ts');
    ignoreSqliteExperimentalWarning();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(os.homedir(), '.grok', 'sessions', 'session_search.sqlite'), { readOnly: true });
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
  trustFlags: [],
  headless: ['--permission-mode', 'plan', '--output-format', 'plain', '--reasoning-effort', 'low', '--max-turns', '1', '-p'],
  resumeByIdPrefix: ['-r'],
  ceiling: 250_000,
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
