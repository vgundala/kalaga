// Git facts for the handoff state. Best-effort: if we're not in a git repo,
// return nulls and let the state degrade gracefully.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Resolve the canonical repo root (git top-level if inside a worktree, else cwd),
 *  normalized with realpathSync so subdirectory/symlink calls share .kala/state.yaml. */
export function resolveRepoDir(cwd: string = process.cwd()): string {
  let target = path.resolve(cwd);
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim();
    if (top) target = path.resolve(cwd, top);
  } catch { /* outside git repo or git unavailable */ }
  try {
    return fs.realpathSync.native(target);
  } catch {
    try { return fs.realpathSync(target); } catch { return target; }
  }
}

/** `git check-ignore -q` exits 0 with empty stdout when a path is ignored.
 *  The shared `git()` helper treats empty stdout as null, so it cannot
 *  answer this question. */
function pathIsCheckIgnored(repoDir: string, rel: string): boolean {
  try {
    execFileSync('git', ['-C', repoDir, 'check-ignore', '-q', rel], {
      stdio: 'ignore', timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

function git(repoDir: string, args: string[]): string | null {
  try {
    // Trailing newlines only. Leading spaces are porcelain status columns
    // (" M path"), and trim() would eat column 0.
    const out = execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/[\r\n]+$/, '');
    return out.length ? out : null;
  } catch {
    return null;
  }
}

/** Current HEAD commit SHA, or null on an unborn/non-git repo. */
export function headRev(repoDir: string): string | null {
  return git(repoDir, ['rev-parse', 'HEAD']);
}

/** Branch name. 0-commit repos still have a symbolic HEAD. Detached HEAD
 *  is `detached@<short-sha>`. */
export function currentBranch(repoDir: string): string | null {
  const sym = git(repoDir, ['symbolic-ref', '--short', 'HEAD']);
  if (sym) return sym;
  const sha = git(repoDir, ['rev-parse', '--short', 'HEAD']);
  if (sha && sha !== 'HEAD') return `detached@${sha}`;
  return null;
}

/** Parse `git status --porcelain=v1 -z`. Rename/copy entries are two
 *  NUL-separated paths; the first is the destination. */
export function parsePorcelainZ(raw: string): string[] {
  const files: string[] = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const pathName = entry.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') {
      if (pathName) files.push(pathName);
      i++; // original path follows
    } else if (pathName) {
      files.push(pathName);
    }
  }
  return files;
}

export function modifiedFiles(repoDir: string): string[] {
  const raw = git(repoDir, ['status', '--porcelain=v1', '-z']);
  if (!raw) return [];
  return parsePorcelainZ(raw);
}

/** Make sure `patterns` are gitignored. Creates `.gitignore` when absent
 *  (pre-`git init` it is absorbed into the repo later), appends missing
 *  entries otherwise. Never touches a symlinked `.gitignore`. Returns
 *  'created' | 'appended' | 'ok' | 'none' (none = could not update). */
export function ensureGitignored(repoDir: string, patterns: string[]): 'created' | 'appended' | 'ok' | 'none' {
  const giPath = path.join(repoDir, '.gitignore');
  let existing = '';
  try {
    const st = fs.lstatSync(giPath);
    if (st.isSymbolicLink() || !st.isFile()) return 'none';
    existing = fs.readFileSync(giPath, 'utf8');
  } catch { /* no .gitignore yet */ }
  const have = new Set(existing.split('\n').map((l) => l.trim()).filter(Boolean));
  const isRepo = git(repoDir, ['rev-parse', '--is-inside-work-tree']) === 'true';
  const missing = patterns.filter((p) => {
    if (have.has(p)) return false;
    if (isRepo && pathIsCheckIgnored(repoDir, p)) return false;
    return true;
  });
  if (!missing.length) return 'ok';
  const header = existing ? '' : '# kalaga: machine-local state + checkpoint hooks\n';
  const sep = existing && !existing.endsWith('\n') ? '\n' : (existing ? '' : '');
  try {
    fs.writeFileSync(giPath, header + existing + sep + missing.join('\n') + '\n', { mode: 0o644 });
    return existing ? 'appended' : 'created';
  } catch {
    return 'none';
  }
}

/** A one-line "where things stand" derived from git, used to seed the state
 *  when no agent has written anything yet. */
export function gitSummary(repoDir: string): string {
  const branch = currentBranch(repoDir);
  const files = modifiedFiles(repoDir);
  if (!branch && !files.length) return '';
  const parts: string[] = [];
  if (branch) parts.push(`branch ${branch}`);
  if (files.length) parts.push(`${files.length} uncommitted file${files.length > 1 ? 's' : ''}`);
  return parts.join(', ');
}
