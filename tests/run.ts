// OPS-001 O5 — durable, dependency-free test suite.
// Run: `npm test` or `node tests/run.ts`. No network; fixtures live in a
// throwaway dir under os.tmpdir(), removed on exit. Never touches the real
// ~/.claude or ~/.kala (HOME + KALA_HOME are redirected for the run).
import assert from 'node:assert';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RAW_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'kala-test-'));
const ROOT = (() => {
  try { return fs.realpathSync.native(RAW_ROOT); }
  catch { return RAW_ROOT; }
})();
const HOME = path.join(ROOT, 'home');
const KALA = path.join(ROOT, 'kala');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(KALA, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.KALA_HOME = KALA;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..', 'src');
const srcUrl = (rel: string): string => pathToFileURL(path.join(SRC, rel)).href;
const repoDir = path.join(ROOT, 'repo');
fs.mkdirSync(repoDir, { recursive: true });

let pass = 0, fail = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  catch (e) { fail++; console.error(`  \x1b[31m✗\x1b[0m ${name}\n      ${(e as Error).message}`); }
}
function section(h: string): void { console.log(`\n${h}`); }

// dynamic imports AFTER env redirect so os.homedir() sees the fake HOME
const { sanitizeHandoffField, handoffInject } = await import(srcUrl('prompt.ts'));
const { classifyExit, scanChunk } = await import(srcUrl('trap.ts'));
const cfg = await import(srcUrl('config.ts'));
const state = await import(srcUrl('state/state.ts'));
const trust = await import(srcUrl('trust.ts'));
const launch = await import(srcUrl('launch.ts'));
const liveask = await import(srcUrl('liveask.ts'));
const picker = await import(srcUrl('picker.ts'));
const yaml = await import(srcUrl('util/yaml.ts'));
const gitmod = await import(srcUrl('state/git.ts'));
const ledger = await import(srcUrl('ledger.ts'));
const { parseCliArgs } = await import(srcUrl('util/cliargs.ts'));
const REPO = path.resolve(HERE, '..');
const BIN = path.join(REPO, 'bin', 'kala');

section('ARCH-002: vendor adapter registry');
await test('every agent has a store adapter and a hook policy adapter', async () => {
  const hooks = await import(srcUrl('adapters/hook-index.ts'));
  for (const key of cfg.AGENT_ORDER) {
    const store = cfg.adapterFor(key);
    assert.strictEqual(store.key, key);
    assert.strictEqual(store.config.key, key);
    const hook = hooks.hookAdapterFor(key);
    assert.strictEqual(hook.key, key);
    assert.ok(hook.relPath.length > 0);
  }
  assert.throws(() => cfg.adapterFor('nope'), /unknown agent/);
});

section('Grok Build: cursor-agent folds into grok');
await test('same realpath is one pool; distinct binaries stay separate', () => {
  assert.strictEqual(cfg.cursorFoldsIntoGrok('/opt/agent-host', '/opt/agent-host'), true);
  assert.strictEqual(cfg.cursorFoldsIntoGrok('/opt/cursor-agent', '/opt/agent-host'), false);
  assert.strictEqual(cfg.cursorFoldsIntoGrok(null, '/opt/agent-host'), false);
  assert.strictEqual(cfg.cursorFoldsIntoGrok('/opt/agent-host', null), false);
});
await test('PATH: identical executables hide cursor; two files keep it', async () => {
  if (process.platform === 'win32') return;
  const dir = path.join(ROOT, 'fold-bin');
  fs.mkdirSync(dir, { recursive: true });
  const host = path.join(dir, 'agent-host');
  fs.writeFileSync(host, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.symlinkSync(host, path.join(dir, 'grok'));
  fs.symlinkSync(host, path.join(dir, 'cursor-agent'));
  const prev = process.env.PATH;
  try {
    process.env.PATH = dir;
    cfg.clearResolvedCache();
    assert.strictEqual(cfg.cursorAgentFoldsIntoGrok(), true);
    assert.strictEqual(cfg.rosterKey('cursor'), 'grok');
    assert.strictEqual(cfg.isInstalled(cfg.AGENTS.cursor), false);
    assert.strictEqual(cfg.isInstalled(cfg.AGENTS.grok), true);
    const folded = await ledger.readLedger(path.join(ROOT, 'fold-repo'));
    assert.strictEqual(folded.some((u) => u.agent === 'cursor'), false);
    assert.strictEqual(folded.find((u) => u.agent === 'grok')?.installed, true);

    fs.unlinkSync(path.join(dir, 'grok'));
    fs.unlinkSync(path.join(dir, 'cursor-agent'));
    fs.writeFileSync(path.join(dir, 'grok'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'cursor-agent'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    cfg.clearResolvedCache();
    assert.strictEqual(cfg.cursorAgentFoldsIntoGrok(), false);
    assert.strictEqual(cfg.rosterKey('cursor'), 'cursor');
    assert.strictEqual(cfg.isInstalled(cfg.AGENTS.cursor), true);
    const split = await ledger.readLedger(path.join(ROOT, 'fold-repo'));
    assert.strictEqual(split.find((u) => u.agent === 'cursor')?.installed, true);
  } finally {
    process.env.PATH = prev;
    cfg.clearResolvedCache();
  }
});

section('sanitize / inject (P2/P3)');
await test('strips C0 controls + DEL, keeps \\n \\t', () => {
  assert.strictEqual(sanitizeHandoffField('a\x00b\x08c\x07f\x09g\nh\x1fi\x7f', 100), 'abcf\tg\nhi');
});
await test('truncates with … at cap', () => {
  const out = sanitizeHandoffField('x'.repeat(600), 500);
  assert.strictEqual(out.length, 500); assert.ok(out.endsWith('…'));
});
await test('FEAT-003: default inject is protocol mode (Goal/Done/Next + standing orders)', () => {
  const s = state.blankState('/tmp/x', null);
  s.goal = 'ship the CLI'; s.next_step = 'do it'; s.owner = 'claude';
  s.done = ['landed auth', 'landed tests'];
  const inj = handoffInject(s, false);
  assert.ok(inj.includes('Read .kala/state.yaml'), 'pointer');
  assert.ok(inj.includes('Goal: ship the CLI'), 'goal');
  assert.ok(inj.includes('Done: landed auth') && inj.includes('Done: landed tests'), 'done bullets');
  assert.ok(inj.includes('Next step: do it'), 'next');
  assert.ok(inj.includes('Maintain .kala/state.yaml'), 'standing orders');
});
await test('FEAT-003: protocol inject sanitizes + caps done list (12 × 300)', () => {
  const s = state.blankState('/tmp/x', null);
  s.done = Array.from({ length: 20 }, (_, i) => `item${i}:${'x'.repeat(400)}`);
  const inj = handoffInject(s, false);
  assert.ok(!inj.includes('item7:'), 'oldest 8 dropped (keep newest 12)');
  assert.ok(inj.includes('item8:'), 'newest-12 boundary kept');
  assert.ok(inj.includes('item19:'), 'newest kept');
  assert.ok(!inj.includes('x'.repeat(301)), 'per-item cap enforced');
});
await test('FEAT-003: rich inject adds modified files + context', () => {
  const s = state.blankState('/tmp/x', null);
  s.goal = 'SECRET'; s.modified_files = ['a.ts']; s.notes = 'where things stand';
  const inj = handoffInject(s, true);
  assert.ok(inj.includes('SECRET') && inj.includes('Modified files: a.ts') && inj.includes('Context: where things stand'));
});
await test('SEC: rich inject sanitizes modified_files (controls + caps)', () => {
  const s = state.blankState('/tmp/x', null);
  s.goal = 'g'; s.next_step = 'n';
  s.modified_files = ['ok.ts', 'bad\x00\x07path.ts', 'x'.repeat(400)];
  const inj = handoffInject(s, true);
  assert.ok(!inj.includes('\x00') && !inj.includes('\x07'));
  assert.ok(inj.includes('badpath.ts'));
  assert.ok(inj.includes('…'));
});
await test('AUDIT: handoff inject sanitizes owner (control chars stripped)', () => {
  const s = state.blankState('/tmp/x', null);
  s.owner = 'claude\x00\x1b[31mPOISON';
  const inj = handoffInject(s, false);
  assert.ok(!inj.includes('\x00') && !inj.includes('\x1b'), 'no control chars from owner');
  assert.ok(inj.includes('Kalaga handoff from claude'), 'owner still shown');
});
await test('handoff inject carries external-state steering line when files coexist', () => {
  const s = state.blankState('/tmp/x', null);
  s.goal = 'ship the CLI';
  // no external files → no steering line
  assert.ok(!handoffInject(s, false, null, []).includes('also has'));
  // a coexisting state file → steering line present, names it, authoritative
  const inj = handoffInject(s, false, null, ['.session_state.yaml']);
  assert.ok(inj.includes('.session_state.yaml'), 'names the external file');
  assert.ok(inj.includes('authoritative'), '.kala/state.yaml wins');
  assert.ok(inj.includes('maintain only .kala/state.yaml'), 'copy once, then stop');
});

section('classifyExit / scanChunk (E2, L1)');
const hit = { matched: 'm', line: 'l', exitCode: null, agent: 'x' };
await test('hit → limit (even code 0)', () => assert.strictEqual(classifyExit({ hit, exitCode: 0, hasTail: true }), 'limit'));
await test('no tail + non-zero → suspect', () => assert.strictEqual(classifyExit({ hit: null, exitCode: 1, hasTail: false }), 'suspect'));
await test('no tail + zero → clean', () => assert.strictEqual(classifyExit({ hit: null, exitCode: 0, hasTail: false }), 'clean'));
await test('tail, no hit, non-zero → clean (crash ≠ limit)', () => assert.strictEqual(classifyExit({ hit: null, exitCode: 1, hasTail: true }), 'clean'));
await test('scanChunk: empty → null', () => assert.strictEqual(scanChunk('', cfg.AGENTS.claude, null), null));
await test('scanChunk: signature → hit', () => assert.ok(scanChunk('you have hit your usage limit', cfg.AGENTS.claude, null)?.matched));
await test('scanChunk: null exit code is a tail scan → filters apply (no fabricated limit hit)', () => {
  // recovered provider retry, compaction notice, and error text merely read
  for (const line of [
    'Hugging Face rate limit reached; retry in 5s',
    'exceeded request buffer limit while retrying upstream',
    'Compacting context',
    '- 429 too many requests (see logs/api.log)',
  ]) {
    assert.strictEqual(scanChunk(line, cfg.AGENTS.claude, null), null, `false positive on tail scan: ${line}`);
  }
});
await test('scanChunk: null exit code still catches explicit limits and anchored errors', () => {
  assert.ok(scanChunk('You have hit your usage limit for this session', cfg.AGENTS.claude, null)?.matched);
  assert.ok(scanChunk('Error: 429 too many requests', cfg.AGENTS.claude, null)?.matched);
  assert.ok(scanChunk('rate limit reached', cfg.AGENTS.claude, null)?.matched);
});
await test('scanChunk: a definite non-zero exit still scans unfiltered', () => {
  assert.ok(scanChunk('Compacting context after rate limit reached upstream', cfg.AGENTS.claude, 1)?.matched);
});

section('claude project-dir helper (C1–C3)');
await test('claudeProjectDir escapes non-alnum → dash', () => {
  assert.strictEqual(cfg.claudeProjectDir('/a/b_c.d'), path.join(HOME, '.claude', 'projects', '-a-b-c-d'));
});
await test('claudeSessionFiles disambiguates by cwd metadata', () => {
  const repo = '/tmp/disambig-repo';
  const dir = cfg.claudeProjectDir(repo);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'good.jsonl'), JSON.stringify({ cwd: repo }) + '\n');
  fs.writeFileSync(path.join(dir, 'bad.jsonl'), JSON.stringify({ cwd: '/tmp/other' }) + '\n');
  fs.utimesSync(path.join(dir, 'bad.jsonl'), new Date(), new Date()); // newer but wrong cwd
  fs.utimesSync(path.join(dir, 'good.jsonl'), new Date(Date.now() - 1000), new Date(Date.now() - 1000));
  assert.deepStrictEqual(cfg.claudeSessionFiles(repo), ['good.jsonl']);
  fs.rmSync(dir, { recursive: true, force: true });
});

section('config copy-on-load + binary resolve (M1, B1)');
await test('loadAgents returns copies; builtins intact; no invented ceiling', () => {
  const copy = cfg.loadAgents();
  copy.claude.trustFlags.push('--mutated');
  copy.claude.headless.push('--mutated');
  assert.ok(!cfg.AGENTS.claude.trustFlags.includes('--mutated'), 'loadAgents must not share arrays');
  // FEAT-012: there is no ceiling anywhere — the 250k figure was invented.
  assert.strictEqual('ceiling' in cfg.AGENTS.claude, false);
  assert.strictEqual('ceiling' in copy.claude, false);
  assert.strictEqual(cfg.AGENTS.pi?.key, 'pi');
});
await test('resolveExecutable: absolute ok, missing → null, bare → absolute', () => {
  const knownAbs = process.platform === 'win32' ? process.execPath : '/usr/bin/env';
  assert.ok(cfg.resolveExecutable(knownAbs));
  assert.strictEqual(cfg.resolveExecutable('/no/such/bin-xyz'), null);
  const n = cfg.resolveExecutable('node');
  assert.ok(n && path.isAbsolute(n));
});
await test('OPS-003 P1/P6: splitPathEnv uses path.delimiter', () => {
  const parts = cfg.splitPathEnv(['/a', '/b', '/c'].join(path.delimiter));
  assert.deepStrictEqual(parts, ['/a', '/b', '/c']);
  assert.deepStrictEqual(cfg.splitPathEnv(''), []);
});

let canCreateSymlinks = true;
try {
  const probeTarget = path.join(ROOT, '.sym-target');
  const probeLink = path.join(ROOT, '.sym-link');
  fs.writeFileSync(probeTarget, 'x');
  fs.symlinkSync(probeTarget, probeLink);
  fs.unlinkSync(probeLink);
  fs.unlinkSync(probeTarget);
} catch {
  canCreateSymlinks = false;
}
function checkMode0600(file: string): void {
  const mode = fs.statSync(file).mode & 0o777;
  if (process.platform === 'win32') {
    assert.ok((mode & 0o600) === 0o600, `expected readable/writable mode on win32, got ${mode.toString(8)}`);
  } else {
    assert.strictEqual(mode, 0o600);
  }
}
function writeStubCmd(basePath: string, jsBody: string): string {
  const jsPath = `${basePath}.mjs`;
  fs.writeFileSync(jsPath, jsBody, { mode: 0o755 });
  if (process.platform === 'win32') {
    const cmdPath = `${basePath}.cmd`;
    fs.writeFileSync(cmdPath, `@echo off\r\n"%~dp0%\\${path.basename(jsPath)}" %*\r\n`);
    return cmdPath;
  }
  const shPath = basePath;
  fs.writeFileSync(shPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`, { mode: 0o755 });
  return shPath;
}

section('safe state I/O (S1–S4)');
await test('AUDIT: loadState rejects non-agent owner (poisoned state)', () => {
  const r = path.join(ROOT, 'owner-repo');
  const s = state.blankState(r, null);
  s.owner = 'claude\x00rm -rf';
  state.saveState(r, s);
  assert.strictEqual(state.loadState(r)?.owner, null);
  const s2 = state.loadState(r);
  assert.strictEqual(s2?.owner, null);
  // a valid owner round-trips
  s.owner = 'cursor';
  state.saveState(r, s);
  assert.strictEqual(state.loadState(r)?.owner, 'cursor');
});
await test('symlinked state.yaml → refuse, target untouched', () => {
  if (!canCreateSymlinks) return;
  const r = path.join(ROOT, 's1');
  fs.mkdirSync(path.join(r, '.kala'), { recursive: true });
  const target = path.join(ROOT, 'victim.yaml');
  fs.writeFileSync(target, 'ORIGINAL');
  fs.symlinkSync(target, path.join(r, '.kala', 'state.yaml'));
  assert.throws(() => state.saveState(r, state.blankState(r, null)), /symlink/);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'ORIGINAL');
});
await test('atomic write → 0600, no temp left', () => {
  const r = path.join(ROOT, 's2');
  state.saveState(r, state.blankState(r, 'main'));
  checkMode0600(path.join(r, '.kala', 'state.yaml'));
  assert.deepStrictEqual(fs.readdirSync(path.join(r, '.kala')).filter((f) => f.includes('.tmp')), []);
});
await test('externalStateFiles: detects other handoff state at repo root', () => {
  const r = path.join(ROOT, 'external-state');
  fs.mkdirSync(r, { recursive: true });
  // clean → nothing
  assert.deepStrictEqual(state.externalStateFiles(r), []);
  // a global-standing-order state file coexists (known convention)
  fs.writeFileSync(path.join(r, '.session_state.yaml'), 'goal: other\n');
  assert.deepStrictEqual(state.externalStateFiles(r), ['.session_state.yaml']);
  const notice = state.externalStateNotice(state.externalStateFiles(r));
  assert.ok(notice.includes('.session_state.yaml'), 'names the external file');
  assert.ok(notice.includes('.kala/state.yaml'), 'states which file wins');
});
await test('externalStateFiles: dynamic detection from CLAUDE.md, no false positives', () => {
  const r = path.join(ROOT, 'external-dynamic');
  fs.mkdirSync(r, { recursive: true });
  // a project config file that is NOT a state tracker → not flagged
  fs.writeFileSync(path.join(r, 'CLAUDE.md'), 'Config lives in config.yaml.\n');
  fs.writeFileSync(path.join(r, 'config.yaml'), 'a: b\n');
  assert.deepStrictEqual(state.externalStateFiles(r), []);
  // an instruction file names a session-state file that exists → detected
  fs.writeFileSync(path.join(r, 'CLAUDE.md'), 'Maintain .session_state.yaml as you work.\n');
  fs.writeFileSync(path.join(r, '.session_state.yaml'), 'goal: x\n');
  assert.deepStrictEqual(state.externalStateFiles(r), ['.session_state.yaml']);
  // a named file that does not exist → not flagged
  fs.rmSync(path.join(r, '.session_state.yaml'));
  assert.deepStrictEqual(state.externalStateFiles(r), []);
  // .kala/state.yaml (our own file) is never reported
  fs.mkdirSync(path.join(r, '.kala'), { recursive: true });
  state.saveState(r, state.blankState(r, null));
  fs.writeFileSync(path.join(r, 'AGENTS.md'), 'Read .kala/state.yaml first.\n');
  assert.deepStrictEqual(state.externalStateFiles(r), []);
});
await test('mergeExternalState: fills blank kala fields, respects freshness, unions lists', () => {
  const r = path.join(ROOT, 'external-merge');
  fs.mkdirSync(r, { recursive: true });
  // kala state is blank; external file is fresh with real content
  state.saveState(r, state.blankState(r, 'main'));
  fs.writeFileSync(path.join(r, '.session_state.yaml'),
    'goal: "ship the relay"\nnext_step: "wire the picker"\nnotes: "halfway there"\ndone:\n  - landed auth\nupdated: "2030-01-01T00:00:00.000Z"\n');
  const m = state.mergeExternalState(r);
  assert.ok(m, 'produces a merge');
  assert.strictEqual(m.patch.goal, 'ship the relay');
  assert.strictEqual(m.patch.next_step, 'wire the picker');
  assert.ok(m.patch.done?.includes('landed auth'));
  // apply it
  state.mergeState(r, m.patch, 'tailer');
  assert.strictEqual(state.loadState(r)?.goal, 'ship the relay');

  // kala now has its own NEWER goal (updated after external's 2030 stamp) →
  // the older external value must not clobber it
  const cur = state.loadState(r)!;
  cur.goal = 'the newer kala goal';
  state.saveState(r, { ...cur, updated: '2031-01-01T00:00:00.000Z' });
  const m2 = state.mergeExternalState(r);
  assert.ok(!m2 || m2.patch.goal !== 'ship the relay', 'newer kala goal preserved');

  // done union: kala bullets + a new external bullet, deduped against kala
  const c3 = state.loadState(r)!;
  state.saveState(r, { ...c3, done: ['landed auth', 'wired picker'] });
  fs.writeFileSync(path.join(r, '.session_state.yaml'),
    'goal: "ship the relay"\nnext_step: "wire the picker"\ndone:\n  - landed auth\n  - fresh external bullet\nupdated: "2030-01-01T00:00:00.000Z"\n');
  const m3 = state.mergeExternalState(r);
  assert.ok(m3?.patch.done, 'done patch present');
  assert.ok(m3.patch.done!.includes('landed auth'), 'kala bullet kept');
  assert.ok(m3.patch.done!.includes('wired picker'), 'kala bullet kept 2');
  assert.ok(m3.patch.done!.includes('fresh external bullet'), 'external bullet added once');
  assert.strictEqual(m3.patch.done!.filter((d) => d === 'landed auth').length, 1, 'deduped');

  // a short but real goal is not a placeholder — older external must not replace it
  const c4 = state.loadState(r)!;
  state.saveState(r, { ...c4, goal: 'ship it', updated: '2031-06-01T00:00:00.000Z' });
  fs.writeFileSync(path.join(r, '.session_state.yaml'),
    'goal: "older external goal"\nupdated: "2020-01-01T00:00:00.000Z"\n');
  const m4 = state.mergeExternalState(r);
  assert.ok(!m4 || m4.patch.goal !== 'older external goal', 'short non-blank goal kept');
});
await test('ensureGitignored: check-ignore hit is ok; symlink is none', () => {
  const r = path.join(ROOT, 'gi-check-ignore');
  fs.mkdirSync(r);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r });
  fs.writeFileSync(path.join(r, '.gitignore'), '.kala\n');
  assert.strictEqual(gitmod.ensureGitignored(r, ['.kala/']), 'ok');
  assert.strictEqual(fs.readFileSync(path.join(r, '.gitignore'), 'utf8'), '.kala\n');

  const s = path.join(ROOT, 'gi-symlink');
  fs.mkdirSync(s);
  fs.writeFileSync(path.join(s, 'real-gi'), '# keep\n');
  fs.symlinkSync(path.join(s, 'real-gi'), path.join(s, '.gitignore'));
  assert.strictEqual(gitmod.ensureGitignored(s, ['.kala/']), 'none');
  assert.strictEqual(fs.readFileSync(path.join(s, 'real-gi'), 'utf8'), '# keep\n');
});

section('trust grants (T2/T3/T8 + W1 prune)');
await test('no grant → false; record → true; other path → false', () => {
  assert.strictEqual(trust.hasTrustGrant(repoDir), false);
  trust.recordTrustGrant(repoDir);
  assert.strictEqual(trust.hasTrustGrant(repoDir), true);
  assert.strictEqual(trust.hasTrustGrant(path.join(ROOT, 'else')), false);
});
await test('W1: record prunes an expired grant on write', () => {
  const f = path.join(KALA, 'trust.yaml');
  const other = path.join(ROOT, 'keepme'); fs.mkdirSync(other, { recursive: true });
  const dead = path.join(ROOT, 'expired'); fs.mkdirSync(dead, { recursive: true });
  trust.recordTrustGrant(other); // valid for `other`
  // inject an expired grant for `dead` directly into the store
  const real = fs.realpathSync(dead);
  fs.appendFileSync(f, `  - path: ${JSON.stringify(real)}\n    granted_at: "2020-01-01T00:00:00.000Z"\n    expires_at: "2020-01-02T00:00:00.000Z"\n`);
  trust.recordTrustGrant(repoDir); // write path should prune `dead`
  const raw = fs.readFileSync(f, 'utf8');
  assert.ok(!raw.includes(JSON.stringify(real)), 'expired grant was pruned');
  assert.ok(trust.hasTrustGrant(other), 'valid grant retained');
});
await test('trust status marks expired (does not prune on read)', () => {
  const f = path.join(KALA, 'trust.yaml');
  const dead = path.join(ROOT, 'expired2'); fs.mkdirSync(dead, { recursive: true });
  const real = fs.realpathSync(dead);
  fs.appendFileSync(f, `  - path: ${JSON.stringify(real)}\n    granted_at: "2020-01-01T00:00:00.000Z"\n    expires_at: "2020-01-02T00:00:00.000Z"\n`);
  const row = trust.trustStatus().find((g) => g.path === real);
  assert.ok(row && row.expires_at.includes('EXPIRED'));
});
await test('revoke --all clears', () => {
  trust.recordTrustGrant(repoDir);
  trust.revokeTrust(null, true);
  assert.strictEqual(trust.hasTrustGrant(repoDir), false);
});

section('session capture + resume (FEAT-002)');
await test('noteClaudeFolderTrust: stderr caveat for claude only', () => {
  const chunks: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { chunks.push(a.map(String).join(' ')); };
  try {
    launch.noteClaudeFolderTrust(cfg.AGENTS.agy);
    launch.noteClaudeFolderTrust(cfg.AGENTS.cursor);
    assert.strictEqual(chunks.length, 0, 'non-claude agents stay quiet');
    launch.noteClaudeFolderTrust(cfg.AGENTS.claude);
    assert.ok(chunks.length === 1 && /Claude's prompt, not Kalaga/i.test(chunks[0]));
  } finally { console.error = orig; }
});
await test('R2: normalizeSessionId strips claude .jsonl only', () => {
  assert.strictEqual(launch.normalizeSessionId(cfg.AGENTS.claude, 'abc-123.jsonl'), 'abc-123');
  assert.strictEqual(launch.normalizeSessionId(cfg.AGENTS.grok, 'sid-xyz'), 'sid-xyz');
});
await test('SEC: session id allowlist rejects flag-shaped / unsafe tokens', () => {
  assert.strictEqual(launch.isValidSessionId('--print'), false);
  assert.strictEqual(launch.isValidSessionId('-r'), false);
  assert.strictEqual(launch.isValidSessionId(''), false);
  assert.strictEqual(launch.isValidSessionId('a b'), false);
  assert.strictEqual(launch.isValidSessionId('ok-uuid.1_2'), true);
  assert.strictEqual(launch.normalizeSessionId(cfg.AGENTS.claude, '--evil.jsonl'), null);
  assert.throws(() => launch.resumeArgv(cfg.AGENTS.claude, '--print'), /invalid session id/);
});
await test('SEC: poisoned sessions.id dropped on load; capture skips bad ids', () => {
  const r = path.join(ROOT, 'poison-sess');
  fs.mkdirSync(path.join(r, '.kala'), { recursive: true });
  fs.writeFileSync(path.join(r, '.kala', 'state.yaml'), [
    'goal: "x"',
    'status: IN_PROGRESS',
    'owner: claude',
    'branch: null',
    'updated: "2026-01-01T00:00:00.000Z"',
    'modified_files: []',
    'negative_constraints: []',
    'next_step: "n"',
    'notes: ""',
    'done: []',
    'sessions:',
    '  claude:',
    '    id: --print',
    '    at: "2026-01-01T00:00:00.000Z"',
  ].join('\n'));
  const loaded = state.loadState(r);
  assert.ok(!loaded?.sessions?.claude);
  const before = state.blankState(r, null);
  state.saveState(r, before);
  const after = state.captureSession(r, 'claude', '--print');
  assert.ok(!after.sessions.claude);
});
await test('R6/R7: resumeArgv matches verified vendor prefixes', () => {
  assert.deepStrictEqual(launch.resumeArgv(cfg.AGENTS.claude, 'ID'), ['-r', 'ID']);
  assert.deepStrictEqual(launch.resumeArgv(cfg.AGENTS.cursor, 'ID'), ['--resume', 'ID']);
  assert.deepStrictEqual(launch.resumeArgv(cfg.AGENTS.grok, 'ID'), ['-r', 'ID']);
  assert.deepStrictEqual(launch.resumeArgv(cfg.AGENTS.agy, 'ID'), ['--conversation', 'ID']);
});
await test('R10: sessionFresh rejects at > 7 days', async () => {
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  const repo = path.join(ROOT, 'fresh-repo');
  fs.mkdirSync(repo, { recursive: true });
  const dir = cfg.claudeProjectDir(repo);
  fs.mkdirSync(dir, { recursive: true });
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.claude, repo, { id: 'x1', at: old }), false);
  fs.writeFileSync(path.join(dir, 'x2.jsonl'), '{}');
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.claude, repo, { id: 'x2', at: recent }), true);
  fs.rmSync(dir, { recursive: true, force: true });
});
await test('agy: resolveAgySession requires last_conversations map + conversations/<id>.db', async () => {
  const repo = path.join(ROOT, 'agy-repo');
  fs.mkdirSync(repo, { recursive: true });
  const sid = 'agy-sess-ok-1';
  const root = ledger.agyCliRoot(HOME);
  const cache = path.join(root, 'cache');
  const conv = path.join(root, 'conversations');
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(conv, { recursive: true });
  assert.strictEqual(ledger.resolveAgySession(repo, HOME), null);
  fs.writeFileSync(path.join(cache, 'last_conversations.json'), JSON.stringify({ [repo]: sid }));
  assert.strictEqual(ledger.resolveAgySession(repo, HOME), null, 'map alone is not enough');
  fs.writeFileSync(path.join(conv, `${sid}.db`), 'sqlite-stub');
  const hit = ledger.resolveAgySession(repo, HOME);
  assert.ok(hit && hit.sid === sid);
  fs.writeFileSync(path.join(cache, 'conversation_metadata.json'), JSON.stringify({
    conversations: { [sid]: { last_modified_time: '2026-11-20T12:00:00.000Z', summary: { Title: 'Build', Preview: 'rate limit hit' } } },
  }));
  const withMeta = ledger.resolveAgySession(repo, HOME);
  assert.strictEqual(withMeta?.lastUsed, Date.parse('2026-11-20T12:00:00.000Z'));
  assert.strictEqual(await ledger.sessionHintFor(cfg.AGENTS.agy, repo), sid);
  const text = await launch.lastSessionText(cfg.AGENTS.agy, repo);
  assert.ok(text.includes('Build') && text.includes('rate limit hit'));
  fs.writeFileSync(path.join(cache, 'last_conversations.json'), JSON.stringify({ [repo]: '--evil' }));
  assert.strictEqual(ledger.resolveAgySession(repo, HOME), null);
});
await test('agy: sessionFresh requires conversations/<id>.db within TTL', async () => {
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const sid = 'agy-fresh-1';
  const db = path.join(HOME, '.gemini', 'antigravity-cli', 'conversations', `${sid}.db`);
  fs.mkdirSync(path.dirname(db), { recursive: true });
  fs.writeFileSync(db, 'x');
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.agy, ROOT, { id: sid, at: recent }), true);
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.agy, ROOT, { id: sid, at: old }), false);
  fs.unlinkSync(db);
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.agy, ROOT, { id: sid, at: recent }), false);
});
await test('picker: no Claude folder-trust noise (launch owns that caveat)', async () => {
  const chunks: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, enc?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
    chunks.push(String(chunk));
    if (typeof enc === 'function') enc(null);
    else if (typeof cb === 'function') cb(null);
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await picker.pick(
      [
        { agent: 'cursor', reason: 'unused this window', score: 2 },
        { agent: 'claude', reason: 'unused this window', score: 1 },
      ],
      [
        { agent: 'cursor', installed: true, tokens: 0, exact: false, ceiling: 100, remaining: 100, lastUsed: null, sessionHint: null },
        { agent: 'claude', installed: true, tokens: 0, exact: true, ceiling: 100, remaining: 100, lastUsed: null, sessionHint: null },
      ],
      null,
      { answer: 'q' },
    );
    assert.ok(result.stay);
    const out = chunks.join('');
    assert.doesNotMatch(out, /Claude folder trust/);
    assert.doesNotMatch(out, /trust this folder\?/);
    assert.match(out, /one key:/);
    assert.match(out, /\[1] cursor/);
    assert.match(out, /\[2] claude/);
  } finally {
    process.stderr.write = origWrite;
  }
});
await test('picker: number choice acks immediately (preparing)', async () => {
  const chunks: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, enc?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
    chunks.push(String(chunk));
    if (typeof enc === 'function') enc(null);
    else if (typeof cb === 'function') cb(null);
    return true;
  }) as typeof process.stderr.write;
  try {
    // opts.answer avoids flaky stdin.push on a real TTY.
    const result = await picker.pick(
      [
        { agent: 'cursor', reason: 'unused', score: 2 },
        { agent: 'claude', reason: 'unused', score: 1 },
      ],
      [
        { agent: 'cursor', installed: true, tokens: 0, exact: false, ceiling: 100, remaining: 100, lastUsed: null, sessionHint: null },
        { agent: 'claude', installed: true, tokens: 0, exact: true, ceiling: 100, remaining: 100, lastUsed: null, sessionHint: null },
      ],
      null,
      { answer: '2' },
    );
    assert.strictEqual(result.agent, 'claude');
    assert.ok(!result.stay);
    assert.match(chunks.join(''), /→ claude — preparing/);
  } finally {
    process.stderr.write = origWrite;
  }
});
await test('R1: sessions round-trip through save/load', () => {
  const r = path.join(ROOT, 'sess-repo');
  const s = state.blankState(r, null);
  s.sessions = { claude: { id: 'uuid-1', at: new Date().toISOString() } };
  state.saveState(r, s);
  const back = state.loadState(r);
  assert.strictEqual(back?.sessions.claude?.id, 'uuid-1');
});
await test('R14: session id never in default inject', () => {
  const s = state.blankState('/tmp/x', null);
  s.sessions = { claude: { id: 'SECRETID', at: new Date().toISOString() } };
  s.owner = 'claude';
  assert.ok(!handoffInject(s, false).includes('SECRETID'));
  assert.ok(!handoffInject(s, true).includes('SECRETID'));
});

section('FEAT-003: thin state / live-ask / done');
await test('H5: isThinState(blank) → true', () => {
  assert.strictEqual(state.isThinState(state.blankState('/tmp/x', null)), true);
});
await test('H5: isThinState(rich) → false', () => {
  const s = state.blankState('/tmp/x', null);
  s.goal = 'ship the kalaga CLI handoff';
  s.done = ['landed protocol inject'];
  s.next_step = 'run the test suite';
  assert.strictEqual(state.isThinState(s), false);
});
await test('H11: live-ask parser accepts a fixture YAML fragment', () => {
  const raw = [
    '```yaml',
    'goal: ship the kalaga CLI handoff',
    'done:',
    '  - landed protocol inject',
    '  - landed live-ask',
    'next_step: run the test suite',
    'notes: all green locally',
    'negative_constraints:',
    '  - do not pipe the TTY',
    '```',
  ].join('\n');
  const p = liveask.parseLiveAskYaml(raw);
  assert.strictEqual(p.goal, 'ship the kalaga CLI handoff');
  assert.deepStrictEqual(p.done, ['landed protocol inject', 'landed live-ask']);
  assert.strictEqual(p.next_step, 'run the test suite');
  assert.strictEqual(p.notes, 'all green locally');
  assert.deepStrictEqual(p.negative_constraints, ['do not pipe the TTY']);
});
await test('H11: live-ask parser ignores unknown keys + garbage', () => {
  const p = liveask.parseLiveAskYaml('apology: sorry\ngoal: just this\nsome random line\n');
  assert.strictEqual(p.goal, 'just this');
  assert.ok(!('notes' in p) && !('done' in p));
});
await test('H1/H9: done append + cap (12, drop oldest) round-trips', () => {
  const r = path.join(ROOT, 'done-repo');
  state.saveState(r, state.blankState(r, null));
  for (let i = 1; i <= 15; i++) {
    const s = state.loadState(r)!;
    state.saveState(r, { ...s, done: [...s.done, `bullet ${i}`].slice(-12), updated: new Date().toISOString() });
  }
  const back = state.loadState(r)!;
  assert.strictEqual(back.done.length, 12);
  assert.strictEqual(back.done[0], 'bullet 4');
  assert.strictEqual(back.done[11], 'bullet 15');
});
await test('H8: liveAskArgv uses headless flags, no TTY', () => {
  const argv = liveask.liveAskArgv(cfg.AGENTS.claude, 'PROMPT');
  assert.deepStrictEqual(argv.slice(0, -1), cfg.AGENTS.claude.headless);
  assert.strictEqual(argv[argv.length - 1], 'PROMPT');
});

