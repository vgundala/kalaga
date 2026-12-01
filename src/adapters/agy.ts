import { LIMIT_PATTERNS } from '../limits.ts';
import type { AgentConfig } from '../config.ts';
import { liveAskArgv as liveAsk, resumeArgv as resume } from './argv.ts';
import { withinSessionTtl } from './ttl.ts';
import type { VendorAdapter } from './types.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isValidSessionId } from '../util/sessionid.ts';
import { repoPathVariants } from './store-shared.ts';

/** Antigravity CLI (agy) session root under ~/.gemini/antigravity-cli. */
export function agyCliRoot(home = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity-cli');
}

export function agyConversationDbPath(sessionId: string, home = os.homedir()): string {
  return path.join(agyCliRoot(home), 'conversations', `${sessionId}.db`);
}

/**
 * Resolve agy's conversation id for a repo cwd.
 * Signature (verified Antigravity CLI):
 *   ~/.gemini/antigravity-cli/cache/last_conversations.json  { absCwd: uuid }
 *   ~/.gemini/antigravity-cli/conversations/<uuid>.db        must exist
 * Optional: conversation_metadata.json last_modified_time → lastUsed.
 * Never reads oauth / keyring files. Returns null when any check fails.
 */
export function resolveAgySession(
  repoDir: string,
  home = os.homedir(),
): { sid: string; lastUsed: number | null } | null {
  const lastPath = path.join(agyCliRoot(home), 'cache', 'last_conversations.json');
  let map: Record<string, unknown>;
  try {
    map = JSON.parse(fs.readFileSync(lastPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  const raw = repoPathVariants(repoDir).map((k) => map[k]).find((v) => typeof v === 'string');
  if (typeof raw !== 'string' || !isValidSessionId(raw)) return null;
  const dbPath = agyConversationDbPath(raw, home);
  try {
    if (!fs.statSync(dbPath).isFile()) return null;
  } catch {
    return null;
  }
  let lastUsed: number | null = null;
  try {
    lastUsed = fs.statSync(dbPath).mtimeMs;
  } catch { /* */ }
  const metaPath = path.join(agyCliRoot(home), 'cache', 'conversation_metadata.json');
  try {
    const metaRoot = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      conversations?: Record<string, { last_modified_time?: string }>;
    };
    const ts = metaRoot.conversations?.[raw]?.last_modified_time;
    const parsed = ts ? Date.parse(ts) : Number.NaN;
    if (!Number.isNaN(parsed)) lastUsed = parsed;
  } catch { /* mtime fallback already set */ }
  return { sid: raw, lastUsed };
}

/** agy: session id for resume/live-ask; tokens stay 0 (no public usage store). */
export function agySessionHint(repoDir: string, home = os.homedir()): { sid: string | null; lastUsed: number | null } {
  const hit = resolveAgySession(repoDir, home);
  return hit ? { sid: hit.sid, lastUsed: hit.lastUsed } : { sid: null, lastUsed: null };
}

function agyUsage(repoDir: string): { tokens: number; lastUsed: number | null; sessionHint: string | null } {
  const hint = agySessionHint(repoDir);
  return {
    tokens: 0,
    lastUsed: hint.lastUsed,
    sessionHint: hint.sid && isValidSessionId(hint.sid) ? hint.sid : null,
  };
}

async function agyFresh(_repoDir: string, rec: { id: string; at: string }): Promise<boolean> {
  if (!withinSessionTtl(rec.at)) return false;
  return fs.existsSync(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations', `${rec.id}.db`));
}

async function agyText(repoDir: string): Promise<string> {
  try {
    const lastPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json');
    const map = JSON.parse(fs.readFileSync(lastPath, 'utf8')) as Record<string, unknown>;
    const sid = repoPathVariants(repoDir).map((k) => map[k]).find((v) => typeof v === 'string');
    if (typeof sid !== 'string' || !isValidSessionId(sid)) return '';
    const metaPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'cache', 'conversation_metadata.json');
    const metaRoot = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      conversations?: Record<string, { summary?: { Title?: string; Preview?: string } }>;
    };
    const s = metaRoot.conversations?.[sid]?.summary;
    const parts = [s?.Title, s?.Preview].filter((x): x is string => typeof x === 'string' && x.length > 0);
    return parts.join('\n');
  } catch { return ''; }
}

const config: AgentConfig = {
  key: 'agy',
  interactive: ['agy'],
  promptPrefix: '-i',
  trustFlags: [],
  headless: ['--mode', 'plan', '--effort', 'low', '--disable-slash-commands', '-p', '--output-format', 'text'],
  resumeByIdPrefix: ['--conversation'],
  ceiling: 250_000,
  limitPatterns: [...LIMIT_PATTERNS],
  store: { kind: 'meta', dir: '.gemini/antigravity-cli' },
  metadataOnlyStore: true,
};

export const agyAdapter: VendorAdapter = {
  key: 'agy',
  config,
  usage: async (repoDir) => agyUsage(repoDir),
  sessionFresh: agyFresh,
  lastSessionText: agyText,
  resumeArgv: (id) => resume(config, id),
  liveAskArgv: (prompt, sessionId, trust) => liveAsk(config, prompt, sessionId, trust),
};
