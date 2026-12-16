// The handoff state: one schema, written by Kalaga's tailers (warm, live) and
// optionally enriched by a live-ask of the agent at a chosen seam.
// Shape mirrors the user's .session_state.yaml protocol so any agent that
// already reads that file reads this one too.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_ORDER, stateFile } from '../config.ts';
import { isValidSessionId } from '../util/sessionid.ts';
import { consumeIndentedBlock, isYamlBlockIndicator, parseYamlInlineList, parseYamlScalar, renderYamlBlock, toYaml } from '../util/yaml.ts';

/** FEAT-014: the direction-change pause. It is an AGENT-facing contract, not a
 *  kalaga-side block: kalaga never stops a launch and never invents a summary.
 *  Reading the state and acting on it is fine — silently picking a NEW
 *  direction is not. The agent pauses, says what it is about to do differently,
 *  and waits for the user. This travels with the state file itself, so a CLI
 *  that only ever opens `.kala/state.yaml` still sees it. */
export const DIRECTION_PAUSE_ORDER =
  'If the work is about to change direction from next_step, pause and get the '
  + "user's approval before acting — do not silently pick a new direction.";

export interface SessionRecord {
  id: string;        // vendor-native resume token (Claude: uuid, no .jsonl)
  at: string;        // ISO when captured
}

export interface HandoffState {
  goal: string;
  /** FEAT-014: what this agent actually did, in its own words. Optional and
   *  self-authored — kalaga never requires it from the previous session and
   *  never writes one itself. Shown in `kala status` and the handoff inject
   *  when present. It is a record, not a goal, and never overwrites `goal`. */
  summary: string;
  status: 'IN_PROGRESS' | 'COMPLETED' | 'BLOCKED';
  owner: string | null;          // agent key that last owned the work
  branch: string | null;
  updated: string;               // ISO timestamp
  modified_files: string[];
  negative_constraints: string[];
  next_step: string;
  notes: string;                 // rolling free-form "where things stand"
  /** FEAT-003 H1: bullets of what already landed (code, specs, decisions). */
  done: string[];
  /** FEAT-002 R1: captured vendor session ids, per agent (last write wins). */
  sessions: Record<string, SessionRecord | undefined>;
  // provenance, kept for debugging the handoff, not shown to agents
  _source?: 'tailer' | 'live-ask' | 'manual';
}

export function blankState(repoDir: string, branch: string | null): HandoffState {
  return {
    goal: 'not captured yet — tell the coding CLI what you want; Kalaga extracts into this file',
    summary: '',
    status: 'IN_PROGRESS',
    owner: null,
    branch,
    updated: new Date().toISOString(),
    modified_files: [],
    negative_constraints: [],
    next_step: 'read the repo, then ask the user what to do',
    notes: '',
    done: [],
    sessions: {},
    _source: 'manual',
  };
}

/** FEAT-003 H5: thin = not enough grounded context for a taker to continue
 *  without inventing a new direction. Pure. Thin when ANY of: goal blank /
 *  "not captured" / <8 chars; done empty AND notes <40 chars; next_step is
 *  the blank default. */
export function isThinState(s: HandoffState): boolean {
  if (s.goal.startsWith('not captured') || s.goal.trim().length < 8) return true;
  if (s.done.length === 0 && s.notes.trim().length < 40) return true;
  if (s.next_step.trim() === 'read the repo, then ask the user what to do') return true;
  return false;
}

/** FEAT-002 R1/R3: persist a captured session id for one agent. Last write
 *  wins; returns the updated state. Skips write when id fails the allowlist
 *  (launch.isValidSessionId — resume argv must never see flag-shaped tokens). */
export function captureSession(repoDir: string, agent: string, id: string): HandoffState {
  const cur = loadState(repoDir) ?? blankState(repoDir, null);
  if (!isValidSessionId(id)) return cur;
  const next: HandoffState = { ...cur, updated: new Date().toISOString(), _source: cur._source ?? 'tailer' };
  next.sessions = { ...cur.sessions, [agent]: { id, at: new Date().toISOString() } };
  saveState(repoDir, next);
  return next;
}