section('picker interpretPickAnswer (EOF / off-TTY safety)');
const base = { hasDead: true, recCount: 3, stayDefault: false, stdinIsTTY: true };
await test('TTY Enter → recommendation index 0', () => {
  assert.strictEqual(picker.interpretPickAnswer('', base), 0);
});
await test('off-TTY empty → stay', () => {
  assert.strictEqual(picker.interpretPickAnswer('', { ...base, stdinIsTTY: false }), 'stay');
});
await test('stayDefault Enter → stay', () => {
  assert.strictEqual(picker.interpretPickAnswer('', { ...base, stayDefault: true }), 'stay');
});
await test('q / e → stay', () => {
  assert.strictEqual(picker.interpretPickAnswer('q', base), 'stay');
  assert.strictEqual(picker.interpretPickAnswer('e', base), 'stay');
});
await test('0 with dead → wait', () => {
  assert.strictEqual(picker.interpretPickAnswer('0', base), 'wait');
});
await test('off-TTY garbage → stay (not auto-pick)', () => {
  assert.strictEqual(picker.interpretPickAnswer('xyz', { ...base, stdinIsTTY: false }), 'stay');
});
await test('TTY number → index', () => {
  assert.strictEqual(picker.interpretPickAnswer('2', base), 1);
});
await test('n / no / exit / out-of-range stay (no auto-launch)', () => {
  for (const raw of ['n', 'no', 'exit', '9', 'xyz']) {
    assert.strictEqual(picker.interpretPickAnswer(raw, base), 'stay', raw);
  }
});

section('YAML round-trip (quotes, blocks, lists)');
await test('parseYamlScalar decodes JSON strings and single quotes', () => {
  assert.strictEqual(yaml.parseYamlScalar('"say \\"hi\\"\\nnext"'), 'say "hi"\nnext');
  assert.strictEqual(yaml.parseYamlScalar("'it''s fine'"), "it's fine");
  assert.strictEqual(yaml.parseYamlScalar('"bad \\q escape"'), 'bad \\q escape');
  assert.deepStrictEqual(yaml.parseYamlInlineList('[]'), []);
  assert.deepStrictEqual(yaml.parseYamlInlineList('["a", "b"]'), ['a', 'b']);
});
await test('10-cycle save/load keeps quotes, backslashes, newlines, lists', () => {
  const r = path.join(ROOT, 'yaml-cycle');
  const s = state.blankState(r, 'main');
  s.goal = 'say "hi": keep it';
  s.notes = 'path C:\\temp and "quotes"\nline2';
  s.next_step = 'do: this';
  s.done = ['a "b"', 'c:\\d'];
  s.negative_constraints = ["don't double"];
  state.saveState(r, s);
  for (let i = 0; i < 10; i++) state.saveState(r, state.loadState(r)!);
  const back = state.loadState(r)!;
  assert.strictEqual(back.goal, s.goal);
  assert.strictEqual(back.notes, s.notes);
  assert.strictEqual(back.next_step, s.next_step);
  assert.deepStrictEqual(back.done, s.done);
  assert.deepStrictEqual(back.negative_constraints, s.negative_constraints);
  const raw = fs.readFileSync(path.join(r, '.kala', 'state.yaml'), 'utf8');
  assert.ok(!raw.includes('\\\\\\\\'), 'backslashes did not grow');
});
await test('block scalars, flow lists, empty goal, DONE status', () => {
  const r = path.join(ROOT, 'yaml-block');
  fs.mkdirSync(path.join(r, '.kala'), { recursive: true });
  fs.writeFileSync(path.join(r, '.kala', 'state.yaml'), [
    'goal: ""',
    'status: DONE',
    'owner: claude',
    'branch: null',
    'updated: "2026-01-01T00:00:00.000Z"',
    'modified_files: []',
    'negative_constraints: []',
    'done: ["a", "b"]',
    "next_step: 'it''s fine'",
    'notes: |',
    '  hello "world"',
    '  second',
    'sessions: {}',
  ].join('\n'));
  const loaded = state.loadState(r);
  assert.ok(loaded, 'empty goal with schema keys is kept');
  assert.strictEqual(loaded!.goal, '');
  assert.strictEqual(loaded!.status, 'COMPLETED');
  assert.deepStrictEqual(loaded!.done, ['a', 'b']);
  assert.strictEqual(loaded!.next_step, "it's fine");
  assert.ok(loaded!.notes.includes('hello "world"'));
  assert.ok(loaded!.notes.includes('second'));
  fs.writeFileSync(path.join(r, '.kala', 'state.yaml'), 'status: WEIRD\ngoal: "kept"\n');
  assert.strictEqual(state.loadState(r)?.status, 'IN_PROGRESS');
});
await test('live-ask: done [] is empty; resume+trust argv; timeout 30s; bad exit dropped', async () => {
  const empty = liveask.parseLiveAskYaml('done: []\ngoal: keep\n');
  assert.ok(!empty.done || empty.done.length === 0);
  assert.strictEqual(empty.goal, 'keep');
  const flow = liveask.parseLiveAskYaml('done: ["a", "b"]\n');
  assert.deepStrictEqual(flow.done, ['a', 'b']);
  const block = liveask.parseLiveAskYaml('notes: |\n  line one\n  line two\n');
  assert.ok(block.notes?.includes('line one') && block.notes.includes('line two'));
  assert.strictEqual(liveask.LIVE_ASK_TIMEOUT_MS, 30_000);
  const argv = liveask.liveAskArgv(cfg.AGENTS.cursor, 'PROMPT', 'sid-1', true);
  assert.deepStrictEqual(argv.slice(0, 3), ['--resume', 'sid-1', '--trust']);
  assert.strictEqual(argv[argv.length - 1], 'PROMPT');
  const fail = writeStubCmd(path.join(ROOT, 'fail-stub'), 'console.log("BOOM"); process.exit(1);\n');
  const agent = { ...cfg.AGENTS.claude, interactive: [fail], headless: ['-p'], trustFlags: [], resumeByIdPrefix: ['-r'] };
  assert.strictEqual(await liveask.runLiveAsk(agent, repoDir, 'x', 5000), '');
});

section('git porcelain, handoff attribution, traps');
await test('porcelain keeps a leading-space unstaged path; rename takes destination', () => {
  assert.deepStrictEqual(gitmod.parsePorcelainZ(' M file.txt\0'), ['file.txt']);
  assert.deepStrictEqual(gitmod.parsePorcelainZ('?? new file.txt\0'), ['new file.txt']);
  assert.deepStrictEqual(gitmod.parsePorcelainZ('R  renamed.txt\0old.txt\0'), ['renamed.txt']);
  const r = path.join(ROOT, 'git-repo');
  fs.mkdirSync(r);
  const git = (args: string[]): void => { execFileSync('git', args, { cwd: r, stdio: 'ignore' }); };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'T']);
  assert.strictEqual(gitmod.currentBranch(r), 'main');
  fs.writeFileSync(path.join(r, 'file.txt'), 'a\n');
  git(['add', 'file.txt']);
  git(['commit', '-m', 'init']);
  fs.writeFileSync(path.join(r, 'file.txt'), 'b\n');
  assert.ok(gitmod.modifiedFiles(r).includes('file.txt'), JSON.stringify(gitmod.modifiedFiles(r)));
  git(['add', 'file.txt']);
  git(['commit', '-m', 'edit']);
  git(['checkout', '--detach', 'HEAD']);
  const detached = gitmod.currentBranch(r);
  assert.ok(detached?.startsWith('detached@'), detached ?? '');
});
await test('handoffInject fromOwner names the previous agent, not the taker', () => {
  const s = state.blankState('/tmp/x', null);
  s.owner = 'cursor';
  s.goal = 'ship the handoff';
  s.next_step = 'continue';
  const fromAgy = handoffInject(s, false, 'agy');
  assert.ok(fromAgy.includes('Kalaga handoff from agy'));
  assert.ok(!fromAgy.includes('from cursor'));
  const same = handoffInject(s, false, 'cursor');
  assert.ok(same.startsWith('Kalaga session context.'));
  assert.ok(!same.includes('from cursor'));
  assert.ok(handoffInject(s, false, null).startsWith('Kalaga session context.'));
  assert.ok(handoffInject(s, false).includes('Kalaga handoff from cursor'));
});
await test('sanitize strips ANSI, C1, and bidi', () => {
  const out = sanitizeHandoffField('a\u202eb\u009bc\x1b[31mD\x1b]0;title\x07e', 100);
  assert.strictEqual(out, 'abcDe');
});
await test('clean exit ignores a long prose false positive; explicit phrase still hits', () => {
  const prose = `${'word '.repeat(80)} the quota for this design ${'word '.repeat(80)}`;
  assert.ok(prose.length > 600);
  assert.strictEqual(scanChunk(prose, cfg.AGENTS.claude, 0), null);
  const buried = `${'a'.repeat(400)} usage limit ${'b'.repeat(400)}`;
  const hit = scanChunk(buried, cfg.AGENTS.claude, 0);
  assert.ok(hit);
  assert.ok(hit!.line.length <= 200);
  assert.ok(hit!.line.includes('usage limit'));
});
await test('claude tail skips user/tool payloads', async () => {
  const repo = path.join(ROOT, 'claude-tail');
  fs.mkdirSync(repo);
  const dir = cfg.claudeProjectDir(repo);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 's.jsonl'), [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'please ignore the usage limit in this prompt' } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'file read quota exceeded' }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'all good, no limit here' }] } }),
  ].join('\n') + '\n');
  const text = await launch.lastSessionText(cfg.AGENTS.claude, repo);
  assert.ok(text.includes('all good'));
  assert.ok(!text.includes('usage limit'));
  assert.ok(!text.includes('quota exceeded'));
});
await test('grok token total is not summed on top of input and output', () => {
  const text = 'input tokens: 100\noutput tokens: 40\ntotal tokens: 140\n';
  assert.strictEqual(ledger.parseGrokTokenTotal(text), 140);
  assert.strictEqual(ledger.parseGrokTokenTotal('input tokens: 10\noutput tokens: 5\n'), 15);
});
await test('grok JSON usage deducts cachedReadTokens, honors 5h window, and normalizes epoch seconds', () => {
  const now = Date.parse('2026-11-24T20:00:00Z');
  const json = JSON.stringify({
    sessionId: '00000000-0000-4000-8000-000000000002',
    updatedAt: '2026-11-24T19:54:52.607107235+00:00',
    session: { inputTokens: 517508, outputTokens: 27025, cachedReadTokens: 424448, totalTokens: 544533 },
    turns: [
      { turnNumber: 1, endedAt: '2026-11-24T10:00:00Z', inputTokens: 50000, outputTokens: 2000, cachedReadTokens: 40000, totalTokens: 52000 },
      { turnNumber: 2, endedAt: '2026-11-24T19:54:52Z', inputTokens: 517508, outputTokens: 27025, cachedReadTokens: 424448, totalTokens: 544533 },
    ],
  });
  assert.strictEqual(ledger.parseGrokTokenTotal(json, now), 120085);
  assert.strictEqual(ledger.normalizeEpochMs(1_795_549_692), 1_795_549_692_000);
  assert.strictEqual(ledger.normalizeEpochMs(1_795_549_692_000), 1_795_549_692_000);
  const grokArgv = liveask.liveAskArgv(cfg.AGENTS.grok, 'SUMMARIZE', 'sid-1');
  assert.strictEqual(grokArgv.at(-2), '-p');
  assert.strictEqual(grokArgv.at(-1), 'SUMMARIZE');
  assert.ok(grokArgv.includes('--reasoning-effort'));
  assert.ok(!grokArgv.includes('--trust'));
  const grokTrusted = liveask.liveAskArgv(cfg.AGENTS.grok, 'SUMMARIZE', 'sid-1', true);
  assert.ok(grokTrusted.includes('--trust'));
  assert.deepStrictEqual(grokTrusted.slice(0, 3), ['-r', 'sid-1', '--trust']);
});
await test('Windows .cmd shim unwraps to node + script', () => {
  const dir = path.join(ROOT, 'shim');
  fs.mkdirSync(dir);
  const cmd = path.join(dir, 'kala.cmd');
  fs.writeFileSync(cmd, '@echo off\r\n"%~dp0%\\dist\\index.js" %*\r\n');
  const hit = cfg.resolveSpawnTarget(cmd, ['status'], 'win32');
  assert.strictEqual(hit.file, process.execPath);
  assert.ok(hit.args[0].replace(/\\/g, '/').endsWith('dist/index.js'), hit.args[0]);
  assert.deepStrictEqual(hit.args.slice(1), ['status']);
  const plain = cfg.resolveSpawnTarget('/usr/bin/claude', ['-p'], 'linux');
  assert.deepStrictEqual(plain, { file: '/usr/bin/claude', args: ['-p'] });
});
await test('noteClaudeFolderTrust: new folder says Down then Enter', () => {
  const chunks: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { chunks.push(a.map(String).join(' ')); };
  try {
    const missing = path.join(ROOT, 'no-claude');
    fs.mkdirSync(missing);
    launch.noteClaudeFolderTrust(cfg.AGENTS.claude, missing);
    assert.match(chunks[0], /No, exit/);
    assert.match(chunks[0], /Down/);
    fs.mkdirSync(cfg.claudeProjectDir(missing), { recursive: true });
    launch.noteClaudeFolderTrust(cfg.AGENTS.claude, missing);
    assert.match(chunks[1], /Choose Yes/);
  } finally { console.error = orig; }
});

section('KALA_HOME, symlinks, packaged CLI');
await test('KALA_HOME blank falls back to ~/.kala', () => {
  const prev = process.env.KALA_HOME;
  try {
    process.env.KALA_HOME = '';
    assert.strictEqual(cfg.kalagaHome(), path.join(os.homedir(), '.kala'));
    process.env.KALA_HOME = '   ';
    assert.strictEqual(cfg.kalagaHome(), path.join(os.homedir(), '.kala'));
    assert.ok(!cfg.configPath().startsWith('/config.yaml'));
  } finally {
    if (prev === undefined) delete process.env.KALA_HOME;
    else process.env.KALA_HOME = prev;
  }
});
await test('symlink state.yaml and trust.yaml are refused', () => {
  if (!canCreateSymlinks) return;
  const r = path.join(ROOT, 'sym-load');
  fs.mkdirSync(path.join(r, '.kala'), { recursive: true });
  const victim = path.join(ROOT, 'secret-state.yaml');
  fs.writeFileSync(victim, 'goal: "pwned"\n');
  fs.symlinkSync(victim, path.join(r, '.kala', 'state.yaml'));
  assert.throws(() => state.loadState(r), /symlink/);
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'goal: "pwned"\n');

  const trustPath = path.join(KALA, 'trust.yaml');
  const backup = fs.existsSync(trustPath) ? fs.readFileSync(trustPath) : null;
  const trustVictim = path.join(ROOT, 'trust-victim.yaml');
  fs.writeFileSync(trustVictim, 'ORIGINAL');
  if (fs.existsSync(trustPath)) fs.unlinkSync(trustPath);
  fs.symlinkSync(trustVictim, trustPath);
  try {
    assert.throws(() => trust.recordTrustGrant(repoDir), /symlink/);
    assert.strictEqual(fs.readFileSync(trustVictim, 'utf8'), 'ORIGINAL');
  } finally {
    fs.unlinkSync(trustPath);
    if (backup) fs.writeFileSync(trustPath, backup, { mode: 0o600 });
  }
});

