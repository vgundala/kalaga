import { LIMIT_PATTERNS } from '../limits.ts';
import type { AgentConfig } from '../config.ts';
import { liveAskArgv as liveAsk, resumeArgv as resume } from './argv.ts';
import { withinSessionTtl } from './ttl.ts';
import fs from 'node:fs';
import path from 'node:path';
import { claudeProjectDir, claudeSessionFiles, tailBytes, USAGE_MAX_BYTES } from '../config.ts';
import { tailFile } from './store-shared.ts';
import { inWindow } from './store-shared.ts';
import type { VendorAdapter } from './types.ts';

const WINDOW_MS = 5 * 60 * 60 * 1000;

function claudeUsage(repoDir: string): { tokens: number; lastUsed: number | null; sessionHint: string | null } {
  const files = claudeSessionFiles(repoDir); // C3 shared helper + C2 disambig
  if (!files.length) return { tokens: 0, lastUsed: null, sessionHint: null };
  const newestFile = files[0]; // newest-first
  const full = path.join(claudeProjectDir(repoDir), newestFile);
  let tokens = 0;
  let fileMtime = 0;
  try { fileMtime = fs.statSync(full).mtimeMs; } catch { /* */ }
  // Bounded tail read. Count only turns inside the rolling 5-hour window
  // (entry timestamp when it parses, otherwise the file mtime).
  const lines = tailBytes(full, USAGE_MAX_BYTES).split('\n');
  for (const line of lines) {
    if (!line.includes('"usage"')) continue;
    try {
      const j = JSON.parse(line);
      let ts = Number.NaN;
      if (typeof j.timestamp === 'string' || typeof j.timestamp === 'number') ts = Date.parse(String(j.timestamp));
      if (Number.isNaN(ts)) ts = fileMtime;
      if (!inWindow(ts, WINDOW_MS)) continue;
      const u = j.message?.usage ?? j.usage;
      if (u && typeof u === 'object') {
        // Fresh work only: new input + output + cache writes.
        // cache_read is re-reading the same context — counting it inflates
        // the number by orders of magnitude (e.g. 17M for a 170k session).
        tokens += (u.input_tokens ?? 0) + (u.output_tokens ?? 0)
          + (u.cache_creation_input_tokens ?? 0);
      }
    } catch { /* skip bad line */ }
  }
  return { tokens, lastUsed: fileMtime || null, sessionHint: newestFile };
}

/** Assistant text and error strings from a Claude JSONL tail. User prompts,
 *  tool_result payloads, and truncated/unparseable lines are discarded. */
export function claudePlainFromJsonl(raw: string): string {
  const parts: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const j = parsed as Record<string, unknown>;
    const type = typeof j.type === 'string' ? j.type : '';
    if (type === 'user' || type === 'tool_result') continue;
    const msg = (j.message && typeof j.message === 'object') ? j.message as Record<string, unknown> : undefined;
    const role = typeof msg?.role === 'string' ? msg.role : '';
    if (role === 'user' || role === 'tool') continue;
    const interesting = type === 'assistant' || role === 'assistant' || type === 'error' || j.is_error === true || typeof j.error === 'string';
    if (!interesting) continue;
    const text = pullClaudeText(msg?.content ?? j.error ?? (j.is_error ? j.result : undefined));
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

export function pullClaudeText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => {
      if (typeof c === 'string') return c;
      if (!c || typeof c !== 'object') return '';
      const o = c as Record<string, unknown>;
      if (o.type === 'tool_result' || o.type === 'tool_use') return '';
      if (typeof o.text === 'string') return o.text;
      if (typeof o.content === 'string') return o.content;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') {
    const o = content as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text;
    if (typeof o.message === 'string') return o.message;
  }
  return '';
}

async function claudeFresh(repoDir: string, rec: { id: string; at: string }): Promise<boolean> {
  if (!withinSessionTtl(rec.at)) return false;
  return fs.existsSync(path.join(claudeProjectDir(repoDir), `${rec.id}.jsonl`));
}

async function claudeText(repoDir: string): Promise<string> {
  const files = claudeSessionFiles(repoDir);
  if (!files.length) return '';
  return claudePlainFromJsonl(tailFile(path.join(claudeProjectDir(repoDir), files[0])));
}

const config: AgentConfig = {
  key: 'claude',
  interactive: ['claude'],
  promptPrefix: '',
  trustFlags: [],
  headless: ['--disallowedTools', 'Edit,Write,MultiEdit,Bash', '-p', '--output-format', 'text'],
  resumeByIdPrefix: ['-r'],
  ceiling: 250_000,
  limitPatterns: [...LIMIT_PATTERNS],
  store: { kind: 'jsonl' },
};

export const claudeAdapter: VendorAdapter = {
  key: 'claude',
  config,
  usage: async (repoDir) => claudeUsage(repoDir),
  sessionFresh: claudeFresh,
  lastSessionText: claudeText,
  resumeArgv: (id) => resume(config, id),
  liveAskArgv: (prompt, sessionId, trust) => liveAsk(config, prompt, sessionId, trust),
};