/** FEAT-002 R1: parse the nested `sessions:` map (one level under agents).
 *  Tolerant: bad lines are skipped, not fatal. */
function parseSessions(raw: string): Record<string, SessionRecord | undefined> {
  const out: Record<string, SessionRecord | undefined> = {};
  let inSessions = false;
  let agent: string | null = null;
  for (const line of raw.split('\n')) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    if (/^sessions:\s*$/.test(line)) { inSessions = true; agent = null; continue; }
    if (/^[a-z_]+:/i.test(line) && !line.startsWith(' ')) { inSessions = false; agent = null; continue; }
    if (!inSessions) continue;
    const am = line.match(/^  ([a-z]+):\s*$/);
    if (am) { agent = am[1]; out[agent] = undefined; continue; }
    const kv = agent && line.match(/^    (id|at):\s*(.+)$/);
    if (kv) {
      const val = parseYamlScalar(kv[2]);
      if (kv[1] === 'id' && !isValidSessionId(val)) {
        // Drop poisoned / flag-shaped ids — do not keep a partial record.
        delete out[agent];
        agent = null;
        continue;
      }
      out[agent] = { ...(out[agent] ?? { id: '', at: '' }), [kv[1]]: val };
    }
  }
  return out;
}

/** Naive but robust YAML reader for the subset we write. Good enough for our
 *  own files; if the user hand-edits it into something fancy we fall back to
 *  blank state rather than crashing. */
const SCHEMA_KEYS = new Set([
  'goal', 'summary', 'status', 'owner', 'branch', 'updated', 'modified_files',
  'negative_constraints', 'done', 'next_step', 'notes', 'sessions',
]);
const LIST_KEYS = new Set(['modified_files', 'negative_constraints', 'done']);

function normalizeStatus(raw: string | undefined): HandoffState['status'] {
  if (raw === 'COMPLETED' || raw === 'BLOCKED' || raw === 'IN_PROGRESS') return raw;
  if (raw === 'DONE') return 'COMPLETED';
  return 'IN_PROGRESS';
}

function refuseSymlink(p: string, what: string): boolean {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) throw new Error(`refusing to ${what}: ${p} is a symlink`);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

// Collision detection: other tools (via standing orders in repo CLAUDE.md /
// AGENTS.md / etc.) may keep their own handoff state at the repo root.
// Two state files means two agents can read different contracts. Detection is
// dynamic: scan repo instruction files for root-level state-file references,
// plus a .session_state.yaml|.json fallback. At post-exit / init / handoff
// seams (never on the runAgent critical path), kala best-effort absorbs
// fresher external goal/next/done/notes/neg into .kala/state.yaml and names
// the external file in the inject so the next CLI converges on .kala only.
const EXTERNAL_INSTRUCTION_FILES = [
  'CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.cursorrules',
  '.claude/CLAUDE.md', '.claude/CLAUDE.local.md', '.cursor/rules',
];
const EXTERNAL_SCAN_CAP = 512 * 1024;
// Only names that plausibly track handoff/session state — keeps a project's
// own config.yaml / package.json out of the "other state mechanism" set.
const EXTERNAL_STATE_NAME_RE = /state|session|handoff/i;
/** Root-level `<basename>.(yaml|yml|json)` reference. Lookbehind rejects the
 *  basename of a qualified path (`.kala/state.yaml` → our own file). */
const EXTERNAL_STATE_REF_RE = /(?<![/\w])([A-Za-z0-9_.-]+)\.(?:yaml|yml|json)\b/gi;

function existsAsFile(p: string): boolean {
  try { return fs.lstatSync(p).isFile(); } catch { return false; }
}

/** Returns root-level, kala-external state files that exist in `repoDir`
 *  (empty = clean). Detection is dynamic: it reads the repo's instruction
 *  files for state-file references, so a repo's own standing order (e.g. a
 *  global CLAUDE.md) names its file without kala hardcoding it. */