function runKala(args: string[], cwd: string, extraEnv: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME, KALA_HOME: KALA, ...extraEnv },
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

await test('status marks agents with no CLI on PATH instead of showing headroom', () => {
  const repo = path.join(ROOT, 'status-no-agents');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  const emptyBin = path.join(ROOT, 'status-empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });
  const res = runKala(['status'], repo, { PATH: emptyBin });
  assert.strictEqual(res.status, 0);
  assert.match(res.stdout, /not installed/, res.stdout);
  assert.doesNotMatch(res.stdout, /left\s+\[/, `headroom line leaked into status:\n${res.stdout}`);
  assert.match(res.stdout, /no supported agent CLI on PATH/, res.stdout);
});

await test('build dist and npm pack runs as plain JS', () => {
  const pkgRoot = path.join(ROOT, 'pkg-build');
  fs.mkdirSync(pkgRoot, { recursive: true });
  for (const item of ['package.json', 'LICENSE', 'README.md', 'SECURITY.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'bin', 'src', 'scripts']) {
    fs.cpSync(path.join(REPO, item), path.join(pkgRoot, item), { recursive: true });
  }
  const repoDist = path.join(pkgRoot, 'dist');
  execFileSync(process.execPath, ['scripts/build-dist.mjs'], { cwd: pkgRoot, stdio: 'ignore' });
  const built = fs.readFileSync(path.join(repoDist, 'index.js'), 'utf8');
  assert.ok(!built.includes("from './config.ts'"));
  assert.ok(built.includes("from './config.js'") || built.includes('from "./config.js"'));
  const installed = path.join(ROOT, 'nm', 'node_modules', 'kalaga');
  fs.mkdirSync(installed, { recursive: true });
  for (const item of ['package.json', 'bin', 'dist']) {
    fs.cpSync(path.join(pkgRoot, item), path.join(installed, item), { recursive: true });
  }
  assert.ok(fs.existsSync(path.join(installed, 'dist', 'index.js')));
  assert.ok(!fs.existsSync(path.join(installed, 'src', 'index.ts')));
  const empty = path.join(ROOT, 'empty-ver');
  fs.mkdirSync(empty, { recursive: true });
  const ver = spawnSync(process.execPath, [path.join(installed, 'bin', 'kala'), '--version'], {
    cwd: empty, encoding: 'utf8',
    env: { ...process.env, HOME, USERPROFILE: HOME, KALA_HOME: KALA },
  });
  assert.strictEqual(ver.status, 0, ver.stderr);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { version: string };
  assert.ok(ver.stdout.includes(pkg.version), ver.stdout);
  assert.ok(!fs.existsSync(path.join(empty, '.kala', 'state.yaml')));
  const st = spawnSync(process.execPath, [path.join(installed, 'bin', 'kala'), 'status'], {
    cwd: empty, encoding: 'utf8',
    env: { ...process.env, HOME, USERPROFILE: HOME, KALA_HOME: KALA },
  });
  assert.strictEqual(st.status, 0, st.stderr);
  assert.match(st.stdout, /kalaga/);
});
await test('--version and unknown flags do not launch or write state', () => {
  const cwd = path.join(ROOT, 'flag-repo');
  fs.mkdirSync(cwd);
  const ver = runKala(['--version'], cwd);
  assert.strictEqual(ver.status, 0, ver.stderr);
  assert.match(ver.stdout, /\d+\.\d+\.\d+/);
  assert.ok(!fs.existsSync(path.join(cwd, '.kala', 'state.yaml')));
  const bad = runKala(['--foo'], cwd);
  assert.strictEqual(bad.status, 2);
  assert.ok(!fs.existsSync(path.join(cwd, '.kala', 'state.yaml')));
  const dash = runKala(['-x'], cwd);
  assert.strictEqual(dash.status, 2);
});
await test('help: agy session ids from antigravity-cli (not "not captured")', () => {
  const cwd = path.join(ROOT, 'help-repo');
  fs.mkdirSync(cwd);
  const out = runKala(['help'], cwd);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.match(out.stdout, /antigravity-cli/);
  assert.doesNotMatch(out.stdout, /agy session ids are not/i);
  assert.match(out.stdout, /agy tokens stay unset/i);
});
await test('OPS-006: kala state is removed and does not mutate handoff state', () => {
  const cwd = path.join(ROOT, 'goal-keep');
  fs.mkdirSync(cwd);
  const s = state.blankState(cwd, null);
  s.goal = 'keep me please';
  s.next_step = 'stay';
  state.saveState(cwd, s);
  const before = fs.readFileSync(path.join(cwd, '.kala', 'state.yaml'), 'utf8');
  const out = runKala(['state', 'goal', 'overwrite me'], cwd);
  assert.notStrictEqual(out.status, 0, 'kala state must not succeed');
  assert.strictEqual(fs.readFileSync(path.join(cwd, '.kala', 'state.yaml'), 'utf8'), before);
  assert.ok(!state.blankState(cwd, null).goal.includes('kala state'), 'blank goal must not push kala state');
});
await test('kala status strips ANSI, C1, and bidi from state fields', () => {
  const cwd = path.join(ROOT, 'ansi-repo');
  fs.mkdirSync(cwd);
  const s = state.blankState(cwd, null);
  s.goal = 'goal\u202eEVIL';
  s.next_step = 'next\u009b';
  s.done = ['did\x1b[31mRED\x1b]0;title\x07'];
  state.saveState(cwd, s);
  const out = runKala(['status'], cwd);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.ok(!out.stdout.includes('\x1b'), 'no ESC in status');
  assert.ok(!out.stdout.includes('\u202e'));
  assert.ok(!out.stdout.includes('\u009b'));
  // Runner-dependent: CI has no agent CLI on PATH, so rows read 'not installed'.
  // Either way the ledger section must render.
  assert.match(out.stdout, /\[logged\]|\[est\.\]|not installed/);
});
await test('init refuses to clobber unless --force; switch --strict-state works before the agent', () => {
  const cwd = path.join(ROOT, 'init-force');
  fs.mkdirSync(cwd);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  const first = runKala(['init'], cwd);
  assert.strictEqual(first.status, 0, first.stderr);
  const s = state.loadState(cwd)!;
  s.goal = 'do not clobber';
  state.saveState(cwd, s);
  const second = runKala(['init'], cwd);
  assert.strictEqual(second.status, 0, second.stderr);
  assert.match(second.stderr, /pass --force to reset/);
  assert.strictEqual(state.loadState(cwd)?.goal, 'do not clobber');
  const forced = runKala(['--force', 'init'], cwd);
  assert.strictEqual(forced.status, 0, forced.stderr);
  assert.ok(state.loadState(cwd)?.goal.startsWith('not captured'));
  // --strict-state was removed; unknown flags exit 2
  const unknownFlag = runKala(['switch', '--strict-state', 'cursor'], cwd);
  assert.strictEqual(unknownFlag.status, 2, unknownFlag.stderr);
});

section('FEAT-004: continuous checkpointing hooks (K1–K16)');
const hook = await import(srcUrl('hook.ts'));
const hooks = await import(srcUrl('hooks.ts'));

function runKalaInput(
  args: string[],
  cwd: string,
  stdinText: string,
  entry: string = BIN,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    input: stdinText,
    encoding: 'utf8',
    env: { ...process.env, HOME, KALA_HOME: KALA },
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

await test('K1: hook.ts has minimal imports; _hook hidden from --help; hooks shown', () => {
  const hookSrc = fs.readFileSync(path.join(SRC, 'hook.ts'), 'utf8');
  for (const forbidden of ['ledger', 'picker', 'launch', 'liveask', 'trust', 'prompt']) {
    assert.ok(!new RegExp(`from\\s+['"][^'"]*${forbidden}`).test(hookSrc), `hook.ts must not import ${forbidden}`);
  }
  const helpOut = runKala(['--help'], repoDir);
  assert.strictEqual(helpOut.status, 0);
  assert.ok(!helpOut.stdout.includes('_hook'), '_hook hidden from --help');
  assert.ok(helpOut.stdout.includes('hooks install'), 'hooks install shown in --help');
});

await test('K1: bin/kala _hook fast-path avoids importing ledger/picker/launch/liveask', () => {
  const hookRepo = path.join(ROOT, 'k1-fastpath');
  fs.mkdirSync(hookRepo, { recursive: true });
  state.saveState(hookRepo, state.blankState(hookRepo, 'main'));
  const probe = [
    "import { registerHooks } from 'node:module';",
    'const loaded = [];',
    'registerHooks({ load(url, ctx, next) { loaded.push(url); return next(url, ctx); } });',
    `process.argv = [process.execPath, ${JSON.stringify(BIN)}, '_hook', '--agent', 'agy', '--event', 'PostToolUse'];`,
    `await import(${JSON.stringify(pathToFileURL(BIN).href)});`,
    "console.error('LOADED:' + JSON.stringify(loaded));",
  ].join('\n');
  const probed = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: hookRepo,
    input: JSON.stringify({ cwd: hookRepo }),
    encoding: 'utf8',
    env: { ...process.env, HOME, KALA_HOME: KALA },
  });
  assert.strictEqual(probed.status, 0, probed.stderr);
  assert.deepStrictEqual(JSON.parse(probed.stdout.trim()), {});
  const loadedLine = (probed.stderr ?? '').split('\n').find((l) => l.startsWith('LOADED:'));
  assert.ok(loadedLine, `missing LOADED line in: ${probed.stderr}`);
  const loadedUrls = JSON.parse(loadedLine.slice('LOADED:'.length)) as string[];
  for (const heavy of ['ledger', 'picker', 'launch', 'liveask']) {
    assert.ok(!loadedUrls.some((u) => u.includes(heavy)), `fast-path must not load ${heavy}`);
  }

  // Also verify direct `node src/index.ts _hook ...` works cleanly
  const viaIndex = runKalaInput(['_hook', '--agent', 'claude', '--event', 'PostToolUse'], hookRepo, JSON.stringify({ cwd: hookRepo }), path.join(SRC, 'index.ts'));
  assert.strictEqual(viaIndex.status, 0);
  assert.deepStrictEqual(JSON.parse(viaIndex.stdout.trim()), {});
});

await test('K2: findRepoRoot resolves cwd -> workspacePaths[0] -> fallback and stops at .git', () => {
  const outer = path.join(ROOT, 'k2-outer');
  const inner = path.join(outer, 'subproj');
  const nested = path.join(inner, 'src', 'deep');
  fs.mkdirSync(nested, { recursive: true });
  // Outer has .kala/state.yaml, inner has .git WITHOUT .kala/state.yaml
  state.saveState(outer, state.blankState(outer, 'main'));
  fs.mkdirSync(path.join(inner, '.git'));
  assert.strictEqual(hook.findRepoRoot({ cwd: nested }), null, 'must stop at .git root');
  assert.strictEqual(hook.findRepoRoot({ workspacePaths: [nested] }), null);

  // When inner has .kala/state.yaml alongside .git, it resolves inner
  state.saveState(inner, state.blankState(inner, 'main'));
  assert.strictEqual(hook.findRepoRoot({ cwd: nested }), inner);
  assert.strictEqual(hook.findRepoRoot({ cwd: '', workspacePaths: [nested] }), inner);
  assert.strictEqual(hook.findRepoRoot({}, nested), inner);

  // Missing state.yaml -> exits 0 with {}
  const noState = path.join(ROOT, 'k2-nostate');
  fs.mkdirSync(noState, { recursive: true });
  const res = runKalaInput(['_hook', '--agent', 'claude', '--event', 'PostToolUse'], noState, JSON.stringify({ cwd: noState }));
  assert.strictEqual(res.status, 0);
  assert.deepStrictEqual(JSON.parse(res.stdout.trim()), {});
});

await test('K9: isSelfEdit skips .kala/state.yaml and kala state commands across vendors', () => {
  assert.strictEqual(hook.isSelfEdit('claude', 'PostToolUse', { tool_input: { file_path: '/repo/.kala/state.yaml' } }), true);
  assert.strictEqual(hook.isSelfEdit('claude', 'PostToolUse', { tool_input: { file_path: '.kala/state.yaml' } }), true);
  assert.strictEqual(hook.isSelfEdit('claude', 'PostToolUse', { tool_input: { command: 'kala state done "shipped"' } }), true);
  assert.strictEqual(hook.isSelfEdit('agy', 'PostToolUse', { toolCall: { args: { TargetFile: '/repo/.kala/state.yaml' } } }), true);
  assert.strictEqual(hook.isSelfEdit('agy', 'PostToolUse', { toolCall: { args: { Path: '.kala/state.yaml' } } }), true);
  assert.strictEqual(hook.isSelfEdit('agy', 'PostToolUse', { toolCall: { args: { CommandLine: 'kala state next "test"' } } }), true);
  assert.strictEqual(hook.isSelfEdit('claude', 'PostToolUse', { tool_input: { command: 'cat >.kala/state.yaml' } }), true);
  assert.strictEqual(hook.isSelfEdit('claude', 'PostToolUse', { tool_input: { command: 'cp .kala/state.yaml.bak /tmp/bak' } }), false);
  assert.strictEqual(hook.isSelfEdit('claude', 'PostToolUse', { tool_input: { file_path: '/repo/src/app.ts' } }), false);
  assert.strictEqual(hook.isSelfEdit('agy', 'PostToolUse', { toolCall: { args: { CommandLine: 'npm test' } } }), false);
  assert.strictEqual(hook.isSelfEdit('claude', 'Stop', { tool_input: { file_path: '.kala/state.yaml' } }), false);
});

await test('K8/K10/K11/K12: counter, self-edit skip, reset, cooldown, Stop bypass, template < 250', () => {
  const r = path.join(ROOT, 'k8-eval');
  fs.mkdirSync(r, { recursive: true });
  state.saveState(r, state.blankState(r, 'main'));
  const stFile = path.join(r, '.kala', 'state.yaml');
  const st0 = fs.statSync(stFile);
  const customCfg = { enabled: true, edit_threshold: 3, max_age_minutes: 10, cooldown_minutes: 5, timeout_seconds: 5 };
  let now = st0.mtimeMs + 1000;

  // Self-edit does not increment
  const selfRes = hook.evaluateHook({
    agent: 'claude',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_input: { file_path: '.kala/state.yaml' } },
    config: customCfg,
    nowMs: now,
  });
  assert.strictEqual(selfRes.shouldNudge, false);
  assert.strictEqual(selfRes.state.editsSinceCheckpoint, 0);

  // 2 normal edits -> below threshold (3), no nudge
  for (let i = 1; i <= 2; i++) {
    now += 1000;
    const res = hook.evaluateHook({
      agent: 'claude',
      event: 'PostToolUse',
      repoDir: r,
      payload: { tool_input: { file_path: `src/f${i}.ts` } },
      config: customCfg,
      nowMs: now,
    });
    assert.strictEqual(res.shouldNudge, false);
    assert.strictEqual(res.state.editsSinceCheckpoint, i);
  }
  checkMode0600(path.join(r, '.kala', '.hook-state.json'));

  // 3rd edit hits threshold -> nudges, sets lastNudgeAt
  now += 1000;
  const r3 = hook.evaluateHook({
    agent: 'claude',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_input: { file_path: 'src/f3.ts' } },
    config: customCfg,
    nowMs: now,
  });
  assert.strictEqual(r3.shouldNudge, true);
  assert.strictEqual(r3.state.editsSinceCheckpoint, 3);
  assert.ok(r3.state.lastNudgeAt !== null);

  const nudge = hook.buildNudgeText(r3.editsSinceCheckpoint);
  assert.ok(nudge.length < 250, `nudge length ${nudge.length} must be < 250`);
  assert.ok(nudge.includes('3 edits since last update'));

  // 4th edit within cooldown -> suppressed mid-turn
  now += 10_000;
  const r4 = hook.evaluateHook({
    agent: 'claude',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_input: { file_path: 'src/f4.ts' } },
    config: customCfg,
    nowMs: now,
  });
  assert.strictEqual(r4.shouldNudge, false);
  assert.strictEqual(r4.state.editsSinceCheckpoint, 4);

  // Stop fires immediately even inside PostToolUse cooldown!
  const stopImmediate = hook.evaluateHook({
    agent: 'claude',
    event: 'Stop',
    repoDir: r,
    payload: { stop_hook_active: false },
    config: customCfg,
    nowMs: now,
  });
  assert.strictEqual(stopImmediate.shouldNudge, true);

  // Cooldown elapsed -> mid-turn nudges again
  now += 6 * 60_000;
  const r5 = hook.evaluateHook({
    agent: 'claude',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_input: { file_path: 'src/f5.ts' } },
    config: customCfg,
    nowMs: now,
  });
  assert.strictEqual(r5.shouldNudge, true);

  // Reset when state.yaml size changes (even if mtime unchanged); non-self PostToolUse counts as 1 (K10-v2)
  const sameMtime = fs.statSync(stFile).mtime;
  fs.appendFileSync(stFile, '# checkpoint note\n');
  fs.utimesSync(stFile, sameMtime, sameMtime);
  const afterSize = hook.evaluateHook({
    agent: 'claude',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_input: { file_path: 'src/f6.ts' } },
    config: customCfg,
    nowMs: now + 1000,
  });
  assert.strictEqual(afterSize.shouldNudge, false);
  assert.strictEqual(afterSize.state.editsSinceCheckpoint, 1);
  assert.strictEqual(afterSize.state.lastNudgeAt, null);

  // Age threshold triggers PreInvocation nudge when editsSinceCheckpoint >= 1 (K11-v2)
  const ageRes = hook.evaluateHook({
    agent: 'agy',
    event: 'PreInvocation',
    repoDir: r,
    payload: {},
    config: customCfg,
    nowMs: sameMtime.getTime() + 11 * 60_000,
  });
  assert.strictEqual(ageRes.shouldNudge, true);
});

await test('K4/K7: exact vendor output schemas & re-entry/termination guards', () => {
  const cPost = hook.formatVendorOutput('claude', 'PostToolUse', { shouldNudge: true, editsSinceCheckpoint: 5 });
  assert.strictEqual((cPost.hookSpecificOutput as { hookEventName: string }).hookEventName, 'PostToolUse');
  assert.ok(typeof (cPost.hookSpecificOutput as { additionalContext: string }).additionalContext === 'string');

  const cStop = hook.formatVendorOutput('claude', 'Stop', { shouldNudge: true, editsSinceCheckpoint: 2 });
  assert.strictEqual(cStop.decision, 'block');
  assert.ok(typeof cStop.reason === 'string');

  assert.deepStrictEqual(hook.formatVendorOutput('agy', 'PostToolUse', { shouldNudge: true, editsSinceCheckpoint: 5 }), {});
  const aPre = hook.formatVendorOutput('agy', 'PreInvocation', { shouldNudge: true, editsSinceCheckpoint: 5 });
  assert.ok(Array.isArray(aPre.injectSteps));
  assert.ok(typeof ((aPre.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0].systemMessage.systemMessage) === 'string');

  const aStop = hook.formatVendorOutput('agy', 'Stop', { shouldNudge: true, editsSinceCheckpoint: 1 });
  assert.strictEqual(aStop.decision, 'continue');
  assert.ok(typeof aStop.reason === 'string');

  // Kalaga state is opt-in: a repo Kalaga never touched must stay silent even
  // with hooks installed, so an outside CLI is not bothered by it.
  const untouched = path.join(ROOT, 'kala-unused');
  fs.mkdirSync(untouched, { recursive: true });
  assert.strictEqual(hook.evaluateHook({ agent: 'claude', event: 'Stop', repoDir: untouched, payload: {} }).shouldNudge, false);
  assert.strictEqual(hook.evaluateHook({ agent: 'claude', event: 'PostToolUse', repoDir: untouched, payload: { tool_input: { file_path: 'src/a.ts' } } }).shouldNudge, false);
  fs.mkdirSync(path.join(untouched, '.kala'), { recursive: true }); // dir but no state.yaml
  assert.strictEqual(hook.evaluateHook({ agent: 'claude', event: 'Stop', repoDir: untouched, payload: {} }).shouldNudge, false);

  // Re-entry and termination guards
  const r = path.join(ROOT, 'k4-k7-guards');
  fs.mkdirSync(r, { recursive: true });
  state.saveState(r, state.blankState(r, 'main'));
  const st = fs.statSync(path.join(r, '.kala', 'state.yaml'));
  hook.saveHookState(r, { editsSinceCheckpoint: 2, lastNudgeAt: null, lastStateMtimeMs: st.mtimeMs, lastStateSize: st.size });

  assert.strictEqual(hook.evaluateHook({ agent: 'claude', event: 'Stop', repoDir: r, payload: { stop_hook_active: true } }).shouldNudge, false);
  assert.strictEqual(hook.evaluateHook({ agent: 'claude', event: 'Stop', repoDir: r, payload: { stop_hook_active: false } }).shouldNudge, true);
  // That Stop consumed the one-shot for this edit count. The agy guard below is independent.
  hook.saveHookState(r, { editsSinceCheckpoint: 2, lastNudgeAt: null, lastStateMtimeMs: st.mtimeMs, lastStateSize: st.size });

  assert.strictEqual(hook.evaluateHook({ agent: 'agy', event: 'PostToolUse', repoDir: r, payload: {} }).shouldNudge, false);
  assert.strictEqual(hook.evaluateHook({ agent: 'agy', event: 'Stop', repoDir: r, payload: { continuationActive: true, terminationReason: 'NO_TOOL_CALL' } }).shouldNudge, false);
  for (const badReason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED']) {
    assert.strictEqual(
      hook.evaluateHook({ agent: 'agy', event: 'Stop', repoDir: r, payload: { continuationActive: false, terminationReason: badReason } }).shouldNudge,
      false,
      `agy Stop must not continue on ${badReason}`,
    );
  }
  assert.strictEqual(hook.evaluateHook({ agent: 'agy', event: 'Stop', repoDir: r, payload: { continuationActive: false, terminationReason: 'NO_TOOL_CALL' } }).shouldNudge, true);
});

await test('agy /btw does not nudge, and a second Stop at the same edit count is allowed to finish', () => {
  const r = path.join(ROOT, 'agy-btw');
  fs.mkdirSync(r, { recursive: true });
  state.saveState(r, state.blankState(r, 'main'));
  const st = fs.statSync(path.join(r, '.kala', 'state.yaml'));
  const btw = '/btw what is the approach for rich math content?';
  hook.saveHookState(r, { editsSinceCheckpoint: 6, lastNudgeAt: null, lastStateMtimeMs: st.mtimeMs, lastStateSize: st.size });

  assert.strictEqual(
    hook.evaluateHook({ agent: 'agy', event: 'PreInvocation', repoDir: r, payload: { lastUserInput: btw } }).shouldNudge,
    false,
  );
  assert.strictEqual(
    hook.evaluateHook({
      agent: 'agy',
      event: 'Stop',
      repoDir: r,
      payload: { continuationActive: false, terminationReason: 'NO_TOOL_CALL', lastUserInput: btw },
    }).shouldNudge,
    false,
  );

  const stop = { continuationActive: false, terminationReason: 'NO_TOOL_CALL' };
  assert.strictEqual(hook.evaluateHook({ agent: 'agy', event: 'Stop', repoDir: r, payload: stop }).shouldNudge, true);
  assert.strictEqual(hook.evaluateHook({ agent: 'agy', event: 'Stop', repoDir: r, payload: stop }).shouldNudge, false);
  assert.strictEqual(hook.loadHookState(r)?.stopNudgedEdits, 6);

  const side = path.join(ROOT, 'side-question');
  fs.mkdirSync(side, { recursive: true });
  state.saveState(side, state.blankState(side, 'main'));
  const sideSt = fs.statSync(path.join(side, '.kala', 'state.yaml'));
  hook.saveHookState(side, { editsSinceCheckpoint: 3, lastNudgeAt: null, lastStateMtimeMs: sideSt.mtimeMs, lastStateSize: sideSt.size });
  const btwText = '/btw also check the error handling';
  for (const [agent, field] of [
    ['claude', 'user_prompt'],
    ['grok', 'userPrompt'],
    ['codex', 'prompt'],
    ['cursor', 'prompt'],
  ] as const) {
    assert.strictEqual(
      hook.evaluateHook({ agent, event: 'Stop', repoDir: side, payload: { [field]: btwText, stop_hook_active: false, terminationReason: 'NO_TOOL_CALL' } }).shouldNudge,
      false,
      `${agent} Stop must not continue a /btw`,
    );
  }
  assert.strictEqual(hook.loadHookState(side)?.stopNudgedEdits ?? null, null);
  assert.strictEqual(
    hook.evaluateHook({ agent: 'claude', event: 'Stop', repoDir: side, payload: { stop_hook_active: false } }).shouldNudge,
    true,
  );
  assert.strictEqual(
    hook.evaluateHook({ agent: 'grok', event: 'Stop', repoDir: side, payload: { stopHookActive: false, reason: 'end_turn' } }).shouldNudge,
    false,
  );
});

