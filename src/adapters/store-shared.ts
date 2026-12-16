import fs from 'node:fs';

export const TAIL_BYTES = 64 * 1024;

/** SEC-001 R1: never an unbounded readFileSync on a huge session log. Lives
 *  here (not config.ts) so adapters can read it without an import cycle. */
export const USAGE_MAX_BYTES = 8 * 1024 * 1024;

/** Read up to `maxBytes` from the end of `p`. When truncated, drop any partial leading line. */
export function tailFile(p: string, maxBytes = TAIL_BYTES): string {
  try {
    const st = fs.statSync(p);
    if (st.size === 0 || maxBytes <= 0) return '';
    const start = Math.max(0, st.size - maxBytes);
    const readFrom = start > 0 ? start - 1 : 0;
    const len = st.size - readFrom;
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(len);
    try {
      fs.readSync(fd, buf, 0, len, readFrom);
    } finally {
      fs.closeSync(fd);
    }
    if (start === 0) return buf.toString('utf8');
    if (buf[0] === 0x0a) return buf.subarray(1).toString('utf8');
    const tail = buf.subarray(1);
    const nl = tail.indexOf(0x0a);
    return nl >= 0 ? tail.subarray(nl + 1).toString('utf8') : '';
  } catch { return ''; }
}

export function tailStringLines(raw: string, maxChars = TAIL_BYTES): string {
  if (raw.length <= maxChars) return raw;
  const start = raw.length - maxChars;
  if (raw[start - 1] === '\n') return raw.slice(start);
  const nl = raw.indexOf('\n', start);
  return nl >= 0 ? raw.slice(nl + 1) : '';
}

export function inWindow(ts: number, windowMs: number, now = Date.now()): boolean {
  return Number.isFinite(ts) && ts <= now + 60_000 && now - ts <= windowMs;
}

/** Normalize Unix seconds (< 1e11), Unix ms, or ISO string to epoch ms. */
export function normalizeEpochMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e11 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

export function repoPathVariants(repoDir: string): string[] {
  const out = [repoDir];
  try {
    const real = fs.realpathSync.native(repoDir);
    if (!out.includes(real)) out.push(real);
  } catch { /* ignore */ }
  if (process.platform === 'darwin' && repoDir.startsWith('/private/')) {
    const stripped = repoDir.slice('/private'.length);
    if (!out.includes(stripped)) out.push(stripped);
  }
  return out;
}