export function externalStateFiles(repoDir: string): string[] {
  const found = new Set<string>();
  const addIfStateFile = (candidate: string): void => {
    if (candidate.includes('/')) return; // only repo-root files
    if (!EXTERNAL_STATE_NAME_RE.test(candidate)) return;
    if (existsAsFile(path.join(repoDir, candidate))) found.add(candidate);
  };
  for (const rel of EXTERNAL_INSTRUCTION_FILES) {
    const full = path.join(repoDir, rel);
    if (!existsAsFile(full)) continue;
    let raw: string;
    try { raw = fs.readFileSync(full, 'utf8').slice(0, EXTERNAL_SCAN_CAP); } catch { continue; }
    for (const m of raw.matchAll(EXTERNAL_STATE_REF_RE)) addIfStateFile(m[0]);
  }
  // Fallback for the common convention even when no instruction file names it.
  for (const cand of ['.session_state.yaml', '.session_state.json']) addIfStateFile(cand);
  // FEAT-011 P8: pi's crust extension archives handoffs to YAML. Detected by
  // known path only — the archive body is never read (it may hold secrets).
  if (existsAsFile(path.join(repoDir, '.pi', '.crust-auto-state.yaml'))) {
    found.add('.pi/.crust-auto-state.yaml');
  }
  return [...found];
}

/** One-line stderr notice when other state trackers coexist in this repo. */
export function externalStateNotice(files: string[]): string {
  return `kalaga: external state detected: ${files.join(', ')} — not kala-managed. Kalaga absorbs fresher goal/next/done into .kala/state.yaml at handoff/init; maintain only .kala/state.yaml going forward.`;
}

interface ExternalSnapshot {
  file: string;
  ts: number;
  goal: string;
  next_step: string;
  notes: string;
  done: string[];
  negative_constraints: string[];
}

/** Best-effort read of one external state file. Never throws; null on any
 *  problem (symlink, unreadable, not a handoff-style state file, too big).
 *  Values are trusted the same way `.kala/state.yaml` is: they enter the
 *  inject only through the existing sanitization path. */
function readExternalSnapshot(repoDir: string, file: string): ExternalSnapshot | null {
  const p = path.join(repoDir, file);
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 1_000_000) return null;
    const parsed = parseHandoffYaml(fs.readFileSync(p, 'utf8'));
    if (!parsed) return null;
    return {
      file,
      ts: Date.parse(parsed.top.updated ?? '') || st.mtimeMs,
      goal: (parsed.top.goal ?? '').trim(),
      next_step: (parsed.top.next_step ?? '').trim(),
      notes: (parsed.top.notes ?? '').trim(),
      done: parsed.lists.done,
      negative_constraints: parsed.lists.negative_constraints,
    };
  } catch {
    return null;
  }
}

const EXTERNAL_BLANK_GOAL = 'not captured';
const EXTERNAL_BLANK_NEXT = 'read the repo, then ask the user what to do';

/** Best-effort, freshness-aware merge of any external state trackers into the
 *  current `.kala/state.yaml` so a handoff carries the most accurate picture
 *  at that moment — kala cannot control other processes, but it can read
 *  what they left on disk. Rules:
 *  - blank/placeholder kala fields ← freshest external value
 *  - non-blank kala fields ← external value only if external is newer
 *  - done / negative_constraints ← union (newest-kept, capped)
 *  - kala-owned fields (status, owner, branch, modified_files, sessions) are
 *    never touched. Returns null when there is nothing to merge. */