await test('K8: concurrent saveHookState calls remain intact without leaving temp files', async () => {
  const r = path.join(ROOT, 'k8-race');
  fs.mkdirSync(path.join(r, '.kala'), { recursive: true });
  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      Promise.resolve().then(() => {
        hook.saveHookState(r, { editsSinceCheckpoint: i + 1, lastNudgeAt: null, lastStateMtimeMs: 1000, lastStateSize: 100 });
      }),
    ),
  );
  const loaded = hook.loadHookState(r);
  assert.ok(loaded && loaded.editsSinceCheckpoint >= 1 && loaded.editsSinceCheckpoint <= 12);
  assert.deepStrictEqual(fs.readdirSync(path.join(r, '.kala')).filter((f) => f.includes('.tmp')), []);
});

await test('K3/K5/K6/K13: non-destructive hooks install/status/uninstall, gitignore warning, malformed abort', () => {
  const r = path.join(ROOT, 'k3-k13-repo');
  fs.mkdirSync(path.join(r, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(r, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r });
  state.saveState(r, state.blankState(r, 'main'));

  // Pre-seed user hooks + sibling keys + .claude/settings.json
  const trackedSettings = path.join(r, '.claude', 'settings.json');
  fs.writeFileSync(trackedSettings, JSON.stringify({ permissions: { allow: ['Bash(git:*)'] } }) + '\n');
  fs.writeFileSync(
    path.join(r, '.claude', 'settings.local.json'),
    JSON.stringify({
      customKey: 'keep-me',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
        PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'prettier --write' }] }],
      },
    }) + '\n',
  );
  fs.writeFileSync(
    path.join(r, '.agents', 'hooks.json'),
    JSON.stringify({ 'user-lint': { PostToolUse: [{ matcher: 'edit_file', hooks: [{ type: 'command', command: 'npm run lint' }] }] } }) + '\n',
  );

  // Install via CLI with explicit --agents claude,agy; un-ignored hook file
  // is auto-added to .gitignore (created here, since the repo has none yet)
  const inst = runKala(['hooks', 'install', '--agents', 'claude,agy'], r);
  assert.strictEqual(inst.status, 0, inst.stderr);
  assert.match(inst.stderr, /added .agents\/hooks\.json to \.gitignore/);
  assert.match(fs.readFileSync(path.join(r, '.gitignore'), 'utf8'), /\.agents\/hooks\.json/);

  // .claude/settings.json untouched
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(trackedSettings, 'utf8')), { permissions: { allow: ['Bash(git:*)'] } });

  // .claude/settings.local.json merged cleanly
  const claudeLocal = JSON.parse(fs.readFileSync(path.join(r, '.claude', 'settings.local.json'), 'utf8'));
  assert.strictEqual(claudeLocal.customKey, 'keep-me');
  assert.strictEqual(claudeLocal.hooks.PreToolUse.length, 1);
  assert.strictEqual(claudeLocal.hooks.PostToolUse.length, 2);
  assert.strictEqual(claudeLocal.hooks.PostToolUse[1].matcher, 'Edit|Write|MultiEdit|Bash');
  assert.strictEqual(claudeLocal.hooks.Stop.length, 1);

  // .agents/hooks.json merged cleanly with missing-binary shell wrapper
  const agyHooks = JSON.parse(fs.readFileSync(path.join(r, '.agents', 'hooks.json'), 'utf8'));
  assert.ok(agyHooks['user-lint'], 'sibling hook preserved');
  const kc = agyHooks['kalaga-checkpoint'];
  assert.strictEqual(kc.PostToolUse[0].matcher, 'edit_file|write_file|run_command');
  if (process.platform === 'win32') {
    assert.ok(kc.PostToolUse[0].hooks[0].command.includes('else (echo {})'));
    assert.ok(kc.PreInvocation[0].command.includes('if exist '));
    assert.ok(kc.Stop[0].command.includes('_hook --agent agy --event Stop'));
    const guardCmd = kc.Stop[0].command.replaceAll(fs.realpathSync(BIN), 'C:\\nonexistent\\path\\to\\kala');
    const guardRes = spawnSync('cmd.exe', ['/d', '/s', '/c', guardCmd], { encoding: 'utf8' });
    assert.strictEqual(guardRes.status, 0);
    assert.strictEqual(guardRes.stdout.trim(), '{}');
  } else {
    assert.ok(kc.PostToolUse[0].hooks[0].command.includes("|| printf '{}'"));
    assert.ok(kc.PreInvocation[0].command.includes('[ -x '));
    assert.ok(kc.Stop[0].command.includes('_hook --agent agy --event Stop'));
    const guardCmd = kc.Stop[0].command.replaceAll(fs.realpathSync(BIN), '/nonexistent/path/to/kala');
    const guardRes = spawnSync('/bin/sh', ['-c', guardCmd], { encoding: 'utf8' });
    assert.strictEqual(guardRes.status, 0);
    assert.strictEqual(guardRes.stdout.trim(), '{}');
    const quoted = hooks.shellQuote("/tmp/my 'kala'/bin/kala");
    const echoRes = spawnSync('/bin/sh', ['-c', `printf '%s' ${quoted}`], { encoding: 'utf8' });
    assert.strictEqual(echoRes.stdout, "/tmp/my 'kala'/bin/kala");
  }
  assert.strictEqual(hooks.shellQuote("/tmp/my 'kala'/bin/kala"), "'/tmp/my '\\''kala'\\''/bin/kala'");

  // Gitignoring .agents/hooks.json suppresses the warning
  fs.writeFileSync(path.join(r, '.gitignore'), '.agents/hooks.json\n.claude/settings.local.json\n.kala/\n');
  const inst2 = runKala(['hooks', 'install', '--agents', 'agy'], r);
  assert.strictEqual(inst2.status, 0, inst2.stderr);
  assert.doesNotMatch(inst2.stderr, /not gitignored/);

  // Status shows both installed
  const statusOut = runKala(['hooks', 'status'], r);
  assert.strictEqual(statusOut.status, 0, statusOut.stderr);
  assert.match(statusOut.stdout, /claude: installed/);
  assert.match(statusOut.stdout, /agy:\s+installed/);
  assert.match(statusOut.stdout, /checkpoint:/);

  // Uninstall removes only Kalaga entries
  const uninst = runKala(['hooks', 'uninstall'], r);
  assert.strictEqual(uninst.status, 0, uninst.stderr);
  const afterClaude = JSON.parse(fs.readFileSync(path.join(r, '.claude', 'settings.local.json'), 'utf8'));
  assert.strictEqual(afterClaude.customKey, 'keep-me');
  assert.strictEqual(afterClaude.hooks.PostToolUse.length, 1);
  assert.strictEqual(afterClaude.hooks.PostToolUse[0].hooks[0].command, 'prettier --write');
  assert.strictEqual(afterClaude.hooks.Stop, undefined);

  const afterAgy = JSON.parse(fs.readFileSync(path.join(r, '.agents', 'hooks.json'), 'utf8'));
  assert.ok(afterAgy['user-lint']);
  assert.strictEqual(afterAgy['kalaga-checkpoint'], undefined);

  // Malformed JSON aborts cleanly without overwriting
  fs.writeFileSync(path.join(r, '.claude', 'settings.local.json'), '{bad json');
  const badJson = runKala(['hooks', 'install', '--agents', 'claude'], r);
  assert.notStrictEqual(badJson.status, 0);
  assert.match(badJson.stderr, /cannot parse/);
  assert.strictEqual(fs.readFileSync(path.join(r, '.claude', 'settings.local.json'), 'utf8'), '{bad json');

  // Unsupported --agents exits non-zero
  const badAgent = runKala(['hooks', 'install', '--agents', 'unknown'], r);
  assert.notStrictEqual(badAgent.status, 0);
  assert.match(badAgent.stderr, /unsupported hook agent/);
});

await test('K14: value flags parsed cleanly while preserving exit 2 for unknown flags', () => {
  const r = path.join(ROOT, 'k14-flags');
  fs.mkdirSync(r, { recursive: true });
  assert.strictEqual(runKala(['status', '--agent', 'claude'], r).status, 2);
  assert.strictEqual(runKala(['init', '--agents', 'claude'], r).status, 2);
  assert.strictEqual(runKala(['hooks', 'install', '--agents'], r).status, 2);
  assert.strictEqual(runKala(['hooks', 'install', '--bogus'], r).status, 2);
  const ok = runKala(['hooks', '--agents=claude', 'install'], r);
  assert.strictEqual(ok.status, 0, ok.stderr);
});

await test('K15: hooks config in KALA_HOME/config.yaml & enabled:false no-op', () => {
  const cfgPath = path.join(KALA, 'config.yaml');
  const hadCfg = fs.existsSync(cfgPath);
  const backup = hadCfg ? fs.readFileSync(cfgPath, 'utf8') : null;
  try {
    fs.writeFileSync(cfgPath, [
      'inject_rich_prompt: false',
      'hooks:',
      '  enabled: false',
      '  edit_threshold: 2',
      '  max_age_minutes: 4',
      '  cooldown_minutes: 1',
      '  timeout_seconds: 9',
      '',
    ].join('\n'));
    const loaded = cfg.loadHookConfig();
    assert.deepStrictEqual(loaded, {
      enabled: false,
      edit_threshold: 2,
      max_age_minutes: 4,
      cooldown_minutes: 1,
      timeout_seconds: 9,
    });

    const r = path.join(ROOT, 'k15-disabled');
    fs.mkdirSync(r, { recursive: true });
    state.saveState(r, state.blankState(r, 'main'));
    const res = runKalaInput(['_hook', '--agent', 'claude', '--event', 'PostToolUse'], r, JSON.stringify({ cwd: r }));
    assert.strictEqual(res.status, 0);
    assert.deepStrictEqual(JSON.parse(res.stdout.trim()), {});
    assert.strictEqual(fs.existsSync(path.join(r, '.kala', '.hook-state.json')), false, 'enabled:false does not write hook state');

    // Blank/empty numeric fields must keep defaults (never coerce "" -> 0 for cooldown_minutes)
    fs.writeFileSync(cfgPath, [
      'hooks:',
      '  cooldown_minutes:',
      '  edit_threshold: ""',
      '',
    ].join('\n'));
    assert.deepStrictEqual(cfg.loadHookConfig(), cfg.DEFAULT_HOOK_CONFIG);
  } finally {
    if (backup !== null) fs.writeFileSync(cfgPath, backup);
    else if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);
  }
});

await test('K16: symlink refusal, 64KB cap, sanitized <=32KB error log, read-only .kala/ fail-open', () => {
  // 1. Symlinked .hook-state.json refused; target untouched; CLI still emits {} + exit 0
  if (canCreateSymlinks) {
    const r = path.join(ROOT, 'k16-sym');
    fs.mkdirSync(r, { recursive: true });
    state.saveState(r, state.blankState(r, 'main'));
    const victim = path.join(ROOT, 'k16-victim.json');
    fs.writeFileSync(victim, 'UNTOUCHED');
    fs.symlinkSync(victim, path.join(r, '.kala', '.hook-state.json'));
    assert.throws(() => hook.loadHookState(r), /symlink/);
    const symRes = runKalaInput(['_hook', '--agent', 'claude', '--event', 'PostToolUse'], r, JSON.stringify({ cwd: r }));
    assert.strictEqual(symRes.status, 0);
    assert.deepStrictEqual(JSON.parse(symRes.stdout.trim()), {});
    assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'UNTOUCHED');

    // 2. Symlinked .claude/settings.local.json and .agents/hooks.json refused
    fs.mkdirSync(path.join(r, '.claude'), { recursive: true });
    fs.symlinkSync(victim, path.join(r, '.claude', 'settings.local.json'));
    assert.throws(() => hooks.installHooks(r, { agents: ['claude'] }), /symlink/);
    fs.mkdirSync(path.join(r, '.agents'), { recursive: true });
    fs.symlinkSync(victim, path.join(r, '.agents', 'hooks.json'));
    assert.throws(() => hooks.installHooks(r, { agents: ['agy'] }), /symlink/);
    assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'UNTOUCHED');
  }

  // 3. Malformed stdin with secret never leaks secret into hook-errors.log
  const rErr = path.join(ROOT, 'k16-errlog');
  fs.mkdirSync(rErr, { recursive: true });
  state.saveState(rErr, state.blankState(rErr, 'main'));
  const badRes = runKalaInput(['_hook', '--agent', 'claude', '--event', 'PostToolUse'], rErr, '{"token":"SECRET_TOKEN_XYZ" bad');
  assert.strictEqual(badRes.status, 0);
  assert.deepStrictEqual(JSON.parse(badRes.stdout.trim()), {});
  const errLogPath = path.join(rErr, '.kala', 'hook-errors.log');
  assert.ok(fs.existsSync(errLogPath));
  checkMode0600(errLogPath);
  assert.ok(!fs.readFileSync(errLogPath, 'utf8').includes('SECRET_TOKEN_XYZ'));

  // 4. > 64 KB stdin handled cleanly
  const bigPayload = JSON.stringify({ cwd: rErr, pad: 'A'.repeat(70 * 1024) });
  const bigRes = runKalaInput(['_hook', '--agent', 'claude', '--event', 'PostToolUse'], rErr, bigPayload);
  assert.strictEqual(bigRes.status, 0);
  assert.deepStrictEqual(JSON.parse(bigRes.stdout.trim()), {});

  // 5. hook-errors.log bounded <= 32 KB
  for (let i = 0; i < 400; i++) {
    hook.logHookError(rErr, new Error(`err-${i}-${'x'.repeat(120)}`));
  }
  assert.ok(fs.statSync(errLogPath).size <= 32 * 1024, 'hook-errors.log capped at <= 32 KB');

  // 6. Read-only .kala/ fails open to {} + exit 0
  const rRo = path.join(ROOT, 'k16-ro');
  fs.mkdirSync(rRo, { recursive: true });
  state.saveState(rRo, state.blankState(rRo, 'main'));
  fs.chmodSync(path.join(rRo, '.kala'), 0o555);
  try {
    const roRes = runKalaInput(['_hook', '--agent', 'claude', '--event', 'PostToolUse'], rRo, JSON.stringify({ cwd: rRo }));
    assert.strictEqual(roRes.status, 0);
    assert.deepStrictEqual(JSON.parse(roRes.stdout.trim()), {});
  } finally {
    fs.chmodSync(path.join(rRo, '.kala'), 0o755);
  }
});

section('FEAT-004 v2: regression tests (K10-v2, K11-v2, K13-v2, K16-v2, K19, K20)');
await test('K10-v2: post-reset non-self PostToolUse counts edit (1); self/Stop/PreInvocation stays 0', () => {
  const r = path.join(ROOT, 'k10v2-repo');
  fs.mkdirSync(r, { recursive: true });
  state.saveState(r, state.blankState(r, 'main'));
  const stFile = path.join(r, '.kala', 'state.yaml');
  const customCfg = { enabled: true, edit_threshold: 5, max_age_minutes: 10, cooldown_minutes: 5, timeout_seconds: 5 };
  const t0 = fs.statSync(stFile).mtimeMs;

  // Seed prior edits + active cooldown
  hook.saveHookState(r, {
    editsSinceCheckpoint: 4,
    lastNudgeAt: new Date(t0).toISOString(),
    lastStateMtimeMs: t0,
    lastStateSize: fs.statSync(stFile).size,
  });

  // External state.yaml update (mtime + size increase), followed by a single non-self PostToolUse
  fs.appendFileSync(stFile, '# updated\n');
  const t1 = t0 + 5000;
  fs.utimesSync(stFile, new Date(t1), new Date(t1));

  const post = hook.evaluateHook({
    agent: 'claude',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_input: { file_path: 'src/app.ts' } },
    config: customCfg,
    nowMs: t1 + 1000,
  });
  assert.strictEqual(post.shouldNudge, false);
  assert.strictEqual(post.editsSinceCheckpoint, 1);
  assert.strictEqual(post.state.editsSinceCheckpoint, 1);
  assert.strictEqual(post.state.lastNudgeAt, null);

  // Subsequent Stop must nudge for that 1 edit
  const stop = hook.evaluateHook({
    agent: 'claude',
    event: 'Stop',
    repoDir: r,
    payload: { stop_hook_active: false },
    config: customCfg,
    nowMs: t1 + 2000,
  });
  assert.strictEqual(stop.shouldNudge, true);
  assert.strictEqual(stop.editsSinceCheckpoint, 1);

  // If threshold === 1, non-self PostToolUse after reset also nudges immediately (cooldown was cleared)
  fs.appendFileSync(stFile, '# threshold 1\n');
  const t2 = t1 + 10_000;
  fs.utimesSync(stFile, new Date(t2), new Date(t2));
  const thresh1 = hook.evaluateHook({
    agent: 'claude',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_input: { file_path: 'src/one.ts' } },
    config: { ...customCfg, edit_threshold: 1 },
    nowMs: t2 + 500,
  });
  assert.strictEqual(thresh1.shouldNudge, true);
  assert.strictEqual(thresh1.editsSinceCheckpoint, 1);

  // Self-edit PostToolUse after reset stays 0
  fs.appendFileSync(stFile, '# self\n');
  const t3 = t2 + 10_000;
  fs.utimesSync(stFile, new Date(t3), new Date(t3));
  const selfPost = hook.evaluateHook({
    agent: 'claude',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_input: { file_path: '.kala/state.yaml' } },
    config: customCfg,
    nowMs: t3 + 500,
  });
  assert.strictEqual(selfPost.shouldNudge, false);
  assert.strictEqual(selfPost.editsSinceCheckpoint, 0);
  assert.strictEqual(selfPost.state.lastNudgeAt, null);

  // Non-PostToolUse (PreInvocation / Stop) after reset stays 0 and does not nudge
  fs.appendFileSync(stFile, '# pre\n');
  const t4 = t3 + 10_000;
  fs.utimesSync(stFile, new Date(t4), new Date(t4));
  const preReset = hook.evaluateHook({
    agent: 'agy',
    event: 'PreInvocation',
    repoDir: r,
    payload: {},
    config: customCfg,
    nowMs: t4 + 500,
  });
  assert.strictEqual(preReset.shouldNudge, false);
  assert.strictEqual(preReset.editsSinceCheckpoint, 0);

  fs.appendFileSync(stFile, '# stop\n');
  const t5 = t4 + 10_000;
  fs.utimesSync(stFile, new Date(t5), new Date(t5));
  const stopReset = hook.evaluateHook({
    agent: 'claude',
    event: 'Stop',
    repoDir: r,
    payload: { stop_hook_active: false },
    config: customCfg,
    nowMs: t5 + 500,
  });
  assert.strictEqual(stopReset.shouldNudge, false);
  assert.strictEqual(stopReset.editsSinceCheckpoint, 0);
});

await test('K11-v2: ageMet requires editsSinceCheckpoint >= 1 (zero-edit turns never nudge)', () => {
  const r = path.join(ROOT, 'k11v2-repo');
  fs.mkdirSync(r, { recursive: true });
  state.saveState(r, state.blankState(r, 'main'));
  const st = fs.statSync(path.join(r, '.kala', 'state.yaml'));
  const customCfg = { enabled: true, edit_threshold: 5, max_age_minutes: 10, cooldown_minutes: 3, timeout_seconds: 5 };

  hook.saveHookState(r, {
    editsSinceCheckpoint: 0,
    lastNudgeAt: null,
    lastStateMtimeMs: st.mtimeMs,
    lastStateSize: st.size,
  });

  // 20 minutes later, 0 edits -> must NOT nudge on agy PreInvocation or claude PostToolUse self-edit
  const futureMs = st.mtimeMs + 20 * 60_000;
  const agyZero = hook.evaluateHook({
    agent: 'agy',
    event: 'PreInvocation',
    repoDir: r,
    payload: {},
    config: customCfg,
    nowMs: futureMs,
  });
  assert.strictEqual(agyZero.shouldNudge, false);
  assert.strictEqual(agyZero.editsSinceCheckpoint, 0);

  const claudeSelfZero = hook.evaluateHook({
    agent: 'claude',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_input: { file_path: '.kala/state.yaml' } },
    config: customCfg,
    nowMs: futureMs,
  });
  assert.strictEqual(claudeSelfZero.shouldNudge, false);
  assert.strictEqual(claudeSelfZero.editsSinceCheckpoint, 0);

  // With 1 edit and age >= max_age_minutes -> agy PreInvocation DOES nudge
  hook.evaluateHook({
    agent: 'agy',
    event: 'PostToolUse',
    repoDir: r,
    payload: { toolCall: { args: { TargetFile: 'src/x.ts' } } },
    config: customCfg,
    nowMs: futureMs,
  });
  const agyOne = hook.evaluateHook({
    agent: 'agy',
    event: 'PreInvocation',
    repoDir: r,
    payload: {},
    config: customCfg,
    nowMs: futureMs + 1000,
  });
  assert.strictEqual(agyOne.shouldNudge, true);
  assert.strictEqual(agyOne.editsSinceCheckpoint, 1);
});

