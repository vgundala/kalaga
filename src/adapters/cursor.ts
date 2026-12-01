import { LIMIT_PATTERNS } from '../limits.ts';
import type { AgentConfig } from '../config.ts';
import { liveAskArgv as liveAsk, resumeArgv as resume } from './argv.ts';
import { withinSessionTtl } from './ttl.ts';
import type { VendorAdapter } from './types.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CURSOR_META_SCAN_CAP } from '../config.ts';
import { inWindow, repoPathVariants, tailFile } from './store-shared.ts';

const WINDOW_MS = 24 * 60 * 60 * 1000;

function cursorUsage(repoDir: string): { tokens: number; lastUsed: number | null; sessionHint: string | null } {
  const root = path.join(os.homedir(), '.cursor', 'chats');
  let best: { tokens: number; mtime: number; hint: string } | null = null;
  let scanned = 0;
  try {
    for (const outer of fs.readdirSync(root)) {
      if (scanned >= CURSOR_META_SCAN_CAP) break;
      const od = path.join(root, outer);
      if (!fs.statSync(od).isDirectory()) continue;
      for (const chat of fs.readdirSync(od)) {
        if (scanned >= CURSOR_META_SCAN_CAP) break;
        const metaPath = path.join(od, chat, 'meta.json');
        if (!fs.existsSync(metaPath)) continue;
        scanned++;
        let meta: { cwd?: string; updatedAtMs?: number; hasConversation?: boolean };
        try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { continue; }
        if (!meta.cwd || !repoPathVariants(repoDir).includes(meta.cwd) || !meta.hasConversation) continue;
        const chatDir = path.join(od, chat);
        let dirMtime = 0;
        try { dirMtime = fs.statSync(chatDir).mtimeMs; } catch { dirMtime = meta.updatedAtMs ?? 0; }
        if (!inWindow(dirMtime, WINDOW_MS)) continue;
        // No token store exposed: estimate ~2.5k tokens per conversation file present.
        let files = 0;
        try { files = fs.readdirSync(chatDir).length; } catch { /* */ }
        const mtime = meta.updatedAtMs ?? dirMtime;
        if (!best || mtime > best.mtime) best = { tokens: files * 2500, mtime, hint: chat };
      }
    }
  } catch { /* no chats dir */ }
  return best ? { tokens: best.tokens, lastUsed: best.mtime, sessionHint: best.hint } : { tokens: 0, lastUsed: null, sessionHint: null };
}

async function cursorFresh(_repoDir: string, rec: { id: string; at: string }): Promise<boolean> {
  if (!withinSessionTtl(rec.at)) return false;
  const root = path.join(os.homedir(), '.cursor', 'chats');
  try {
    for (const outer of fs.readdirSync(root)) {
      const od = path.join(root, outer);
      if (!fs.statSync(od).isDirectory()) continue;
      if (fs.existsSync(path.join(od, rec.id))) return true;
    }
  } catch { /* fail open */ }
  return true;
}

async function cursorText(repoDir: string): Promise<string> {
  const root = path.join(os.homedir(), '.cursor', 'chats');
  try {
    let bestDir: string | null = null; let bestM = 0; let scanned = 0;
    const variants = repoPathVariants(repoDir);
    for (const outer of fs.readdirSync(root)) {
      if (scanned >= CURSOR_META_SCAN_CAP) break;
      const od = path.join(root, outer);
      if (!fs.statSync(od).isDirectory()) continue;
      for (const chat of fs.readdirSync(od)) {
        if (scanned >= CURSOR_META_SCAN_CAP) break;
        const metaPath = path.join(od, chat, 'meta.json');
        if (!fs.existsSync(metaPath)) continue;
        scanned++;
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          if (!meta.cwd || !variants.includes(meta.cwd) || !meta.hasConversation) continue;
          const m = meta.updatedAtMs ?? 0;
          if (m > bestM) { bestM = m; bestDir = path.join(od, chat); }
        } catch { /* */ }
      }
    }
    if (!bestDir) return '';
    return fs.readdirSync(bestDir).filter((f) => f.endsWith('.json')).map((f) => tailFile(path.join(bestDir, f))).join('\n');
  } catch { return ''; }
}

const config: AgentConfig = {
  key: 'cursor',
  interactive: ['cursor-agent'],
  promptPrefix: '',
  trustFlags: ['--trust'],
  headless: ['--mode', 'ask', '-p', '--output-format', 'text'],
  resumeByIdPrefix: ['--resume'],
  ceiling: 250_000,
  limitPatterns: [...LIMIT_PATTERNS],
  store: { kind: 'meta' },
};

export const cursorAdapter: VendorAdapter = {
  key: 'cursor',
  config,
  usage: async (repoDir) => cursorUsage(repoDir),
  sessionFresh: cursorFresh,
  lastSessionText: cursorText,
  resumeArgv: (id) => resume(config, id),
  liveAskArgv: (prompt, sessionId, trust) => liveAsk(config, prompt, sessionId, trust),
};