export function mergeExternalState(repoDir: string): { patch: Partial<HandoffState>; files: string[] } | null {
  const files = externalStateFiles(repoDir);
  if (!files.length) return null;
  const kala = loadState(repoDir);
  const kalaTs = kala ? Date.parse(kala.updated) || 0 : 0;
  const kalaGoalBlank = !kala || !kala.goal.trim() || kala.goal.startsWith(EXTERNAL_BLANK_GOAL);
  const kalaNextBlank = !kala || !kala.next_step.trim() || kala.next_step.trim() === EXTERNAL_BLANK_NEXT;
  const kalaNotesBlank = !kala || !kala.notes.trim();

  const snaps = files
    .map((f) => ({ f, s: readExternalSnapshot(repoDir, f) }))
    .filter((x): x is { f: string; s: ExternalSnapshot } => x.s !== null)
    .sort((a, b) => b.s.ts - a.s.ts);
  if (!snaps.length) return null;

  const patch: Partial<HandoffState> = {};
  const used = new Set<string>();
  const doneBase = (kala?.done ?? []).map((d) => d.trim()).filter(Boolean);
  const negBase = (kala?.negative_constraints ?? []).map((d) => d.trim()).filter(Boolean);
  const doneSeen = new Set(doneBase);
  const negSeen = new Set(negBase);
  const doneExtra: string[] = [];
  const negExtra: string[] = [];

  for (const { f, s } of snaps) {
    const fresher = s.ts > kalaTs;
    if (s.goal && (kalaGoalBlank || fresher) && !patch.goal) { patch.goal = s.goal; used.add(f); }
    if (s.next_step && (kalaNextBlank || fresher) && !patch.next_step) { patch.next_step = s.next_step; used.add(f); }
    if (s.notes && (kalaNotesBlank || fresher) && !patch.notes) { patch.notes = s.notes; used.add(f); }
    for (const d of s.done) {
      const t = d.trim();
      if (t && !doneSeen.has(t)) { doneSeen.add(t); doneExtra.push(t); used.add(f); }
    }
    for (const n of s.negative_constraints) {
      const t = n.trim();
      if (t && !negSeen.has(t)) { negSeen.add(t); negExtra.push(t); used.add(f); }
    }
  }

  if (doneExtra.length) patch.done = [...doneBase, ...doneExtra].slice(-12);
  if (negExtra.length) patch.negative_constraints = [...negBase, ...negExtra].slice(-20);

  if (!Object.keys(patch).length) return null;
  return { patch, files: [...used] };
}

/** Tolerant parse of the YAML subset we write (and that the session-state
 *  protocol uses). Unknown keys land in `top` but do not count as a
 *  recognized state file. null when no known key was seen. */
function parseHandoffYaml(raw: string): { top: Record<string, string>; lists: Record<string, string[]> } | null {
  try {
    const top: Record<string, string> = {};
    const lists: Record<string, string[]> = { modified_files: [], negative_constraints: [], done: [] };
    let cur: string | null = null;
    let saw = false;
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*#/.test(line) || !line.trim()) continue;
      const li = line.match(/^\s*-\s*(.*)$/);
      if (li && cur && lists[cur]) { lists[cur].push(parseYamlScalar(li[1])); continue; }
      const kv = line.match(/^([a-z_]+):\s*(.*)$/);
      if (!kv) { cur = null; continue; }
      const key = kv[1];
      if (SCHEMA_KEYS.has(key)) saw = true;
      cur = key;
      const block = isYamlBlockIndicator(kv[2]);
      if (block) {
        const consumed = consumeIndentedBlock(lines, i + 1);
        const text = renderYamlBlock(consumed.lines, block.style, block.strip);
        if (LIST_KEYS.has(key)) lists[key] = text ? text.split('\n').filter((x) => x.length > 0) : [];
        else top[key] = text;
        cur = null;
        i = consumed.next - 1;
        continue;
      }
      const inline = parseYamlInlineList(kv[2]);
      if (inline && LIST_KEYS.has(key)) { lists[key] = inline.filter((x) => x !== ''); cur = null; continue; }
      const v = parseYamlScalar(kv[2]);
      if (LIST_KEYS.has(key)) { lists[key] = v && v !== '[]' ? [v] : []; }
      else top[key] = v;
    }
    if (!saw) return null;
    return { top, lists };
  } catch {
    return null;
  }
}