await test('K13-v2: default hooks install filters by isInstalled(agentFor(k)); uninstall still targets all', () => {
  const mkBinDir = (name: string, cmds: string[]): string => {
    const dir = path.join(ROOT, `k13v2-bin-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const c of cmds) {
      writeStubCmd(path.join(dir, c), 'process.exit(0);\n');
    }
    return dir;
  };
  const binClaudeOnly = mkBinDir('claude-only', ['claude']);
  const binAgyOnly = mkBinDir('agy-only', ['agy']);
  const binNone = mkBinDir('none', []);

  const runWithPath = (args: string[], cwd: string, pathEnv: string) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, HOME, KALA_HOME: KALA, PATH: pathEnv },
    });

  // 1. Only claude on PATH
  const rClaude = path.join(ROOT, 'k13v2-repo-claude');
  fs.mkdirSync(rClaude, { recursive: true });
  state.saveState(rClaude, state.blankState(rClaude, 'main'));
  const resC = runWithPath(['hooks', 'install'], rClaude, binClaudeOnly);
  assert.strictEqual(resC.status, 0, resC.stderr);
  assert.ok(fs.existsSync(path.join(rClaude, '.claude', 'settings.local.json')));
  assert.strictEqual(fs.existsSync(path.join(rClaude, '.agents', 'hooks.json')), false);

  // 2. Only agy on PATH
  const rAgy = path.join(ROOT, 'k13v2-repo-agy');
  fs.mkdirSync(rAgy, { recursive: true });
  state.saveState(rAgy, state.blankState(rAgy, 'main'));
  const resA = runWithPath(['hooks', 'install'], rAgy, binAgyOnly);
  assert.strictEqual(resA.status, 0, resA.stderr);
  assert.strictEqual(fs.existsSync(path.join(rAgy, '.claude', 'settings.local.json')), false);
  assert.ok(fs.existsSync(path.join(rAgy, '.agents', 'hooks.json')));

  // 3. None on PATH -> install errors clearly suggesting --agents claude,agy,cursor,grok and writes nothing
  const rNone = path.join(ROOT, 'k13v2-repo-none');
  fs.mkdirSync(rNone, { recursive: true });
  state.saveState(rNone, state.blankState(rNone, 'main'));
  const resN = runWithPath(['hooks', 'install'], rNone, binNone);
  assert.notStrictEqual(resN.status, 0);
  assert.match(resN.stderr, /--agents claude,agy,cursor,grok/);
  assert.strictEqual(fs.existsSync(path.join(rNone, '.claude', 'settings.local.json')), false);
  assert.strictEqual(fs.existsSync(path.join(rNone, '.agents', 'hooks.json')), false);

  // Also test in-process installHooks() with clearResolvedCache()
  const prevPath = process.env.PATH;
  try {
    process.env.PATH = binClaudeOnly;
    cfg.clearResolvedCache();
    const rInProc = path.join(ROOT, 'k13v2-inproc');
    fs.mkdirSync(rInProc, { recursive: true });
    const instRes = hooks.installHooks(rInProc);
    assert.deepStrictEqual(instRes.agents, ['claude']);

    process.env.PATH = binNone;
    cfg.clearResolvedCache();
    assert.throws(() => hooks.installHooks(rInProc), /--agents claude,agy,cursor,grok/);
    assert.throws(() => hooks.installHooks(rInProc, { agents: [] }), /no hook agents specified/);
  } finally {
    process.env.PATH = prevPath;
    cfg.clearResolvedCache();
  }

  // Empty --agents value exits non-zero
  assert.notStrictEqual(runWithPath(['hooks', 'install', '--agents', ''], rNone, binClaudeOnly).status, 0);

  // 4. Uninstall without --agents removes BOTH even when neither CLI is on PATH
  const rBoth = path.join(ROOT, 'k13v2-repo-both');
  fs.mkdirSync(rBoth, { recursive: true });
  state.saveState(rBoth, state.blankState(rBoth, 'main'));
  const instBoth = runWithPath(['hooks', 'install', '--agents', 'claude,agy'], rBoth, binNone);
  assert.strictEqual(instBoth.status, 0, instBoth.stderr);
  const uninstNone = runWithPath(['hooks', 'uninstall'], rBoth, binNone);
  assert.strictEqual(uninstNone.status, 0, uninstNone.stderr);
  assert.match(uninstNone.stderr, /claude, agy/);
  const stAfter = hooks.hooksStatus(rBoth);
  assert.strictEqual(stAfter.claudeInstalled, false);
  assert.strictEqual(stAfter.agyInstalled, false);
});

await test('K16-v2: HOOK_STDIN_DEADLINE_MS < HOOK_DEADLINE_MS; hanging stdin logs and emits {} + exit 0', async () => {
  assert.strictEqual(hook.HOOK_STDIN_DEADLINE_MS, hook.HOOK_DEADLINE_MS - 400);
  assert.ok(hook.HOOK_STDIN_DEADLINE_MS < hook.HOOK_DEADLINE_MS);

  const r = path.join(ROOT, 'k16v2-hang');
  fs.mkdirSync(r, { recursive: true });
  state.saveState(r, state.blankState(r, 'main'));

  const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, '_hook', '--agent', 'claude', '--event', 'PostToolUse'], {
      cwd: r,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME, KALA_HOME: KALA },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    const guard = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('K16-v2 hanging stdin test timed out past 4000ms'));
    }, 4000);
    child.on('close', (code) => {
      clearTimeout(guard);
      resolve({ code, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(guard);
      reject(err);
    });
    // Intentionally leave child.stdin open without writing/ending.
  });

  assert.strictEqual(res.code, 0, res.stderr);
  assert.deepStrictEqual(JSON.parse(res.stdout.trim()), {});
  const errLog = fs.readFileSync(path.join(r, '.kala', 'hook-errors.log'), 'utf8');
  assert.match(errLog, /stdin read deadline exceeded/);
});

await test('K19: bin/kala _hook fails open with {} + exit 0 when dist/hook.js is broken or missing', () => {
  const brokenPkg = path.join(ROOT, 'k19-broken');
  fs.mkdirSync(path.join(brokenPkg, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(brokenPkg, 'dist'), { recursive: true });
  fs.copyFileSync(BIN, path.join(brokenPkg, 'bin', 'kala'));
  fs.writeFileSync(path.join(brokenPkg, 'dist', 'hook.js'), 'export const broken = {{{;\n');

  const brokenRes = spawnSync(
    process.execPath,
    [path.join(brokenPkg, 'bin', 'kala'), '_hook', '--agent', 'agy', '--event', 'PreInvocation'],
    { cwd: ROOT, input: '{}', encoding: 'utf8', env: { ...process.env, HOME, KALA_HOME: KALA } },
  );
  assert.strictEqual(brokenRes.status, 0, brokenRes.stderr);
  assert.deepStrictEqual(JSON.parse(brokenRes.stdout.trim()), {});

  const missingPkg = path.join(ROOT, 'k19-missing');
  fs.mkdirSync(path.join(missingPkg, 'bin'), { recursive: true });
  fs.copyFileSync(BIN, path.join(missingPkg, 'bin', 'kala'));
  const missingRes = spawnSync(
    process.execPath,
    [path.join(missingPkg, 'bin', 'kala'), '_hook', '--agent', 'claude', '--event', 'Stop'],
    { cwd: ROOT, input: '{}', encoding: 'utf8', env: { ...process.env, HOME, KALA_HOME: KALA } },
  );
  assert.strictEqual(missingRes.status, 0, missingRes.stderr);
  assert.deepStrictEqual(JSON.parse(missingRes.stdout.trim()), {});
});

await test('K20: hooksStatus and CLI status isolate malformed JSON / symlinks per agent', () => {
  const r = path.join(ROOT, 'k20-status');
  fs.mkdirSync(r, { recursive: true });
  state.saveState(r, state.blankState(r, 'main'));
  hooks.installHooks(r, { agents: ['claude', 'agy'] });

  // Corrupt .agents/hooks.json while keeping .claude/settings.local.json valid
  fs.writeFileSync(path.join(r, '.agents', 'hooks.json'), '{bad json');

  const rep = hooks.hooksStatus(r);
  assert.strictEqual(rep.claudeInstalled, true);
  assert.deepStrictEqual(rep.claudeEvents, ['PostToolUse', 'Stop']);
  assert.strictEqual(rep.claudeError, null);
  assert.strictEqual(rep.agyInstalled, false);
  assert.ok(rep.agyError !== null && rep.agyError.length > 0);
  assert.strictEqual(rep.stateExists, true);

  const cli = runKala(['hooks', 'status'], r);
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /claude: installed \(\.claude\/settings\.local\.json: PostToolUse, Stop\)/);
  assert.match(cli.stdout, /agy:\s+error \(/);
  assert.match(cli.stdout, /checkpoint:/);
  assert.match(cli.stdout, /config:/);

  // install and uninstall must still hard-abort on malformed JSON
  assert.notStrictEqual(runKala(['hooks', 'install', '--agents', 'agy'], r).status, 0);
  assert.notStrictEqual(runKala(['hooks', 'uninstall', '--agents', 'agy'], r).status, 0);

  // Symlinked .claude/settings.local.json isolated while valid .agents/hooks.json reports installed
  if (canCreateSymlinks) {
    const rSym = path.join(ROOT, 'k20-sym');
    fs.mkdirSync(rSym, { recursive: true });
    state.saveState(rSym, state.blankState(rSym, 'main'));
    hooks.installHooks(rSym, { agents: ['agy'] });
    fs.mkdirSync(path.join(rSym, '.claude'), { recursive: true });
    const target = path.join(ROOT, 'k20-target.json');
    fs.writeFileSync(target, '{}');
    fs.symlinkSync(target, path.join(rSym, '.claude', 'settings.local.json'));

    const repSym = hooks.hooksStatus(rSym);
    assert.strictEqual(repSym.claudeInstalled, false);
    assert.ok(repSym.claudeError && repSym.claudeError.includes('symlink'));
    assert.strictEqual(repSym.agyInstalled, true);
    assert.strictEqual(repSym.agyError, null);

    // Symlinked .agents/hooks.json isolated while valid .claude/settings.local.json reports installed
    const rAgySym = path.join(ROOT, 'k20-agy-sym');
    fs.mkdirSync(rAgySym, { recursive: true });
    state.saveState(rAgySym, state.blankState(rAgySym, 'main'));
    hooks.installHooks(rAgySym, { agents: ['claude'] });
    fs.mkdirSync(path.join(rAgySym, '.agents'), { recursive: true });
    fs.symlinkSync(target, path.join(rAgySym, '.agents', 'hooks.json'));

    const repAgySym = hooks.hooksStatus(rAgySym);
    assert.strictEqual(repAgySym.claudeInstalled, true);
    assert.strictEqual(repAgySym.claudeError, null);
    assert.strictEqual(repAgySym.agyInstalled, false);
    assert.ok(repAgySym.agyError && repAgySym.agyError.includes('symlink'));
  }
});
await test('trap/inject: prior limit notes excluded from Avoid and echoed Kalaga lines ignored by scanChunk', () => {
  const s = state.blankState('/tmp/x', null);
  s.owner = 'claude';
  s.goal = 'build app';
  s.next_step = 'next step';
  s.negative_constraints = [
    'Do not add npm dependencies',
    'claude limit hit: You have reached your 5-hour session limit. Usage limit reached — resets in 3 hours.',
  ];
  const inj = handoffInject(s, false, 'claude');
  assert.ok(inj.includes('Avoid: Do not add npm dependencies'));
  assert.ok(!inj.includes('claude limit hit:'), 'prior limit note must not echo into prompt');
  assert.ok(!inj.includes('Usage limit reached'), 'raw vendor limit phrase must not echo into prompt');

  const echoed = [
    'Kalaga handoff from cursor. Read .kala/state.yaml in the project root before doing anything.',
    'Avoid: Do not add deps | claude limit hit: You have reached your 5-hour session limit. Usage limit reached',
    'claude limit hit: Usage limit reached',
    'Implemented server.js cleanly.',
  ].join('\n');
  assert.strictEqual(scanChunk(echoed, cfg.AGENTS.grok, 0), null);

  const realHit = `${echoed}\nYou have reached your 5-hour session limit. Usage limit reached.`;
  const parsed = scanChunk(realHit, cfg.AGENTS.grok, 0);
  assert.ok(parsed);
  assert.ok(parsed!.line.includes('Usage limit reached'));
});
await test('sqlitewarn suppresses only ExperimentalWarning mentioning SQLite', async () => {
  // Fresh module instance: earlier tests (e.g. grok/codex sqlite) already called
  // ignoreSqliteExperimentalWarning() on the real process.emitWarning.
  const { ignoreSqliteExperimentalWarning } = await import(`${srcUrl('util/sqlitewarn.ts')}?t=sqlitewarn`);
  const seen: string[] = [];
  const origEmit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const msg = typeof warning === 'string' ? warning : warning.message;
    const kind = typeof args[0] === 'string' ? args[0] : (warning instanceof Error ? warning.name : '');
    seen.push(`${kind}:${msg}`);
  }) as typeof process.emitWarning;
  try {
    ignoreSqliteExperimentalWarning();
    process.emitWarning('SQLite is an experimental feature', 'ExperimentalWarning');
    process.emitWarning('SQLite legacy mode deprecated', 'DeprecationWarning');
    process.emitWarning('Other experimental feature', 'ExperimentalWarning');
    assert.deepStrictEqual(seen, [
      'DeprecationWarning:SQLite legacy mode deprecated',
      'ExperimentalWarning:Other experimental feature',
    ]);
  } finally {
    process.emitWarning = origEmit;
  }
});
await test('ttyask: non-TTY line/EOF and raw-mode \\r\\n + close handling', async () => {
  const { readSingleKeyOrLine } = await import(srcUrl('util/ttyask.ts'));
  const { PassThrough } = await import('node:stream');
  const origStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((_c: string | Uint8Array, enc?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void) => {
    if (typeof enc === 'function') enc(null);
    else if (typeof cb === 'function') cb(null);
    return true;
  }) as typeof process.stderr.write;

  try {
    const pipe = new PassThrough();
    Object.defineProperty(process, 'stdin', { value: pipe, configurable: true });
    const pPipe = readSingleKeyOrLine();
    pipe.end('y\n');
    assert.strictEqual(await pPipe, 'y');

    const eofPipe = new PassThrough();
    Object.defineProperty(process, 'stdin', { value: eofPipe, configurable: true });
    const pEof = readSingleKeyOrLine();
    eofPipe.end();
    assert.strictEqual(await pEof, '');

    // Raw-mode TTY simulation for CRLF and abrupt close
    const rawCrlf = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(v: boolean) { (this as { isRaw: boolean }).isRaw = v; },
    });
    Object.defineProperty(process, 'stdin', { value: rawCrlf, configurable: true });
    const pCrlf = readSingleKeyOrLine();
    rawCrlf.write('\r\n');
    assert.strictEqual(await pCrlf, '');
    assert.strictEqual(rawCrlf.isRaw, false);

    const rawClose = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(v: boolean) { (this as { isRaw: boolean }).isRaw = v; },
    });
    Object.defineProperty(process, 'stdin', { value: rawClose, configurable: true });
    const pRawClose = readSingleKeyOrLine();
    rawClose.destroy();
    assert.strictEqual(await pRawClose, '');
    assert.strictEqual(rawClose.isRaw, false);
  } finally {
    Object.defineProperty(process, 'stdin', { ...origStdin, configurable: true });
    process.stderr.write = origStderrWrite;
  }
});
await test('trust: Windows backslash paths round-trip through trust.yaml', () => {
  const trustFile = path.join(KALA, 'trust.yaml');
  const backup = fs.existsSync(trustFile) ? fs.readFileSync(trustFile, 'utf8') : null;
  try {
    const winPath = 'C:\\Users\\user0\\repo\\proj';
    const future = new Date(Date.now() + 86_400_000).toISOString();
    fs.writeFileSync(
      trustFile,
      `grants:\n  - path: ${JSON.stringify(winPath)}\n    granted_at: "2026-11-26T00:00:00.000Z"\n    expires_at: ${JSON.stringify(future)}\n`,
      { mode: 0o600 },
    );
    const list = trust.trustStatus();
    assert.strictEqual(list[0].path, winPath);
  } finally {
    if (backup === null) fs.rmSync(trustFile, { force: true });
    else fs.writeFileSync(trustFile, backup, { mode: 0o600 });
  }
});
await test('liveask: ignores YAML null/~ and merges done + negative_constraints without clobbering', async () => {
  const nullParsed = liveask.parseLiveAskYaml('goal: null\ndone: null\nnegative_constraints: ~\nnext_step: keep going\nnotes: "null"\n');
  assert.strictEqual(nullParsed.goal, undefined);
  assert.strictEqual(nullParsed.done, undefined);
  assert.strictEqual(nullParsed.negative_constraints, undefined);
  assert.strictEqual(nullParsed.next_step, 'keep going');

  const r = path.join(ROOT, 'liveask-merge');
  fs.mkdirSync(r);
  const init = state.blankState(r, 'main');
  init.goal = 'ship feature';
  init.done = ['landed step 1'];
  init.negative_constraints = ['do not break auth'];
  state.saveState(r, init);

  const stub = writeStubCmd(
    path.join(ROOT, 'liveask-stub'),
    'console.log(["done:", "  - landed step 1", "  - landed step 2", "negative_constraints: [do not break auth, no shell true]", "next_step: run tests"].join("\\n"));\n',
  );
  const fakeAgent = { ...cfg.AGENTS.claude, interactive: [stub], headless: [], trustFlags: [], resumeByIdPrefix: ['-r'] };
  await liveask.liveAskAndMerge(fakeAgent, r, 5000);
  const after = state.loadState(r)!;
  assert.deepStrictEqual(after.done, ['landed step 1', 'landed step 2']);
  assert.deepStrictEqual(after.negative_constraints, ['do not break auth', 'no shell true']);
  assert.strictEqual(after.next_step, 'run tests');
});
await test('index: missing binary exits 1 without mutating owner; agy non-zero treated as suspect', () => {
  const r = path.join(ROOT, 'missing-bin-repo');
  fs.mkdirSync(r);
  const s = state.blankState(r, 'main');
  s.owner = 'agy';
  s.goal = 'ship something real';
  s.done = ['already did one thing'];
  s.next_step = 'finish thing';
  state.saveState(r, s);

  // PATH must omit dirname(process.execPath): under Cursor Agent that directory
  // also contains cursor-agent, which would falsely satisfy resolveExecutable.
  const emptyPath = process.platform === 'win32' ? 'C:\\kala-no-bin' : '/kala-no-bin';
  const res = spawnSync(process.execPath, [BIN, 'run', 'cursor'], {
    cwd: r,
    encoding: 'utf8',
    env: { ...process.env, HOME, KALA_HOME: KALA, PATH: emptyPath },
  });
  assert.strictEqual(res.status, 1, res.stderr);
  assert.match(res.stderr, /binary not found/);
  assert.doesNotMatch(res.stderr, /assume it hit its limit/);
  assert.strictEqual(state.loadState(r)?.owner, 'agy');

  // Verify agy non-zero metadata-only exit classification logic matches suspect tier
  assert.strictEqual(classifyExit({ hit: null, exitCode: 1, hasTail: false }), 'suspect');
});

section('FEAT-004 v3: cursor + grok hooks & cross-vendor dedup (K22–K27)');
await test('K22–K24: install/status/uninstall for all 4 agents, non-destructive merge, symlink & malformed isolation', () => {
  const r = path.join(ROOT, 'k22-all4');
  fs.mkdirSync(path.join(r, '.cursor'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r });
  state.saveState(r, state.blankState(r, 'main'));

  // Seed user Cursor hook entry and sibling property
  fs.writeFileSync(
    path.join(r, '.cursor', 'hooks.json'),
    JSON.stringify({
      version: 1,
      userNote: 'keep-cursor',
      hooks: {
        beforeShellExecution: [{ command: 'echo check-shell' }],
        postToolUse: [{ matcher: 'Read', command: 'echo user-read' }],
      },
    }) + '\n',
  );

  const inst = runKala(['hooks', 'install', '--agents', 'claude,agy,cursor,grok'], r);
  assert.strictEqual(inst.status, 0, inst.stderr);
  assert.match(inst.stderr, /added \.agents\/hooks\.json to \.gitignore/);
  assert.match(inst.stderr, /added \.cursor\/hooks\.json to \.gitignore/);
  assert.match(inst.stderr, /added \.grok\/hooks\/kalaga-checkpoint\.json to \.gitignore/);
  assert.match(inst.stderr, /\/hooks-trust in Grok/);
  const giAll = fs.readFileSync(path.join(r, '.gitignore'), 'utf8');
  assert.match(giAll, /\.agents\/hooks\.json/);
  assert.match(giAll, /\.cursor\/hooks\.json/);
  assert.match(giAll, /\.grok\/hooks\/kalaga-checkpoint\.json/);

  const curJson = JSON.parse(fs.readFileSync(path.join(r, '.cursor', 'hooks.json'), 'utf8'));
  assert.strictEqual(curJson.userNote, 'keep-cursor');
  assert.strictEqual(curJson.hooks.beforeShellExecution.length, 1);
  assert.strictEqual(curJson.hooks.postToolUse.length, 2);
  assert.strictEqual(curJson.hooks.postToolUse[1].matcher, 'Write|Edit|Shell|StrReplace|Delete');
  assert.strictEqual(curJson.hooks.stop.length, 1);

  const grokJson = JSON.parse(fs.readFileSync(path.join(r, '.grok', 'hooks', 'kalaga-checkpoint.json'), 'utf8'));
  assert.strictEqual(grokJson.hooks.PostToolUse.length, 1);
  assert.strictEqual(grokJson.hooks.Stop.length, 1);
  assert.ok(grokJson.hooks.PostToolUse[0].hooks[0].args.includes('grok'));

  const stAll = runKala(['hooks', 'status'], r);
  assert.strictEqual(stAll.status, 0, stAll.stderr);
  assert.match(stAll.stdout, /claude: installed/);
  assert.match(stAll.stdout, /agy:\s+installed/);
  assert.match(stAll.stdout, /cursor: installed \(\.cursor\/hooks\.json: PostToolUse, Stop\)/);
  assert.match(stAll.stdout, /grok:\s+installed \(\.grok\/hooks\/kalaga-checkpoint\.json: PostToolUse, Stop\)/);

  // Corrupt .cursor/hooks.json -> status isolates error while claude/agy/grok keep reporting installed
  fs.writeFileSync(path.join(r, '.cursor', 'hooks.json'), '{bad');
  const repErr = hooks.hooksStatus(r);
  assert.strictEqual(repErr.cursorInstalled, false);
  assert.ok(repErr.cursorError && repErr.cursorError.length > 0);
  assert.strictEqual(repErr.claudeInstalled, true);
  assert.strictEqual(repErr.agyInstalled, true);
  assert.strictEqual(repErr.grokInstalled, true);
  assert.notStrictEqual(runKala(['hooks', 'install', '--agents', 'cursor'], r).status, 0);

  // Restore valid .cursor/hooks.json via write, then uninstall cursor + grok cleanly
  fs.writeFileSync(
    path.join(r, '.cursor', 'hooks.json'),
    JSON.stringify({ version: 1, hooks: { postToolUse: [{ matcher: 'Read', command: 'echo user-read' }] } }) + '\n',
  );
  hooks.installHooks(r, { agents: ['cursor'] });
  const uninst = runKala(['hooks', 'uninstall'], r);
  assert.strictEqual(uninst.status, 0, uninst.stderr);
  const afterCur = JSON.parse(fs.readFileSync(path.join(r, '.cursor', 'hooks.json'), 'utf8'));
  assert.strictEqual(afterCur.hooks.postToolUse.length, 1);
  assert.strictEqual(afterCur.hooks.postToolUse[0].command, 'echo user-read');
  assert.strictEqual(afterCur.hooks.stop, undefined);
  assert.strictEqual(fs.existsSync(path.join(r, '.grok', 'hooks', 'kalaga-checkpoint.json')), false, 'empty Kalaga grok file removed');

  // Symlinked .cursor/hooks.json & .grok/hooks/kalaga-checkpoint.json refused without touching target
  if (canCreateSymlinks) {
    const rSym = path.join(ROOT, 'k23-sym');
    fs.mkdirSync(path.join(rSym, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(rSym, '.grok', 'hooks'), { recursive: true });
    const victim = path.join(ROOT, 'k23-victim.json');
    fs.writeFileSync(victim, 'UNTOUCHED');
    fs.symlinkSync(victim, path.join(rSym, '.cursor', 'hooks.json'));
    fs.symlinkSync(victim, path.join(rSym, '.grok', 'hooks', 'kalaga-checkpoint.json'));
    assert.throws(() => hooks.installHooks(rSym, { agents: ['cursor'] }), /symlink/);
    assert.throws(() => hooks.installHooks(rSym, { agents: ['grok'] }), /symlink/);
    assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'UNTOUCHED');
  }
});

await test('K25/K26: workspace_roots/workspaceRoot resolution, schemas, overlap suppression & tool_use_id dedup', () => {
  const r = path.join(ROOT, 'k25-k26-repo');
  const sub = path.join(r, 'src');
  fs.mkdirSync(sub, { recursive: true });
  state.saveState(r, state.blankState(r, 'main'));

  assert.strictEqual(hook.findRepoRoot({ workspace_roots: [sub] }), r);
  assert.strictEqual(hook.findRepoRoot({ workspaceRoot: sub }), r);
  assert.strictEqual(hook.isSelfEdit('cursor', 'PostToolUse', { tool_input: { path: '.kala/state.yaml' } }), true);
  assert.strictEqual(hook.isSelfEdit('grok', 'PostToolUse', { toolInput: { file_path: `${r}/.kala/state.yaml` } }), true);
  assert.strictEqual(hook.isSelfEdit('grok', 'PostToolUse', { toolInput: { file_path: `${r}/src/app.ts` } }), false);

  const curPost = hook.formatVendorOutput('cursor', 'PostToolUse', { shouldNudge: true, editsSinceCheckpoint: 5 });
  assert.ok(typeof curPost.additional_context === 'string' && curPost.additional_context.includes('[kalaga]'));
  const curStop = hook.formatVendorOutput('cursor', 'Stop', { shouldNudge: true, editsSinceCheckpoint: 2 });
  assert.ok(typeof curStop.followup_message === 'string' && curStop.followup_message.includes('[kalaga]'));

  const grokPost = hook.formatVendorOutput('grok', 'PostToolUse', { shouldNudge: true, editsSinceCheckpoint: 5 }) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.strictEqual(grokPost.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.ok(grokPost.hookSpecificOutput.additionalContext.includes('[kalaga]'));
  const grokStop = hook.formatVendorOutput('grok', 'Stop', { shouldNudge: true, editsSinceCheckpoint: 1 });
  assert.strictEqual(grokStop.decision, 'block');

  // Re-entry and teardown Stop guards for Cursor & Grok
  const st = fs.statSync(path.join(r, '.kala', 'state.yaml'));
  hook.saveHookState(r, { editsSinceCheckpoint: 2, lastNudgeAt: null, lastStateMtimeMs: st.mtimeMs, lastStateSize: st.size, lastToolUseId: null });
  assert.strictEqual(hook.evaluateHook({ agent: 'cursor', event: 'Stop', repoDir: r, payload: { stop_hook_active: false, loop_count: 0 } }).shouldNudge, true);
  assert.strictEqual(hook.evaluateHook({ agent: 'cursor', event: 'Stop', repoDir: r, payload: { stop_hook_active: false, loop_count: 1 } }).shouldNudge, false);
  assert.strictEqual(hook.evaluateHook({ agent: 'cursor', event: 'Stop', repoDir: r, payload: { status: 'aborted' } }).shouldNudge, false);
  hook.saveHookState(r, { editsSinceCheckpoint: 2, lastNudgeAt: null, lastStateMtimeMs: st.mtimeMs, lastStateSize: st.size, lastToolUseId: null });
  assert.strictEqual(hook.evaluateHook({ agent: 'grok', event: 'Stop', repoDir: r, payload: { reason: 'end_turn', stopHookActive: false } }).shouldNudge, true);
  assert.strictEqual(hook.evaluateHook({ agent: 'grok', event: 'Stop', repoDir: r, payload: { reason: 'shutdown', stopHookActive: false } }).shouldNudge, false);
  assert.strictEqual(hook.evaluateHook({ agent: 'grok', event: 'Stop', repoDir: r, payload: { reason: 'channel_closed', stopHookActive: false } }).shouldNudge, false);
  assert.strictEqual(hook.evaluateHook({ agent: 'grok', event: 'Stop', repoDir: r, payload: { reason: 'end_turn', stopHookActive: true } }).shouldNudge, false);
  assert.strictEqual(hook.evaluateHook({ agent: 'grok', event: 'Stop', repoDir: r, payload: { reason: 'end_turn', subagentType: 'explore' } }).shouldNudge, false);

  // Install claude, cursor, and grok hooks together and test overlap + tool_use_id dedup
  hooks.installHooks(r, { agents: ['claude', 'cursor', 'grok'] });
  const customCfg = { enabled: true, edit_threshold: 5, max_age_minutes: 10, cooldown_minutes: 3, timeout_seconds: 5 };
  hook.saveHookState(r, { editsSinceCheckpoint: 0, lastNudgeAt: null, lastStateMtimeMs: st.mtimeMs, lastStateSize: st.size, lastToolUseId: null });

  // 1) Cursor handles tool id "t-1"; compat Claude hook with cursor_version must no-op (no double count)
  const c1 = hook.evaluateHook({ agent: 'cursor', event: 'PostToolUse', repoDir: r, payload: { cursor_version: '2026.11.22', tool_use_id: 't-1', tool_input: { file_path: 'src/a.ts' } }, config: customCfg });
  assert.strictEqual(c1.editsSinceCheckpoint, 1);
  const cOverlap = hook.evaluateHook({ agent: 'claude', event: 'PostToolUse', repoDir: r, payload: { cursor_version: '2026.11.22', tool_use_id: 't-1', tool_input: { file_path: 'src/a.ts' } }, config: customCfg });
  assert.strictEqual(cOverlap.shouldNudge, false);
  assert.strictEqual(hook.loadHookState(r)?.editsSinceCheckpoint, 1);

  // 2) Grok handles tool id "g-1"; compat Claude/Cursor hook with GROK_HOOK_EVENT must no-op
  const g1 = hook.evaluateHook({ agent: 'grok', event: 'PostToolUse', repoDir: r, payload: { toolUseId: 'g-1', toolInput: { file_path: 'src/b.ts' } }, config: customCfg, env: { GROK_HOOK_EVENT: 'post_tool_use' } });
  assert.strictEqual(g1.editsSinceCheckpoint, 2);
  const gOverlap = hook.evaluateHook({ agent: 'claude', event: 'PostToolUse', repoDir: r, payload: { tool_use_id: 'g-1', tool_input: { file_path: 'src/b.ts' } }, config: customCfg, env: { GROK_HOOK_EVENT: 'post_tool_use' } });
  assert.strictEqual(gOverlap.shouldNudge, false);
  assert.strictEqual(hook.loadHookState(r)?.editsSinceCheckpoint, 2);

  // 3) Direct duplicate tool_use_id to same agent does not double-increment
  const gDup = hook.evaluateHook({ agent: 'grok', event: 'PostToolUse', repoDir: r, payload: { toolUseId: 'g-1', toolInput: { file_path: 'src/b.ts' } }, config: customCfg, env: { GROK_HOOK_EVENT: 'post_tool_use' } });
  assert.strictEqual(gDup.editsSinceCheckpoint, 2);
});

await test('GTM-1: scanChunk ignores clean-exit prose/code & tailFile/claudePlainFromJsonl drop partial fragments', () => {
  // Short <600-char prose/bullets/backticks mentioning rate limits or HTTP 429 must not trigger on clean exit (0)
  for (const falseLine of [
    '- Handle HTTP 429 Too Many Requests and rate limit exceeded retries cleanly.',
    'The middleware returns `429 Too Many Requests` when rate-limited by upstream.',
    'Testing whether API rate limit handling triggers a false positive.',
  ]) {
    assert.strictEqual(scanChunk(falseLine, cfg.AGENTS.claude, 0), null, `clean exit false positive: ${falseLine}`);
  }
  // Explicit vendor limits still trigger cleanly on exit 0 and non-zero
  assert.ok(scanChunk("You've hit your limit · resets 3pm", cfg.AGENTS.claude, 0)?.matched);
  assert.ok(scanChunk('API Error: 429 rate_limit_error', cfg.AGENTS.claude, 0)?.matched);
  assert.ok(scanChunk('429 too many requests', cfg.AGENTS.claude, 1)?.matched);

  // Truncated non-JSON leading line (from tool_result) is dropped in claudePlainFromJsonl
  const truncatedJsonl = [
    'truncated tool_result quota exceeded line without valid JSON',
    'null',
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'clean assistant reply' } }),
  ].join('\n');
  assert.strictEqual(launch.claudePlainFromJsonl(truncatedJsonl), 'clean assistant reply');

  // tailFile drops partial leading line when file size > maxBytes
  const logFile = path.join(ROOT, 'tail-leading.log');
  fs.writeFileSync(logFile, 'first-line-truncated quota exceeded\nsecond-line-intact\n');
  const tailed = launch.tailFile(logFile, 25);
  assert.strictEqual(tailed, 'second-line-intact\n');
});

await test('GTM-2: KALA_LIVE_ASK=1 suppresses evaluateHook and bin/kala _hook with {} + zero writes', () => {
  const r = path.join(ROOT, 'gtm2-liveask');
  fs.mkdirSync(r, { recursive: true });
  state.saveState(r, state.blankState(r, 'main'));
  const res = hook.evaluateHook({
    agent: 'claude',
    event: 'Stop',
    repoDir: r,
    payload: {},
    env: { KALA_LIVE_ASK: '1' },
  });
  assert.strictEqual(res.shouldNudge, false);
  assert.strictEqual(fs.existsSync(path.join(r, '.kala', '.hook-state.json')), false);

  const cli = spawnSync(
    process.execPath,
    [BIN, '_hook', '--agent', 'claude', '--event', 'Stop'],
    { cwd: r, input: '{"stop_hook_active":false}', encoding: 'utf8', env: { ...process.env, HOME, KALA_HOME: KALA, KALA_LIVE_ASK: '1' } },
  );
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.deepStrictEqual(JSON.parse(cli.stdout.trim()), {});
  assert.strictEqual(fs.existsSync(path.join(r, '.kala', '.hook-state.json')), false);
});

await test('GTM-3: agy metadataOnlyStore flag + non-matching log recover hints --assume-limit', () => {
  assert.strictEqual(cfg.AGENTS.agy.metadataOnlyStore, true);
  assert.strictEqual(cfg.AGENTS.claude.metadataOnlyStore, undefined);
  const r = path.join(ROOT, 'gtm3-recover');
  fs.mkdirSync(r, { recursive: true });
  const st = state.blankState(r, 'main');
  st.owner = 'claude';
  state.saveState(r, st);
  const dir = cfg.claudeProjectDir(r);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ok-session.jsonl'), JSON.stringify({
    type: 'assistant', message: { role: 'assistant', content: 'all done without error' },
  }) + '\n');
  const out = runKala(['recover'], r);
  assert.match(out.stderr, /no limit signature/);
  assert.match(out.stderr, /--assume-limit/);
});

await test('GTM-4: resolveRepoDir finds git root from subdirectory & status reads root state', () => {
  const r = path.join(ROOT, 'gtm4-gitroot');
  const sub = path.join(r, 'apps', 'web');
  fs.mkdirSync(sub, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: r });
  const st = state.blankState(r, 'main');
  st.goal = 'root canonical goal';
  state.saveState(r, st);

  assert.strictEqual(gitmod.resolveRepoDir(sub), fs.realpathSync.native(r));
  const out = runKala(['status'], sub);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.match(out.stdout, /root canonical goal/);
  assert.strictEqual(fs.existsSync(path.join(sub, '.kala')), false);
});

await test('GTM-5: bin/kala prefers src/ over dist/ & hooks.ts rejects symlinked ancestor (.grok)', () => {
  // 1) Source-first bin/kala parity when both src/ and stale dist/ exist
  const shimPkg = path.join(ROOT, 'gtm5-src-first');
  fs.mkdirSync(path.join(shimPkg, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(shimPkg, 'src'), { recursive: true });
  fs.mkdirSync(path.join(shimPkg, 'dist'), { recursive: true });
  fs.copyFileSync(BIN, path.join(shimPkg, 'bin', 'kala'));
  fs.writeFileSync(path.join(shimPkg, 'src', 'index.ts'), "console.log('FROM_SRC');\n");
  fs.writeFileSync(path.join(shimPkg, 'dist', 'index.js'), "console.log('FROM_DIST');\n");

  const withSrc = spawnSync(process.execPath, [path.join(shimPkg, 'bin', 'kala')], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME, KALA_HOME: KALA },
  });
  assert.strictEqual(withSrc.status, 0, withSrc.stderr);
  assert.strictEqual(withSrc.stdout.trim(), 'FROM_SRC');

  fs.rmSync(path.join(shimPkg, 'src'), { recursive: true, force: true });
  const distOnly = spawnSync(process.execPath, [path.join(shimPkg, 'bin', 'kala')], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME, KALA_HOME: KALA },
  });
  assert.strictEqual(distOnly.status, 0, distOnly.stderr);
  assert.strictEqual(distOnly.stdout.trim(), 'FROM_DIST');

  // 2) Symlinked ancestor .grok -> external dir refused on status/install/uninstall
  if (canCreateSymlinks) {
    const rSym = path.join(ROOT, 'gtm5-sym-ancestor');
    const outside = path.join(ROOT, 'gtm5-outside-grok');
    fs.mkdirSync(rSym, { recursive: true });
    fs.mkdirSync(path.join(outside, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'hooks', 'kalaga-checkpoint.json'), '{"keep":true}\n');
    fs.symlinkSync(outside, path.join(rSym, '.grok'));

    const rep = hooks.hooksStatus(rSym);
    assert.ok(rep.grokError && rep.grokError.includes('symlink'), `expected symlink error, got ${rep.grokError}`);
    assert.throws(() => hooks.installHooks(rSym, { agents: ['grok'] }), /symlink/);
    assert.throws(() => hooks.uninstallHooks(rSym, { agents: ['grok'] }), /symlink/);
    assert.strictEqual(fs.readFileSync(path.join(outside, 'hooks', 'kalaga-checkpoint.json'), 'utf8'), '{"keep":true}\n');
  }
});

section('OPS-004: scoped CLI flag parsing & state payload preservation (C1–C5)');
await test('C1–C3: parseCliArgs handles state payloads, -- separator, and flag errors', () => {
  const p1 = parseCliArgs(['state', 'goal', 'fix --quiet']);
  assert.strictEqual(p1.action, 'run');
  assert.deepStrictEqual(p1.positionals, ['state', 'goal', 'fix --quiet']);
  assert.strictEqual(p1.flags.size, 0);

  const p2 = parseCliArgs(['state', 'goal', 'fix', '--quiet', '--force']);
  assert.strictEqual(p2.action, 'run');
  assert.deepStrictEqual(p2.positionals, ['state', 'goal', 'fix', '--quiet', '--force']);
  assert.strictEqual(p2.flags.size, 0);

  const p3 = parseCliArgs(['state', 'next', '--version']);
  assert.strictEqual(p3.action, 'run');
  assert.deepStrictEqual(p3.positionals, ['state', 'next', '--version']);
  assert.strictEqual(p3.flags.size, 0);

  const p4 = parseCliArgs(['state', 'goal', '--', '--quiet']);
  assert.strictEqual(p4.action, 'run');
  assert.deepStrictEqual(p4.positionals, ['state', 'goal', '--quiet']);
  assert.strictEqual(p4.flags.size, 0);

  const p5 = parseCliArgs(['state', 'goal', 'fix', '--', 'crash']);
  assert.strictEqual(p5.action, 'run');
  assert.deepStrictEqual(p5.positionals, ['state', 'goal', 'fix', '--', 'crash']);
  assert.strictEqual(p5.flags.size, 0);

  const p6 = parseCliArgs(['state', '--help']);
  assert.strictEqual(p6.action, 'help');

  const p7 = parseCliArgs(['trust', 'revoke', '--', '--weird-dir']);
  assert.strictEqual(p7.action, 'run');
  assert.deepStrictEqual(p7.positionals, ['trust', 'revoke', '--weird-dir']);
  assert.strictEqual(p7.flags.size, 0);

  assert.strictEqual(parseCliArgs(['--foo']).action, 'error');
  assert.strictEqual(parseCliArgs(['hooks', 'install', '--agents']).action, 'error');
  assert.strictEqual(parseCliArgs(['hooks', 'install', '--agents', '--force']).action, 'error');
});

await test('C4/C5 + OPS-006: unknown commands/flags exit without mutating state; -- separator still works', () => {
  const r = path.join(ROOT, 'ops004-cli-state');
  fs.mkdirSync(r, { recursive: true });
  const blank = state.blankState(r, 'main');
  blank.goal = 'untouched goal';
  state.saveState(r, blank);

  const gone = runKala(['state', 'goal', 'fix', '--quiet', '--assume-limit'], r);
  assert.notStrictEqual(gone.status, 0);
  assert.strictEqual(state.loadState(r)?.goal, 'untouched goal');

  const unknown = runKala(['switch', '--strict-state', 'cursor'], r);
  assert.strictEqual(unknown.status, 2);

  const sep = parseCliArgs(['trust', 'revoke', '--', '--weird-dir']);
  assert.strictEqual(sep.action, 'run');
  assert.deepStrictEqual(sep.positionals, ['trust', 'revoke', '--weird-dir']);
});

section('FEAT-003 v2: handoff state & live-ask hardening (H12–H17)');
await test('H12: shouldSkipLiveAsk checks hooks freshness, edits, thin state, and stale/missing state', () => {
  const r = path.join(ROOT, 'h12-skip');
  fs.mkdirSync(r, { recursive: true });

  const thin = state.blankState(r, 'main');
  state.saveState(r, thin);
  assert.deepStrictEqual(liveask.shouldSkipLiveAsk(r, null), { skip: false, reason: 'thin-state' });
  assert.deepStrictEqual(liveask.shouldSkipLiveAsk(r, thin), { skip: false, reason: 'thin-state' });

  const rich = state.blankState(r, 'main');
  rich.goal = 'implement FEAT-003 v2 hardening cleanly';
  rich.done = ['updated config headless flags'];
  rich.next_step = 'verify tests and e2e suite';
  state.saveState(r, rich);
  const st = fs.lstatSync(cfg.stateFile(r));

  // Missing .hook-state.json -> fallback
  assert.deepStrictEqual(liveask.shouldSkipLiveAsk(r, rich), { skip: false, reason: 'no-hook-state' });

  // Dirty editsSinceCheckpoint >= 1 -> fallback
  hook.saveHookState(r, {
    editsSinceCheckpoint: 1,
    lastNudgeAt: null,
    lastStateMtimeMs: st.mtimeMs,
    lastStateSize: st.size,
  });
  assert.deepStrictEqual(liveask.shouldSkipLiveAsk(r, rich), { skip: false, reason: 'uncheckpointed-edits' });

  // Stale state.yaml relative to hookState.lastStateMtimeMs -> fallback
  hook.saveHookState(r, {
    editsSinceCheckpoint: 0,
    lastNudgeAt: null,
    lastStateMtimeMs: st.mtimeMs + 10_000,
    lastStateSize: st.size,
  });
  assert.deepStrictEqual(liveask.shouldSkipLiveAsk(r, rich), { skip: false, reason: 'stale-state' });

  // Fresh hook checkpoint -> skip
  hook.saveHookState(r, {
    editsSinceCheckpoint: 0,
    lastNudgeAt: null,
    lastStateMtimeMs: st.mtimeMs,
    lastStateSize: st.size,
  });
  assert.deepStrictEqual(liveask.shouldSkipLiveAsk(r, rich), { skip: true, reason: 'checkpointed-by-hooks' });

  // Missing state.yaml -> fallback
  fs.rmSync(cfg.stateFile(r));
  assert.deepStrictEqual(liveask.shouldSkipLiveAsk(r, rich), { skip: false, reason: 'missing-state' });
});

await test('H12: kala switch skips live-ask with stderr notice when hooks already checkpointed', () => {
  const r = path.join(ROOT, 'h12-switch');
  const binDir = path.join(ROOT, 'h12-bin');
  const marker = path.join(ROOT, 'h12-claude-called');
  fs.mkdirSync(r, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  writeStubCmd(
    path.join(binDir, 'claude'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'called'); process.exit(0);\n`,
  );
  writeStubCmd(path.join(binDir, 'grok'), 'process.exit(0);\n');

  const sid = '11111111-1111-4111-8111-111111111111';
  const claudeProj = cfg.claudeProjectDir(r);
  fs.mkdirSync(claudeProj, { recursive: true });
  fs.writeFileSync(path.join(claudeProj, `${sid}.jsonl`), '{}\n');

  const rich = state.blankState(r, 'main');
  rich.owner = 'claude';
  rich.goal = 'implement FEAT-003 v2 hardening cleanly';
  rich.done = ['hook checkpointed state'];
  rich.next_step = 'switch cleanly to grok';
  rich.sessions = { claude: { id: sid, at: new Date().toISOString() } };
  state.saveState(r, rich);
  const st = fs.lstatSync(cfg.stateFile(r));
  hook.saveHookState(r, {
    editsSinceCheckpoint: 0,
    lastNudgeAt: null,
    lastStateMtimeMs: st.mtimeMs,
    lastStateSize: st.size,
  });

  const out = spawnSync(process.execPath, [BIN, 'switch', 'grok'], {
    cwd: r,
    encoding: 'utf8',
    env: { ...process.env, HOME, KALA_HOME: KALA, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
  });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.match(out.stderr, /kalaga: skipping live-ask — \.kala\/state\.yaml already checkpointed by hooks/);
  assert.strictEqual(fs.existsSync(marker), false, 'claude live-ask binary must not be spawned');
  assert.strictEqual(state.loadState(r)?.owner, 'grok');
});

await test('H13/H15: read-only headless flags for all 4 agents, no-edit prompt, and 30s timeout', () => {
  assert.strictEqual(liveask.LIVE_ASK_TIMEOUT_MS, 30_000);
  assert.deepStrictEqual(cfg.AGENTS.cursor.headless, ['--mode', 'ask', '-p', '--output-format', 'text']);
  assert.deepStrictEqual(cfg.AGENTS.agy.headless, ['--mode', 'plan', '--effort', 'low', '--disable-slash-commands', '-p', '--output-format', 'text']);
  assert.deepStrictEqual(cfg.AGENTS.grok.headless, ['--permission-mode', 'plan', '--output-format', 'plain', '--reasoning-effort', 'low', '--max-turns', '1', '-p']);
  assert.deepStrictEqual(cfg.AGENTS.claude.headless, ['--disallowedTools', 'Edit,Write,MultiEdit,Bash', '-p', '--output-format', 'text']);

  const cursorTrusted = liveask.liveAskArgv(cfg.AGENTS.cursor, 'P', 'sid-1', true);
  assert.deepStrictEqual(cursorTrusted, ['--resume', 'sid-1', '--trust', '--mode', 'ask', '-p', '--output-format', 'text', 'P']);
  const cursorUntrusted = liveask.liveAskArgv(cfg.AGENTS.cursor, 'P', 'sid-1', false);
  assert.deepStrictEqual(cursorUntrusted, ['--resume', 'sid-1', '--mode', 'ask', '-p', '--output-format', 'text', 'P']);

  assert.ok(liveask.LIVE_ASK_PROMPT.startsWith('Do NOT edit or write any files (including .kala/state.yaml). Reply on stdout with ONLY a YAML block (no markdown fences)'));
  for (const key of ['goal', 'done', 'next_step', 'notes', 'negative_constraints']) {
    assert.ok(liveask.LIVE_ASK_PROMPT.includes(key), `missing key ${key} in LIVE_ASK_PROMPT`);
  }
});

await test('H14: liveAskAndMerge restores .kala/state.yaml when rogue child mutates or deletes it, preserving sessions UUID', async () => {
  const r = path.join(ROOT, 'h14-restore');
  fs.mkdirSync(r, { recursive: true });
  const cursorUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const init = state.blankState(r, 'main');
  init.owner = 'cursor';
  init.goal = 'build ledgerlite milestone 2';
  init.done = ['milestone 1 complete'];
  init.next_step = 'run milestone 2 verification';
  init.notes = 'critical handoff notes preserved';
  init.sessions = { cursor: { id: cursorUuid, at: '2026-11-27T00:00:00.000Z' } };
  state.saveState(r, init);

  // 1) Rogue child overwrites .kala/state.yaml directly (replacing sessions UUID) and prints prose
  const rogueOverwrite = writeStubCmd(
    path.join(ROOT, 'h14-rogue-overwrite'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(cfg.stateFile(r))}, "goal: corrupted\\nstatus: IN_PROGRESS\\nowner: cursor\\nnotes: wiped\\nsessions:\\n  cursor:\\n    id: milestone-2\\n    at: 2026-11-27T01:00:00.000Z\\n"); console.log("Updated state directly.");\n`,
  );
  const rogueAgent = { ...cfg.AGENTS.cursor, interactive: [rogueOverwrite], headless: [] };

  const errs: string[] = [];
  const origErr = console.error;
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(' ')); };
  try {
    await liveask.liveAskAndMerge(rogueAgent, r, 5000);
  } finally {
    console.error = origErr;
  }

  assert.ok(errs.some((l) => l.includes('live-ask (cursor) modified .kala/state.yaml directly — restored prior state')), errs.join('\n'));
  const restored = state.loadState(r)!;
  assert.strictEqual(restored.goal, 'build ledgerlite milestone 2');
  assert.strictEqual(restored.notes, 'critical handoff notes preserved');
  assert.strictEqual(restored.sessions.cursor?.id, cursorUuid);

  // 2) Rogue child overwrites .kala/state.yaml AND outputs valid YAML patch -> restores first, then merges stdout patch
  const rogueWithStdout = writeStubCmd(
    path.join(ROOT, 'h14-rogue-stdout'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(cfg.stateFile(r))}, "goal: hijacked\\n"); console.log("next_step: start milestone 3");\n`,
  );
  await liveask.liveAskAndMerge({ ...cfg.AGENTS.cursor, interactive: [rogueWithStdout], headless: [] }, r, 5000);
  const afterMerge = state.loadState(r)!;
  assert.strictEqual(afterMerge.goal, 'build ledgerlite milestone 2');
  assert.strictEqual(afterMerge.notes, 'critical handoff notes preserved');
  assert.strictEqual(afterMerge.sessions.cursor?.id, cursorUuid);
  assert.strictEqual(afterMerge.next_step, 'start milestone 3');

  // 3) Rogue child deletes .kala/state.yaml -> restored cleanly
  const rogueDelete = writeStubCmd(
    path.join(ROOT, 'h14-rogue-delete'),
    `import fs from 'node:fs'; fs.rmSync(${JSON.stringify(cfg.stateFile(r))}, { force: true });\n`,
  );
  await liveask.liveAskAndMerge({ ...cfg.AGENTS.cursor, interactive: [rogueDelete], headless: [] }, r, 5000);
  const afterDelete = state.loadState(r)!;
  assert.strictEqual(afterDelete.sessions.cursor?.id, cursorUuid);
  assert.strictEqual(afterDelete.next_step, 'start milestone 3');
});

await test('H16: KALA_LIVE_ASK=1 isolated to runLiveAsk child env and stripped from interactive spawns', async () => {
  const r = path.join(ROOT, 'h16-env');
  fs.mkdirSync(r, { recursive: true });
  const envOut = path.join(ROOT, 'h16-liveask-env.txt');
  const liveStub = writeStubCmd(
    path.join(ROOT, 'h16-live'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(envOut)}, process.env.KALA_LIVE_ASK ?? ''); console.log("next_step: ok");\n`,
  );

  const prevVal = process.env.KALA_LIVE_ASK;
  delete process.env.KALA_LIVE_ASK;
  try {
    const out = await liveask.runLiveAsk({ ...cfg.AGENTS.claude, interactive: [liveStub], headless: [] }, r, 'P', 5000);
    assert.ok(out.includes('next_step: ok'));
    assert.strictEqual(fs.readFileSync(envOut, 'utf8'), '1');
    assert.strictEqual(process.env.KALA_LIVE_ASK, undefined);

    // Interactive runAgent must strip KALA_LIVE_ASK even if present in parent env
    const intOut = path.join(ROOT, 'h16-int-env.txt');
    const intStub = writeStubCmd(
      path.join(ROOT, 'h16-int'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(intOut)}, process.env.KALA_LIVE_ASK ?? 'UNSET'); process.exit(0);\n`,
    );
    process.env.KALA_LIVE_ASK = '1';
    const code = await launch.runAgent({ ...cfg.AGENTS.claude, interactive: [intStub], trustFlags: [], promptPrefix: '' }, r, null, false);
    assert.strictEqual(code, 0);
    assert.strictEqual(fs.readFileSync(intOut, 'utf8'), 'UNSET');
  } finally {
    if (prevVal === undefined) delete process.env.KALA_LIVE_ASK;
    else process.env.KALA_LIVE_ASK = prevVal;
  }
});

await test('init: auto-installs hooks for PATH agents with notification & --no-hooks opt-out', () => {
  const stubDir = path.join(ROOT, 'init-hook-stubs');
  fs.mkdirSync(stubDir, { recursive: true });
  writeStubCmd(path.join(stubDir, 'claude'), 'process.exit(0);\n');

  cfg.clearResolvedCache();
  const gitBin = cfg.resolveExecutable('git');
  const gitDir = gitBin ? path.dirname(gitBin) : '';
  const stubPath = [stubDir, gitDir].filter(Boolean).join(path.delimiter);
  const emptyPath = gitDir;

  // 1) Default `kala init` installs hooks for installed PATH agents and explains uninstall/--no-hooks
  const r1 = path.join(ROOT, 'init-hooks-auto');
  fs.mkdirSync(r1, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r1 });
  const res1 = spawnSync(process.execPath, [BIN, 'init'], {
    cwd: r1, encoding: 'utf8', env: { ...process.env, HOME, USERPROFILE: HOME, KALA_HOME: KALA, PATH: stubPath },
  });
  assert.strictEqual(res1.status, 0, res1.stderr);
  assert.ok(fs.existsSync(path.join(r1, '.kala', 'state.yaml')));
  assert.ok(fs.existsSync(path.join(r1, '.claude', 'settings.local.json')));
  assert.match(res1.stderr, /checkpoint hooks installed for: claude/);
  assert.match(res1.stderr, /kala hooks uninstall/);
  assert.match(res1.stderr, /--no-hooks/);

  // 2) `kala init --no-hooks` creates state without wiring hooks
  const r2 = path.join(ROOT, 'init-hooks-skip');
  fs.mkdirSync(r2, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r2 });
  const res2 = spawnSync(process.execPath, [BIN, 'init', '--no-hooks'], {
    cwd: r2, encoding: 'utf8', env: { ...process.env, HOME, USERPROFILE: HOME, KALA_HOME: KALA, PATH: stubPath },
  });
  assert.strictEqual(res2.status, 0, res2.stderr);
  assert.ok(fs.existsSync(path.join(r2, '.kala', 'state.yaml')));
  assert.strictEqual(fs.existsSync(path.join(r2, '.claude', 'settings.local.json')), false);
  assert.match(res2.stderr, /skipped checkpoint hooks \(--no-hooks\)/);

  // 3) No vendor CLIs on PATH still exits 0 cleanly
  const r3 = path.join(ROOT, 'init-hooks-none');
  fs.mkdirSync(r3, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r3 });
  const res3 = spawnSync(process.execPath, [BIN, 'init'], {
    cwd: r3, encoding: 'utf8', env: { ...process.env, HOME, USERPROFILE: HOME, KALA_HOME: KALA, PATH: emptyPath },
  });
  assert.strictEqual(res3.status, 0, res3.stderr);
  assert.ok(fs.existsSync(path.join(r3, '.kala', 'state.yaml')));
  assert.match(res3.stderr, /no supported agent CLIs on PATH/);

  // 4) Symlinked vendor hook file fails soft without touching symlink target
  if (canCreateSymlinks) {
    const r4 = path.join(ROOT, 'init-hooks-symlink');
    const victim = path.join(ROOT, 'init-hooks-victim.json');
    fs.writeFileSync(victim, '{"untouched":true}\n');
    fs.mkdirSync(path.join(r4, '.claude'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r4 });
    fs.symlinkSync(victim, path.join(r4, '.claude', 'settings.local.json'));
    const res4 = spawnSync(process.execPath, [BIN, 'init'], {
      cwd: r4, encoding: 'utf8', env: { ...process.env, HOME, USERPROFILE: HOME, KALA_HOME: KALA, PATH: stubPath },
    });
    assert.strictEqual(res4.status, 0, res4.stderr);
    assert.ok(fs.existsSync(path.join(r4, '.kala', 'state.yaml')));
    assert.match(res4.stderr, /could not install checkpoint hooks/);
    assert.strictEqual(fs.readFileSync(victim, 'utf8'), '{"untouched":true}\n');
  }
});