export function loadState(repoDir: string): HandoffState | null {
  const f = stateFile(repoDir);
  const dir = path.dirname(f);
  if (!refuseSymlink(dir, 'read state')) return null;
  if (!refuseSymlink(f, 'read state')) return null;
  let raw: string;
  try { raw = fs.readFileSync(f, 'utf8'); } catch { return null; }
  const parsed = parseHandoffYaml(raw);
  if (!parsed) return null;
  const { top, lists } = parsed;
  const orNull = (v: string | undefined) => (v && v !== 'null' ? v : null);
  const owner = orNull(top.owner);
  return {
    goal: top.goal ?? '',
    summary: top.summary ?? '',
    status: normalizeStatus(top.status),
    // owner is interpolated into the handoff prompt — only known
    // agent keys are trustworthy; anything else (poisoned state) → null.
    owner: owner && (AGENT_ORDER as readonly string[]).includes(owner) ? owner : null,
    branch: orNull(top.branch),
    updated: top.updated ?? new Date().toISOString(),
    modified_files: lists.modified_files,
    negative_constraints: lists.negative_constraints,
    done: lists.done,
    next_step: top.next_step ?? '',
    notes: top.notes ?? '',
    sessions: parseSessions(raw),
  };
}

export function saveState(repoDir: string, s: HandoffState): void {
  // SEC-001 S1–S4: refuse symlinked state paths, require a real .kala dir,
  // write 0600, and replace atomically (temp + rename).
  const dir = path.dirname(stateFile(repoDir));
  const f = stateFile(repoDir);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    fs.mkdirSync(dir, { recursive: true });
    st = fs.lstatSync(dir);
  }
  if (st.isSymbolicLink()) throw new Error(`refusing to write state: ${dir} is a symlink`);
  if (!st.isDirectory()) throw new Error(`refusing to write state: ${dir} is not a directory`);
  try {
    if (fs.lstatSync(f).isSymbolicLink()) throw new Error(`refusing to write state: ${f} is a symlink`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const clean = { ...s };
  delete (clean as { _source?: string })._source;
  // FEAT-002 R1: emit sessions as a nested map (drop undefined entries).
  const sessions: Record<string, { id: string; at: string }> = {};
  for (const [k, v] of Object.entries(s.sessions ?? {})) if (v?.id && v?.at) sessions[k] = v;
  let out = `# kalaga handoff state — read this before acting.\n`;
  out += `# written by: ${s._source ?? 'kalaga'} at ${s.updated}\n`;
  // FEAT-014: the contract rides in the file, so a CLI that opens only this
  // file (no kalaga inject) still sees what it owes and when to pause.
  out += `# Contract: record summary (what you did) and next_step (one action).\n`;
  out += `# ${DIRECTION_PAUSE_ORDER}\n`;
  out += toYaml({
    goal: s.goal,
    summary: s.summary ?? '',
    status: s.status,
    owner: s.owner,
    branch: s.branch,
    updated: s.updated,
    modified_files: s.modified_files,
    negative_constraints: s.negative_constraints,
    done: s.done,
    next_step: s.next_step,
    notes: s.notes,
    sessions,
  });
  const tmp = path.join(dir, `.${path.basename(f)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, out, { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(tmp, f); }
  catch (e) { try { fs.unlinkSync(tmp); } catch { /* already gone */ } throw e; }
}

/** Merge a partial update into the current state (or a blank one), bumping
 *  `updated`. This is what tailers call as facts change. */
export function mergeState(repoDir: string, patch: Partial<HandoffState>, source: HandoffState['_source'] = 'tailer'): HandoffState {
  const cur = loadState(repoDir) ?? blankState(repoDir, null);
  const next: HandoffState = { ...cur, ...patch, updated: new Date().toISOString(), _source: source };
  if (patch.branch !== undefined) next.branch = patch.branch;
  if (!next.modified_files.length) next.modified_files = [];
  saveState(repoDir, next);
  return next;
}

// P1: handoffPrompt removed — the single prompt API lives in src/prompt.ts
// (handoffInject), which sanitizes untrusted state fields.