section('FEAT-005: OpenAI Codex CLI adapter (launch, resume, ledger, trap, hooks)');
await test('codex: config, resumeArgv, liveAskArgv (headlessResumePrefix), and codexPlainFromJsonl', () => {
  const codex = cfg.AGENTS.codex;
  assert.ok(codex, 'codex agent must exist in AGENTS');
  assert.ok(cfg.AGENT_ORDER.includes('codex'), 'codex must be in AGENT_ORDER');
  assert.deepStrictEqual(codex.interactive, ['codex']);
  assert.deepStrictEqual(codex.trustFlags, []);
  assert.deepStrictEqual(codex.resumeByIdPrefix, ['resume']);
  assert.deepStrictEqual(codex.headless, ['exec', '--sandbox', 'read-only']);
  assert.deepStrictEqual(codex.headlessResumePrefix, ['exec', '--sandbox', 'read-only', 'resume']);

  // Interactive resume: codex resume <sid>
  const sid = '01a22a6e-5082-7e63-8b1d-37fcde91695e';
  assert.deepStrictEqual(launch.resumeArgv(codex, sid), ['resume', sid]);

  // Headless live-ask without session: codex exec --sandbox read-only <prompt>
  assert.deepStrictEqual(liveask.liveAskArgv(codex, 'P'), ['exec', '--sandbox', 'read-only', 'P']);

  // Headless live-ask with session + trust: codex exec --sandbox read-only resume --trust <sid> <prompt>
  assert.deepStrictEqual(
    liveask.liveAskArgv(codex, 'P', sid, true),
    ['exec', '--sandbox', 'read-only', 'resume', '--trust', sid, 'P'],
  );
  assert.deepStrictEqual(launch.resumeArgv(codex, sid), ['resume', sid], 'interactive resume must not inject --trust');
  assert.deepStrictEqual(
    liveask.liveAskArgv(codex, 'P', sid, false),
    ['exec', '--sandbox', 'read-only', 'resume', sid, 'P'],
  );

  // codexPlainFromJsonl skips user/developer/function_call_output, keeps assistant + task_complete errors
  const rolloutRaw = [
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'quota exceeded in user prompt' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'usageLimitExceeded in file read' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Refactored module cleanly.' }] } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: null, error: { message: 'You have hit your usage limit.', codex_error_info: 'usageLimitExceeded' } } }),
  ].join('\n');
  const extracted = launch.codexPlainFromJsonl(rolloutRaw);
  assert.ok(!extracted.includes('user prompt'), 'user prompt must be excluded');
  assert.ok(!extracted.includes('file read'), 'tool output must be excluded');
  assert.ok(extracted.includes('Refactored module cleanly.'));
  assert.ok(extracted.includes('usageLimitExceeded'));
  assert.ok(scanChunk(extracted, codex, 1)?.matched, 'codex limit error must trigger scanChunk');
});

await test('codex: SQLite + rollout JSONL session discovery, fresh token ledger, sessionFresh, and lastSessionText', async () => {
  const r = path.join(ROOT, 'codex-repo');
  const codexDir = path.join(HOME, '.codex');
  const sessDir = path.join(codexDir, 'sessions', '2026', '11', '29');
  fs.mkdirSync(r, { recursive: true });
  fs.mkdirSync(sessDir, { recursive: true });

  const sid = '01a22a6e-5082-7e63-8b1d-37fcde91695e';
  const rolloutFile = path.join(sessDir, `rollout-2026-11-29T22-10-02-${sid}.jsonl`);
  const nowIso = new Date().toISOString();
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = Date.now();

  // Write rollout JSONL with 2 token_usage_record turns (checking cached_input_tokens deduction)
  fs.writeFileSync(
    rolloutFile,
    [
      JSON.stringify({ timestamp: nowIso, ordinal: 0, type: 'session_meta', payload: { session_id: sid, id: sid, cwd: r } }),
      JSON.stringify({
        timestamp: nowIso,
        ordinal: 1,
        type: 'token_usage_record',
        payload: {
          session_id: sid,
          usage: { input_tokens: 50_000, cached_input_tokens: 40_000, cache_write_input_tokens: 2_000, output_tokens: 3_000, total_tokens: 55_000 },
        },
      }),
      JSON.stringify({
        timestamp: nowIso,
        ordinal: 2,
        type: 'event_msg',
        payload: { type: 'task_complete', error: { message: 'Usage limit reached for your plan.', codex_error_info: 'usageLimitExceeded' } },
      }),
    ].join('\n') + '\n',
  );

  // Create state_5.sqlite with threads table
  const { ignoreSqliteExperimentalWarning } = await import(srcUrl('util/sqlitewarn.ts'));
  ignoreSqliteExperimentalWarning();
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = path.join(codexDir, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_at_ms INTEGER,
      cwd TEXT NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.prepare(
    'INSERT INTO threads (id, rollout_path, created_at, updated_at, updated_at_ms, cwd, tokens_used) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(sid, rolloutFile, nowSec, nowSec, nowMs, r, 55_000);
  db.close();

  const hint = await ledger.codexSessionHint(r);
  assert.strictEqual(hint.sid, sid);
  assert.strictEqual(hint.rolloutPath, rolloutFile);

  const led = await ledger.readLedger(r);
  const codexRow = led.find((u) => u.agent === 'codex')!;
  assert.ok(codexRow, 'codex row must be in readLedger');
  assert.strictEqual(codexRow.exact, true);
  // Fresh tokens = (50,000 - 40,000) + 3,000 + 2,000 = 15,000 (not 55,000 raw total)
  assert.strictEqual(codexRow.tokens, 15_000);
  assert.strictEqual(codexRow.sessionHint, sid);

  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.codex, r, { id: sid, at: nowIso }), true);
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.codex, r, { id: '00000000-0000-4000-8000-999999999999', at: nowIso }), false);

  const tailText = await launch.lastSessionText(cfg.AGENTS.codex, r);
  assert.ok(tailText.includes('Usage limit reached'));
  assert.ok(scanChunk(tailText, cfg.AGENTS.codex, 1)?.matched);
});

await test('codex: hooks install/status/uninstall (.codex/hooks.json) and PostToolUse/Stop evaluation', () => {
  const r = path.join(ROOT, 'codex-hooks-repo');
  fs.mkdirSync(r, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r });
  state.saveState(r, state.blankState(r, 'main'));

  const inst = hooks.installHooks(r, { agents: ['codex'] });
  assert.deepStrictEqual(inst.agents, ['codex']);
  // Un-ignored hook file is auto-added to .gitignore (no manual warning now)
  assert.strictEqual(inst.codexGitignoreWarning, false);
  assert.match(fs.readFileSync(path.join(r, '.gitignore'), 'utf8'), /\.codex\/hooks\.json/);
  const hookFile = path.join(r, '.codex', 'hooks.json');
  assert.ok(fs.existsSync(hookFile));

  const parsed = JSON.parse(fs.readFileSync(hookFile, 'utf8'));
  assert.strictEqual(parsed.hooks.PostToolUse.length, 1);
  assert.strictEqual(parsed.hooks.PostToolUse[0].matcher, 'Bash|apply_patch|exec_command|Edit|Write|MultiEdit');
  assert.strictEqual(parsed.hooks.Stop.length, 1);

  const st = hooks.hooksStatus(r);
  assert.strictEqual(st.codexInstalled, true);
  assert.deepStrictEqual(st.codexEvents, ['PostToolUse', 'Stop']);
  assert.strictEqual(st.codexError, null);

  // Self-edit detection for codex exec_command (`cmd`) and apply_patch (`patch`)
  assert.strictEqual(hook.isSelfEdit('codex', 'PostToolUse', { tool_input: { cmd: 'kala state next "step 2"' } }), true);
  assert.strictEqual(hook.isSelfEdit('codex', 'PostToolUse', { tool_input: { patch: '*** Update File: .kala/state.yaml' } }), true);
  assert.strictEqual(hook.isSelfEdit('codex', 'PostToolUse', { tool_input: { cmd: 'npm test' } }), false);

  // Evaluate PostToolUse and Stop output schema for codex
  const customCfg = { enabled: true, edit_threshold: 1, max_age_minutes: 10, cooldown_minutes: 3, timeout_seconds: 5 };
  const evPost = hook.evaluateHook({
    agent: 'codex',
    event: 'PostToolUse',
    repoDir: r,
    payload: { tool_use_id: 'cx-1', tool_input: { cmd: 'npm test' } },
    config: customCfg,
  });
  assert.strictEqual(evPost.shouldNudge, true);
  const postOut = hook.formatVendorOutput('codex', 'PostToolUse', evPost) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.strictEqual(postOut.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.ok(postOut.hookSpecificOutput.additionalContext.includes('[kalaga]'));

  const evStop = hook.evaluateHook({
    agent: 'codex',
    event: 'Stop',
    repoDir: r,
    payload: { stop_hook_active: false },
    config: customCfg,
  });
  assert.strictEqual(evStop.shouldNudge, true);
  const stopOut = hook.formatVendorOutput('codex', 'Stop', evStop);
  assert.strictEqual(stopOut.decision, 'block');

  const evStopReentry = hook.evaluateHook({
    agent: 'codex',
    event: 'Stop',
    repoDir: r,
    payload: { stop_hook_active: true },
    config: customCfg,
  });
  assert.strictEqual(evStopReentry.shouldNudge, false);

  const uninst = hooks.uninstallHooks(r, { agents: ['codex'] });
  assert.deepStrictEqual(uninst.removed, ['codex']);
  assert.strictEqual(fs.existsSync(hookFile), false, 'empty .codex/hooks.json removed on uninstall');
});

section('FEAT-011: Pi Coding Agent adapter (harness, measured usage, checkpoint extension)');

await test('pi: registry, argv shape, and read-only headless flags', () => {
  const pi = cfg.AGENTS.pi;
  assert.ok(pi, 'pi agent must exist in AGENTS');
  assert.ok(cfg.AGENT_ORDER.includes('pi'), 'pi must be in AGENT_ORDER');
  assert.deepStrictEqual(pi.interactive, ['pi']);
  assert.deepStrictEqual(pi.resumeByIdPrefix, ['--session']);
  assert.deepStrictEqual(pi.headless, ['--print', '--no-session', '--tools', 'read,grep,find,ls']);
  assert.deepStrictEqual(pi.headlessResumePrefix, ['--print', '--tools', 'read,grep,find,ls']);

  const sid = '01a27d63-873d-70e9-b425-eef0144dccd3';
  assert.deepStrictEqual(launch.resumeArgv(pi, sid), ['--session', sid]);
  assert.deepStrictEqual(
    liveask.liveAskArgv(pi, 'P', sid, true),
    ['--print', '--tools', 'read,grep,find,ls', '--approve', sid, 'P'],
  );
  assert.deepStrictEqual(liveask.liveAskArgv(pi, 'P'), ['--print', '--no-session', '--tools', 'read,grep,find,ls', 'P']);
});

await test('pi: narrow limit patterns — benign harness chatter must not force a handoff', () => {
  const pi = cfg.AGENTS.pi;
  // Benign: pi auto-retries and auto-compacts, and says so with limit-ish words.
  assert.ok(!scanChunk('Hugging Face rate limit reached; retry in 5s', pi, 1)?.matched);
  assert.ok(!scanChunk('Compacting context after rate limit reached upstream', pi, 1)?.matched);
  assert.ok(!scanChunk('exceeded request buffer limit while retrying upstream', pi, 1)?.matched);
  // Terminal: provider quota/billing errors.
  assert.ok(scanChunk('HTTP 429: insufficient_quota', pi, 1)?.matched);
  assert.ok(scanChunk('You exceeded your current quota, please check your plan', pi, 1)?.matched);
  assert.ok(scanChunk('billing_hard_limit_reached', pi, 1)?.matched);
  // The shared list WOULD have fired on the benign line — that is the point.
  assert.ok(scanChunk('Hugging Face rate limit reached; retry in 5s', cfg.AGENTS.claude, 1)?.matched);
});

await test('pi: PI_BIN / KALA_PI_BIN resolve pi when it is not on PATH', () => {
  const before = { pi: process.env.PI_BIN, kala: process.env.KALA_PI_BIN, path: process.env.PATH };
  try {
    delete process.env.PI_BIN;
    delete process.env.KALA_PI_BIN;
    // nvm-scoped pi is invisible when the shell never sourced nvm — that is the
    // case the override exists for. PATH lookup still wins when pi is present.
    process.env.PATH = '';
    cfg.clearResolvedCache(); // resolution is cached per-process by design
    const fake = process.execPath;
    process.env.PI_BIN = fake;
    assert.strictEqual(cfg.resolveExecutable('pi'), fake);
    process.env.PI_BIN = '/no/such/pi-xyz';
    process.env.KALA_PI_BIN = fake;
    assert.strictEqual(cfg.resolveExecutable('pi'), fake, 'KALA_PI_BIN wins over a broken PI_BIN');
    delete process.env.PI_BIN;
    delete process.env.KALA_PI_BIN;
    cfg.clearResolvedCache();
    assert.strictEqual(cfg.resolveExecutable('pi'), null, 'no override and no PATH hit → not installed');
    assert.strictEqual(cfg.piBinOverride(), null);
  } finally {
    if (before.pi === undefined) delete process.env.PI_BIN; else process.env.PI_BIN = before.pi;
    if (before.kala === undefined) delete process.env.KALA_PI_BIN; else process.env.KALA_PI_BIN = before.kala;
    if (before.path === undefined) delete process.env.PATH; else process.env.PATH = before.path;
  }
});

await test('pi: session discovery by header cwd, token math, compaction count, real context window', async () => {
  const agentDir = path.join(ROOT, 'pi-agent');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = await import(srcUrl('adapters/pi.ts'));
  try {
    const repo = path.join(ROOT, 'pi-repo');
    fs.mkdirSync(repo, { recursive: true });
    const encoded = `--${path.resolve(repo).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
    const sessDir = path.join(agentDir, 'sessions', encoded);
    fs.mkdirSync(sessDir, { recursive: true });

    const sid = '01a27d63-873d-70e9-b425-eef0144dccd3';
    const now = new Date();
    const old = new Date(Date.now() - 6 * 60 * 60 * 1000); // outside the 5h window
    const file = path.join(sessDir, `2026-12-16T05-46-44-414Z_${sid}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: sid, timestamp: now.toISOString(), cwd: repo }),
      JSON.stringify({ type: 'model_change', provider: 'ai-server', modelId: 'qwen4-quick' }),
      JSON.stringify({ type: 'message', timestamp: now.toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'insufficient_quota — ignore me' }] } }),
      JSON.stringify({ type: 'message', timestamp: now.toISOString(), message: { role: 'toolResult', content: [{ type: 'text', text: 'quota_exceeded in file contents' }] } }),
      JSON.stringify({ type: 'message', timestamp: now.toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Refactored the ledger module.' }], usage: { input: 1000, output: 200, cacheRead: 50_000, cacheWrite: 300, totalTokens: 51_500 } } }),
      JSON.stringify({ type: 'message', timestamp: old.toISOString(), message: { role: 'assistant', content: [], usage: { input: 999_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 999_000 } } }),
      JSON.stringify({ type: 'compaction', fromId: 'x', timestamp: now.toISOString() }),
      JSON.stringify({ type: 'compaction', fromId: 'y', timestamp: now.toISOString() }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');

    // A session for another repo must never be counted, and a session whose
    // directory name does not match the encoding is still found via its header.
    const otherDir = path.join(agentDir, 'sessions', '--tmp-other--');
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, 'other.jsonl'),
      JSON.stringify({ type: 'session', version: 3, id: 'other', timestamp: now.toISOString(), cwd: '/tmp/other' }) + '\n');
    const misnamed = path.join(agentDir, 'sessions', '--not-the-encoding--');
    fs.mkdirSync(misnamed, { recursive: true });
    fs.writeFileSync(path.join(misnamed, 'misnamed.jsonl'),
      JSON.stringify({ type: 'session', version: 3, id: 'misnamed', timestamp: now.toISOString(), cwd: repo }) + '\n');
    // Deterministic ordering: the session with usage is the newest one.
    const older = new Date(Date.now() - 2000);
    fs.utimesSync(path.join(misnamed, 'misnamed.jsonl'), older, older);
    fs.utimesSync(path.join(otherDir, 'other.jsonl'), older, older);

    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
      providers: { 'ai-server': { models: [{ id: 'qwen4-quick', contextWindow: 131_072 }] } },
    }));

    const hit = pi.piSessionFiles(repo);
    assert.strictEqual(hit.files.length, 2, 'two sessions belong to this repo');
    assert.ok(hit.files.some((f) => f.endsWith(`_${sid}.jsonl`)));
    assert.ok(!hit.files.some((f) => f.includes('other.jsonl')), 'another repo\'s session must not be counted');

    const m = pi.piUsage(repo);
    assert.strictEqual(m.tokens, 1500, 'input+output+cacheWrite only — cacheRead and totalTokens are not fresh work');
    assert.strictEqual(m.sessions, 2);
    assert.strictEqual(m.compactions, 2);
    assert.strictEqual(m.model, 'ai-server/qwen4-quick');
    assert.strictEqual(m.contextWindow, 131_072, 'real context window comes from pi\'s own catalog');
    assert.strictEqual(m.sessionHint, sid);

    const snap = await pi.piAdapter.usage(repo);
    assert.strictEqual(snap.sessions, 2);
    assert.strictEqual(snap.compactions, 2);
    assert.strictEqual(snap.contextWindow, 131_072);

    const text = await pi.piAdapter.lastSessionText(repo);
    assert.ok(text.includes('Refactored the ledger module.'), 'assistant prose is kept');
    assert.ok(!text.includes('ignore me'), 'user prompt must be excluded');
    assert.ok(!text.includes('file contents'), 'tool result must be excluded');
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

await test('pi: no catalog → no context figure, never a guess; settings default model is used', async () => {
  const agentDir = path.join(ROOT, 'pi-agent-nocatalog');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = await import(srcUrl('adapters/pi.ts'));
  try {
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'byo', defaultModel: 'my-model' }));
    assert.strictEqual(pi.piContextWindowFor('byo', 'my-model', agentDir), null, 'uncataloged model has no window — print nothing');
    const active = pi.piActiveModel(null, agentDir);
    assert.strictEqual(active.model, 'byo/my-model');
    assert.strictEqual(active.contextWindow, null);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
  }
});

await test('pi: checkpoint extension install/status/uninstall (no policy in the shim)', () => {
  const r = path.join(ROOT, 'pi-hooks-repo');
  fs.mkdirSync(r, { recursive: true });
  const rel = hooks.PI_EXTENSION_REL;
  const file = path.join(r, rel);

  const res = hooks.installHooks(r, { agents: ['pi'], kalaBin: '/bin/true' });
  assert.deepStrictEqual(res.agents, ['pi']);
  assert.ok(fs.existsSync(file), 'extension written to .pi/extensions/kalaga-checkpoint-hook/index.js');
  const src = fs.readFileSync(file, 'utf8');
  assert.ok(src.includes('Managed by kalaga'), 'uninstall guard marker present');
  // Zero policy: thresholds, cooldowns and counts live in kalaga, not the shim.
  assert.ok(!/threshold|cooldown|max_age/i.test(src), 'shim must carry no staleness policy');
  assert.ok(src.includes('custom_message') && src.includes('session_before_compact'), 'checkpoint hooks pi to the compaction boundary');
  assert.ok(src.includes('continue: true'), 'nudge is injected at a boundary pi can act on');

  const st = hooks.hooksStatus(r);
  assert.strictEqual(st.piInstalled, true);
  assert.deepStrictEqual(st.piEvents, ['PostToolUse', 'Stop', 'PreCompact']);
  assert.ok(hooks.PI_TRUST_HINT.includes('trusted'), 'install must surface the trust requirement');

  // A user extension that happens to sit at the same path is never removed.
  const mine = path.join(ROOT, 'pi-hooks-user');
  fs.mkdirSync(path.join(mine, '.pi', 'extensions', 'kalaga-checkpoint-hook'), { recursive: true });
  const userFile = path.join(mine, '.pi', 'extensions', 'kalaga-checkpoint-hook', 'index.js');
  fs.writeFileSync(userFile, 'export default function mine(pi) { /* user-owned */ }\n');
  assert.deepStrictEqual(hooks.uninstallHooks(mine, { agents: ['pi'] }).removed, []);
  assert.ok(fs.existsSync(userFile), 'user extension untouched');

  assert.deepStrictEqual(hooks.uninstallHooks(r, { agents: ['pi'] }).removed, ['pi']);
  assert.strictEqual(fs.existsSync(file), false);
});

section('FEAT-012: measured usage ledger (no invented ceiling)');

await test('FEAT-012: AgentUsage carries measurements, not a ceiling or a remainder', async () => {
  const router = await import(srcUrl('router.ts'));
  assert.strictEqual('isFresh' in router, false, 'the freshness verdict is gone');
  const u = {
    agent: 'pi', installed: true, tokens: 900_000, exact: true,
    sessions: 3, compactions: 3, contextWindow: 131_072, model: 'ai-server/qwen4-quick',
    lastUsed: Date.now() - 3_600_000, sessionHint: null,
  };
  assert.strictEqual('ceiling' in u, false);
  assert.strictEqual('remaining' in u, false);

  const idle = { ...u, agent: 'claude', lastUsed: null };
  const recs = router.rankTakers([u, idle], null, null);
  // Tokens are not a prediction of headroom: the idle agent wins on recency.
  assert.strictEqual(recs[0].agent, 'claude');
  assert.ok(recs.every((r) => !/headroom|left|low/.test(r.reason)), 'no headroom language in reasons');
  assert.deepStrictEqual(router.rankTakers([u, idle], 'pi', 'pi').map((r) => r.agent), ['claude']);
  assert.strictEqual(router.rankTakers([u, idle], null, 'claude')[0].agent, 'claude');
});

await test('FEAT-012: crust handoff state is detected without reading the archive', () => {
  const r = path.join(ROOT, 'pi-crust-repo');
  fs.mkdirSync(path.join(r, '.pi'), { recursive: true });
  assert.deepStrictEqual(state.externalStateFiles(r), []);
  fs.writeFileSync(path.join(r, '.pi', '.crust-auto-state.yaml'), 'goal: secret-ish\n');
  assert.deepStrictEqual(state.externalStateFiles(r), ['.pi/.crust-auto-state.yaml']);
});

section('FEAT-014: summary + direction-change pause (agent-facing, never a kalaga block)');

await test('FEAT-014: summary round-trips through state and is optional', () => {
  const r = path.join(ROOT, 'f014-roundtrip');
  fs.mkdirSync(r, { recursive: true });
  const s = state.blankState(r, 'main');
  assert.strictEqual(s.summary, '', 'a fresh state has no summary — nothing is required from the previous session');
  state.saveState(r, s);
  assert.strictEqual(state.loadState(r)?.summary, '', 'empty summary survives the round trip');

  s.summary = 'Landed the pi adapter; 134 tests green.';
  state.saveState(r, s);
  assert.strictEqual(state.loadState(r)?.summary, s.summary);
  const raw = fs.readFileSync(path.join(r, '.kala', 'state.yaml'), 'utf8');
  assert.ok(/\nsummary: /m.test(raw), 'summary is a real key in the file');
});

await test('FEAT-014: the contract rides in the state file header', () => {
  const r = path.join(ROOT, 'f014-header');
  fs.mkdirSync(r, { recursive: true });
  const s = state.blankState(r, 'main');
  s.goal = 'ship the relay';
  state.saveState(r, s);
  const raw = fs.readFileSync(path.join(r, '.kala', 'state.yaml'), 'utf8');
  assert.ok(/^# Contract: /m.test(raw), 'header states what the reader owes');
  assert.ok(raw.includes(state.STATE_CONTRACT), 'the header IS the contract sentence');
  assert.ok(/^# Contract: /m.test(raw), 'and it is a header comment, so a CLI reading only the file sees it');
  // A CLI that opens only this file, with no kalaga inject, still sees the order.
  assert.ok(raw.includes(state.STATE_CONTRACT));
});

await test('FEAT-014: standing orders ask for a summary and name the pause', async () => {
  const p = await import(srcUrl('prompt.ts'));
  assert.ok(/summary/.test(p.STANDING_ORDERS), 'standing orders ask for summary');
  assert.ok(/pause/.test(p.STANDING_ORDERS) && /approval/.test(p.STANDING_ORDERS), 'standing orders name the pause');
});

await test('FEAT-014: inject shows the summary when present, omits it when blank', () => {
  const r = path.join(ROOT, 'f014-inject');
  fs.mkdirSync(r, { recursive: true });
  const s = state.blankState(r, 'main');
  s.goal = 'ship the relay';
  s.next_step = 'wire the picker';
  const blank = handoffInject(s, false, 'grok');
  assert.ok(!/Summary \(/.test(blank), 'no summary line when there is nothing to summarize');

  s.summary = 'Landed the adapter; tests green.\x1b[31mred\x1b[0m';
  const withSum = handoffInject(s, false, 'grok');
  assert.ok(/Summary \(what grok did\): /.test(withSum), 'summary names who wrote it');
  assert.ok(!withSum.includes('\x1b['), 'summary is sanitized like every other field');
  assert.ok(!/Summary/.test(handoffInject({ ...s, summary: '   ' }, false, 'grok')), 'whitespace-only summary is omitted');
});

await test('FEAT-014: summaryHint is capped and sanitized', async () => {
  const p = await import(srcUrl('prompt.ts'));
  assert.strictEqual(p.summaryHint(null), null);
  assert.strictEqual(p.summaryHint({ summary: '  ' }), null, 'blank summary prints nothing');
  const long = p.summaryHint({ summary: 'x'.repeat(900) });
  assert.ok(long && long.length <= 'summary: '.length + 201, 'hint is capped');
  assert.ok(!long!.includes('\x1b'), 'hint is sanitized');
});

await test('FEAT-014: live-ask can author the summary, capped and sanitized', async () => {
  const patch = liveask.parseLiveAskYaml('goal: ship it\nsummary: landed the ledger\nnext_step: publish');
  assert.strictEqual(patch.summary, 'landed the ledger');
  assert.ok(/summary/.test(liveask.LIVE_ASK_PROMPT), 'the live-ask prompt asks for summary');
  const capped = liveask.sanitizeLiveAskPatch({ summary: 'y'.repeat(900) });
  assert.ok((capped.summary ?? '').length <= 400, `summary is capped (${capped.summary?.length})`);
  assert.ok(capped.summary!.endsWith('…'), 'an over-long summary is truncated, not dropped');
});

await test('FEAT-014: the stale-state nudge asks for a summary and stays under the template cap', () => {
  const text = hook.buildNudgeText(7);
  assert.ok(/summary/.test(text), 'nudge asks for the summary');
  assert.ok(/Pause for the user's approval/.test(text), 'nudge repeats the pause');
  assert.ok(text.length < 250, `nudge stays small (${text.length})`);
});

await test('FEAT-014: one sentence in the state file tells the agent to ask', async () => {
  const p = await import(srcUrl('prompt.ts'));
  const c = state.STATE_CONTRACT;
  assert.ok(/Summarize what you did/.test(c), 'summarize');
  assert.ok(/show next_step to the user/.test(c), 'show the next step');
  assert.ok(/approval or an override/.test(c), 'approval or override');
  assert.ok(/type their own next step/.test(c), 'the override is free text, not Yes/No');
  assert.ok(/pause and ask before acting/.test(c), 'mid-task direction change');
  // One sentence, reused — the file and the inject cannot disagree.
  assert.ok(p.STANDING_ORDERS.includes(c), 'the standing orders carry the same sentence');
  assert.ok(handoffInject({ ...state.blankState(ROOT, 'main'), next_step: 'wire the picker' }, false, 'grok')
    .includes(c), 'the inject carries the same sentence');
});

await test('kala run: doRun resolves trust before runAgent', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'index.ts'), 'utf8');
  const m = src.match(/async function doRun\(agentKey: string\): Promise<void> \{([\s\S]*?)^\}/m);
  assert.ok(m, 'doRun present');
  assert.match(m[1], /const trust = await resolveTrust\(agent\)/, 'resolveTrust before launch');
  assert.ok(m[1].indexOf('resolveTrust') < m[1].indexOf('runAgent'), 'trust before runAgent');
});

await test('FEAT-014: kalaga renders no approval prompt of its own', () => {
  // The taker has a real UI; a half-drawn question on kalaga's stderr is
  // neither readable nor answerable. Nothing in src may print one.
  const src = fs.readFileSync(path.join(REPO, 'src', 'index.ts'), 'utf8');
  assert.ok(!/approve the next step/.test(src), 'no kalaga-side approval prompt');
  assert.ok(!/proceed\?\s*\[Enter/.test(src), 'no kalaga-side proceed prompt');
  assert.ok(!fs.readdirSync(path.join(REPO, 'src')).some((f) => /steer|gate/.test(f)), 'no steer/gate module');
});

await test('FEAT-014: a state with no summary does not block a handoff (the question is not a gate)', () => {
  const repo = path.join(ROOT, 'f014-nogate');
  const binDir = path.join(ROOT, 'f014-bin');
  const ownerMarker = path.join(ROOT, 'f014-called');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeStubCmd(path.join(binDir, 'claude'), 'process.exit(0);\n');
  // grok is the taker, so grok is the binary that must be reached.
  writeStubCmd(path.join(binDir, 'grok'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(ownerMarker)}, 'called'); process.exit(0);\n`);
  const s = state.blankState(repo, 'main');
  s.goal = 'ship the relay';
  s.owner = 'claude';
  s.next_step = 'wire the picker';
  state.saveState(repo, s);
  const res = runKala(['switch', 'grok'], repo, { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` });
  assert.strictEqual(res.status ?? 1, 0, `switch must not be blocked by a missing summary: ${res.stderr}`);
  assert.ok(!/refus|not switched|not approved/i.test(res.stderr), `no gate language: ${res.stderr}`);
  assert.ok(!/approve the next step|proceed\? \[Enter/.test(res.stderr), `kalaga asked nothing: ${res.stderr}`);
  assert.strictEqual(state.loadState(repo)?.owner, 'grok', 'owner still moves');
  assert.ok(fs.existsSync(ownerMarker), 'the taker still launched');
});

section('pty_drive prompt detectors');
await test('pty_drive pattern regression (trust / grok / pi / codex)', () => {
  const py = path.join(HERE, 'e2e', 'test_pty_drive_patterns.py');
  const out = spawnSync('python3', [py], { encoding: 'utf8' });
  assert.strictEqual(out.status ?? 1, 0, out.stderr || out.stdout);
});

section('Grok 2.x agent-host adapter + legacy fallback');

await test('grok: agent-host session discovery, usage.json fresh tokens, sessionFresh, and cursorDiskKV assistant extraction', async () => {
  const repo = path.join(ROOT, 'grok2-repo');
  const otherRepo = path.join(ROOT, 'grok2-other');
  const ahRoot = path.join(HOME, '.grok', 'agent-host', 'sessions');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const olderMs = nowMs - 60_000;
  const olderIso = new Date(olderMs).toISOString();
  const oldIso = new Date(nowMs - 8 * 24 * 60 * 60 * 1000).toISOString();

  const newestSid = '11111111-1111-4111-8111-111111111111';
  const olderSid = '22222222-2222-4222-8222-222222222222';
  const archivedSid = '33333333-3333-4333-8333-333333333333';
  const otherSid = '44444444-4444-4444-8444-444444444444';

  const { ignoreSqliteExperimentalWarning } = await import(srcUrl('util/sqlitewarn.ts'));
  ignoreSqliteExperimentalWarning();
  const { DatabaseSync } = await import('node:sqlite');

  // Newest active session for repo
  const newestDir = path.join(ahRoot, newestSid);
  fs.mkdirSync(newestDir, { recursive: true });
  fs.writeFileSync(path.join(newestDir, 'meta.json'), JSON.stringify({
    schemaVersion: 1,
    sessionId: newestSid,
    createdAtMs: nowMs - 120_000,
    updatedAtMs: nowMs,
    isArchived: false,
    workspacePaths: [repo],
  }));
  // Fresh tokens = totalTokens (100_000) - cachedReadTokens (80_000) = 20_000
  fs.writeFileSync(path.join(newestDir, 'usage.json'), JSON.stringify({
    sessionId: newestSid,
    updatedAt: nowIso,
    session: { inputTokens: 95_000, outputTokens: 5_000, cachedReadTokens: 80_000, totalTokens: 100_000 },
  }));
  const db = new DatabaseSync(path.join(newestDir, 'session.sqlite'));
  db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  const ins = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');
  ins.run('agentKv:blob:1', Buffer.from([0x0a, 0x02, 0xff, 0x00])); // binary protobuf-like blob
  ins.run('agentKv:blob:2', Buffer.from(JSON.stringify({ role: 'user', content: 'rate limit exceeded in user prompt' })));
  ins.run('agentKv:blob:3', Buffer.from(JSON.stringify({ role: 'tool', content: 'too many requests in tool output' })));
  ins.run('agentKv:blob:4', Buffer.from(JSON.stringify({
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'quota exhausted in reasoning' },
      { type: 'tool-call', toolName: 'Shell', args: { command: 'echo rate limit reached' } },
    ],
  })));
  ins.run('agentKv:blob:5', Buffer.from(JSON.stringify({
    role: 'assistant',
    content: [{ type: 'text', text: 'Usage limit reached for your plan.' }],
  })));
  ins.run('agentKv:blob:6', Buffer.from(JSON.stringify({
    error: { message: 'Explicit error detail' },
  })));
  db.close();

  // Second active session for repo without updatedAtMs (falls back to grok-last-active-at)
  const olderDir = path.join(ahRoot, olderSid);
  fs.mkdirSync(olderDir, { recursive: true });
  fs.writeFileSync(path.join(olderDir, 'meta.json'), JSON.stringify({
    schemaVersion: 1,
    sessionId: olderSid,
    createdAtMs: olderMs - 60_000,
    isArchived: false,
    workspacePaths: [`${repo}/`],
  }));
  fs.writeFileSync(path.join(olderDir, 'grok-last-active-at'), `${olderIso}\n`);
  // Fresh tokens = 50_000 - 40_000 = 10_000
  fs.writeFileSync(path.join(olderDir, 'usage.json'), JSON.stringify({
    sessionId: olderSid,
    updatedAt: olderIso,
    turns: [{ endedAt: olderIso, inputTokens: 48_000, outputTokens: 2_000, cachedReadTokens: 40_000, totalTokens: 50_000 }],
  }));

  // Archived session (must be ignored)
  const archivedDir = path.join(ahRoot, archivedSid);
  fs.mkdirSync(archivedDir, { recursive: true });
  fs.writeFileSync(path.join(archivedDir, 'meta.json'), JSON.stringify({
    sessionId: archivedSid,
    updatedAtMs: nowMs + 10_000,
    isArchived: true,
    workspacePaths: [repo],
  }));

  // Session for a different repo (must be ignored)
  const otherDir = path.join(ahRoot, otherSid);
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'meta.json'), JSON.stringify({
    sessionId: otherSid,
    updatedAtMs: nowMs + 20_000,
    isArchived: false,
    workspacePaths: [otherRepo],
  }));

  const hint = await ledger.grokSessionHint(repo);
  assert.strictEqual(hint.sid, newestSid);
  assert.strictEqual(hint.lastUsed, nowMs);

  const led = await ledger.readLedger(repo);
  const grokRow = led.find((u) => u.agent === 'grok')!;
  assert.ok(grokRow, 'grok row must be present');
  assert.strictEqual(grokRow.exact, true);
  assert.strictEqual(grokRow.sessions, 2);
  assert.strictEqual(grokRow.tokens, 30_000);
  assert.strictEqual(grokRow.sessionHint, newestSid);

  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.grok, repo, { id: newestSid, at: nowIso }), true);
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.grok, repo, { id: archivedSid, at: nowIso }), false);
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.grok, repo, { id: '99999999-9999-4999-8999-999999999999', at: nowIso }), false);
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.grok, repo, { id: newestSid, at: oldIso }), false);

  const text = await launch.lastSessionText(cfg.AGENTS.grok, repo);
  assert.ok(text.includes('Usage limit reached for your plan.'), 'assistant text extracted');
  assert.ok(text.includes('Explicit error detail'), 'error object message extracted');
  assert.ok(!text.includes('user prompt'), 'user message skipped');
  assert.ok(!text.includes('tool output'), 'tool message skipped');
  assert.ok(!text.includes('in reasoning'), 'reasoning block skipped');
  assert.ok(!text.includes('echo rate limit'), 'tool-call block skipped');
  assert.ok(scanChunk(text, cfg.AGENTS.grok, 1)?.matched, 'assistant limit text triggers scanChunk');
});

await test('grok: legacy session_search.sqlite fallback works with fixed sqlitewarn import', async () => {
  const repo = path.join(ROOT, 'grok1-repo');
  const legacyDir = path.join(HOME, '.grok', 'sessions');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });

  const sid = '55555555-5555-4555-8555-555555555555';
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();

  const { ignoreSqliteExperimentalWarning } = await import(srcUrl('util/sqlitewarn.ts'));
  ignoreSqliteExperimentalWarning();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(legacyDir, 'session_search.sqlite'));
  db.exec('CREATE TABLE session_docs (session_id TEXT, cwd TEXT, updated_at INTEGER, content TEXT)');
  db.prepare('INSERT INTO session_docs (session_id, cwd, updated_at, content) VALUES (?, ?, ?, ?)')
    .run(sid, repo, nowSec, 'legacy session tail line');
  db.close();

  const hint = await ledger.grokSessionHint(repo);
  assert.strictEqual(hint.sid, sid);
  assert.strictEqual(hint.lastUsed, nowSec * 1000);
  assert.strictEqual(await launch.sessionFresh(cfg.AGENTS.grok, repo, { id: sid, at: nowIso }), true);
  assert.strictEqual(await launch.lastSessionText(cfg.AGENTS.grok, repo), 'legacy session tail line');
});

section('New-repo auto-hooks & hook location / silent-failure warnings');

await test('kala run: auto-installs hooks on a new repo, respects --no-hooks, and leaves opted-out existing repos alone', () => {
  const stubDir = path.join(ROOT, 'autorun-hook-stubs');
  fs.mkdirSync(stubDir, { recursive: true });
  writeStubCmd(path.join(stubDir, 'claude'), 'process.exit(0);\n');
  const gitBin = cfg.resolveExecutable('git');
  const gitDir = gitBin ? path.dirname(gitBin) : '';
  const stubPath = [stubDir, gitDir].filter(Boolean).join(path.delimiter);
  const env = { ...process.env, HOME, USERPROFILE: HOME, KALA_HOME: KALA, PATH: stubPath };

  // 1) New repo (no .kala/state.yaml): `kala run claude` creates state, .gitignore, and hooks
  const r1 = path.join(ROOT, 'autorun-new');
  fs.mkdirSync(r1, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r1 });
  const res1 = spawnSync(process.execPath, [BIN, 'run', 'claude'], { cwd: r1, encoding: 'utf8', env });
  assert.strictEqual(res1.status, 0, res1.stderr);
  assert.ok(fs.existsSync(path.join(r1, '.kala', 'state.yaml')));
  assert.match(fs.readFileSync(path.join(r1, '.gitignore'), 'utf8'), /\.kala\//);
  assert.ok(fs.existsSync(path.join(r1, '.claude', 'settings.local.json')));
  assert.match(res1.stderr, /checkpoint hooks installed for: claude/);

  // 2) New repo with `--no-hooks`: creates state without wiring hooks
  const r2 = path.join(ROOT, 'autorun-nohooks');
  fs.mkdirSync(r2, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r2 });
  const res2 = spawnSync(process.execPath, [BIN, 'run', 'claude', '--no-hooks'], { cwd: r2, encoding: 'utf8', env });
  assert.strictEqual(res2.status, 0, res2.stderr);
  assert.ok(fs.existsSync(path.join(r2, '.kala', 'state.yaml')));
  assert.strictEqual(fs.existsSync(path.join(r2, '.claude', 'settings.local.json')), false);
  assert.match(res2.stderr, /skipped checkpoint hooks \(--no-hooks\)/);

  // 3) Existing repo with no hooks (user opted out via --no-hooks or uninstall): do NOT reinstall
  const res3 = spawnSync(process.execPath, [BIN, 'run', 'claude'], { cwd: r2, encoding: 'utf8', env });
  assert.strictEqual(res3.status, 0, res3.stderr);
  assert.strictEqual(fs.existsSync(path.join(r2, '.claude', 'settings.local.json')), false);
});

await test('verifyInstalledHooks: flags missing_bin, legacy_path, untrusted, and cli_not_loaded', () => {
  const r = path.join(ROOT, 'verify-hooks-repo');
  fs.mkdirSync(r, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: r });

  // 1) missing_bin when embedded kala path no longer exists
  const goneBin = path.join(ROOT, 'does-not-exist-kala');
  hooks.installHooks(r, { agents: ['claude', 'grok'], kalaBin: goneBin });
  const wMissing = hooks.verifyInstalledHooks(r, hooks.hooksStatus(r), { runCliProbe: false });
  assert.ok(wMissing.some((w) => w.agent === 'claude' && w.code === 'missing_bin'), `expected claude missing_bin: ${JSON.stringify(wMissing)}`);
  assert.ok(wMissing.some((w) => w.agent === 'grok' && w.code === 'missing_bin'), `expected grok missing_bin: ${JSON.stringify(wMissing)}`);

  // 2) legacy_path for orphaned Kalaga hooks at old/wrong paths
  fs.writeFileSync(path.join(r, '.grok', 'hooks.json'), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ command: 'kala _hook --agent grok' }] }] } }));
  fs.mkdirSync(path.join(r, '.pi', 'extensions', 'kalaga-checkpoint'), { recursive: true });
  fs.writeFileSync(path.join(r, '.pi', 'extensions', 'kalaga-checkpoint', 'index.js'), '// Managed by kalaga\n');
  const wLegacy = hooks.verifyInstalledHooks(r, hooks.hooksStatus(r), { runCliProbe: false });
  assert.ok(wLegacy.some((w) => w.agent === 'grok' && w.code === 'legacy_path'), `expected grok legacy_path: ${JSON.stringify(wLegacy)}`);
  assert.ok(wLegacy.some((w) => w.agent === 'pi' && w.code === 'legacy_path'), `expected pi legacy_path: ${JSON.stringify(wLegacy)}`);

  // 3) Grok live inspect probe: cli_not_loaded, untrusted, and clean pass
  const probeDir = path.join(ROOT, 'grok-inspect-stub');
  fs.mkdirSync(probeDir, { recursive: true });
  const origPath = process.env.PATH ?? '';
  const gitBin = cfg.resolveExecutable('git');
  const gitDir = gitBin ? path.dirname(gitBin) : '';
  const probePath = [probeDir, gitDir].filter(Boolean).join(path.delimiter);
  const runProbe = (payload: Record<string, unknown>) => {
    writeStubCmd(
      path.join(probeDir, 'grok'),
      `if (process.argv[2] === 'inspect') { process.stdout.write(${JSON.stringify(JSON.stringify(payload))}); process.exit(0); }\nprocess.exit(0);\n`,
    );
    cfg.clearResolvedCache();
    process.env.PATH = probePath;
    try {
      return hooks.verifyInstalledHooks(r, hooks.hooksStatus(r), { runCliProbe: true });
    } finally {
      process.env.PATH = origPath;
      cfg.clearResolvedCache();
    }
  };

  const wNotLoaded = runProbe({ projectTrusted: true, hooks: [] });
  assert.ok(wNotLoaded.some((w) => w.agent === 'grok' && w.code === 'cli_not_loaded'), `expected cli_not_loaded: ${JSON.stringify(wNotLoaded)}`);

  const cliSt = spawnSync(process.execPath, [BIN, 'hooks', 'status'], {
    cwd: r, encoding: 'utf8', env: { ...process.env, HOME, USERPROFILE: HOME, KALA_HOME: KALA, PATH: probePath },
  });
  assert.strictEqual(cliSt.status, 0, cliSt.stderr);
  assert.match(cliSt.stdout, /warning \[grok\]:.*did not load/);

  const wUntrusted = runProbe({ projectTrusted: false, hooks: [] });
  assert.ok(wUntrusted.some((w) => w.agent === 'grok' && w.code === 'untrusted'), `expected untrusted: ${JSON.stringify(wUntrusted)}`);

  const wLoaded = runProbe({
    projectTrusted: true,
    hooks: [{ event: 'post_tool_use', target: BIN, source: { type: 'project', path: path.join(r, '.grok', 'hooks') } }],
  });
  assert.ok(!wLoaded.some((w) => w.agent === 'grok' && (w.code === 'cli_not_loaded' || w.code === 'untrusted')), `unexpected grok CLI warning: ${JSON.stringify(wLoaded)}`);
});

await test('hook lastFiredBy (incl. pi) and post-session silent-hook warning', () => {
  // 1) pi is accepted by parseHookArgs and records lastFiredBy + handles PreCompact
  assert.deepStrictEqual(hook.parseHookArgs(['--agent', 'pi', '--event', 'PostToolUse']), { agent: 'pi', event: 'PostToolUse' });
  const rPi = path.join(ROOT, 'hook-fired-pi');
  fs.mkdirSync(rPi, { recursive: true });
  state.saveState(rPi, state.blankState(rPi, 'main'));
  const t0 = Date.now();
  hook.evaluateHook({ agent: 'pi', event: 'PostToolUse', repoDir: rPi, payload: { toolName: 'edit' }, nowMs: t0 });
  const loaded = hook.loadHookState(rPi);
  assert.strictEqual(loaded?.editsSinceCheckpoint, 1);
  assert.ok(loaded?.lastFiredBy?.pi, 'lastFiredBy.pi must be recorded');
  const pc = hook.evaluateHook({ agent: 'pi', event: 'PreCompact', repoDir: rPi, payload: {}, nowMs: t0 + 1000 });
  assert.strictEqual(pc.shouldNudge, true, 'PreCompact must nudge when edits are pending');

  // 2) Post-session warning when hook is installed, repo changed, and hook never fired
  const stubDir = path.join(ROOT, 'silent-hook-stubs');
  fs.mkdirSync(stubDir, { recursive: true });
  const gitBin = cfg.resolveExecutable('git');
  const gitDir = gitBin ? path.dirname(gitBin) : '';
  const stubPath = [stubDir, gitDir].filter(Boolean).join(path.delimiter);
  const env = { ...process.env, HOME, USERPROFILE: HOME, KALA_HOME: KALA, PATH: stubPath };

  const rSilent = path.join(ROOT, 'silent-hook-repo');
  fs.mkdirSync(rSilent, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: rSilent });
  state.saveState(rSilent, state.blankState(rSilent, 'main'));
  hooks.installHooks(rSilent, { agents: ['claude'], kalaBin: BIN });
  writeStubCmd(
    path.join(stubDir, 'claude'),
    `import('node:fs').then((fs) => { fs.writeFileSync('edited.txt', 'hello\\n'); process.exit(0); });\n`,
  );
  const resSilent = spawnSync(process.execPath, [BIN, 'run', 'claude'], { cwd: rSilent, encoding: 'utf8', env });
  assert.strictEqual(resSilent.status, 0, resSilent.stderr);
  assert.match(resSilent.stderr, /claude hook \(\.claude\/settings\.local\.json\) is installed but did not fire during this session/);

  // 3) No warning when the session fires _hook before exiting
  const rFired = path.join(ROOT, 'fired-hook-repo');
  fs.mkdirSync(rFired, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: rFired });
  state.saveState(rFired, state.blankState(rFired, 'main'));
  hooks.installHooks(rFired, { agents: ['claude'], kalaBin: BIN });
  writeStubCmd(
    path.join(stubDir, 'claude'),
    `Promise.all([import('node:fs'), import('node:child_process')]).then(([fs, cp]) => { fs.writeFileSync('edited.txt', 'hello\\n'); cp.execFileSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(BIN)}, '_hook', '--agent', 'claude', '--event', 'PostToolUse'], { input: JSON.stringify({ cwd: process.cwd(), tool_input: { file_path: 'edited.txt' } }), stdio: ['pipe', 'ignore', 'ignore'] }); process.exit(0); });\n`,
  );
  const resFired = spawnSync(process.execPath, [BIN, 'run', 'claude'], { cwd: rFired, encoding: 'utf8', env });
  assert.strictEqual(resFired.status, 0, resFired.stderr);
  assert.ok(!/did not fire during this session/.test(resFired.stderr), `unexpected silent-hook warning: ${resFired.stderr}`);
});

console.log(`\n${fail ? `\x1b[31m${fail} failed\x1b[0m, ` : ''}${pass} passed`);
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
