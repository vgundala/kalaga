# FEAT-010 — Auto-Manage `.gitignore`

| Field | Value |
|-------|-------|
| **ID** | FEAT-010 |
| **Version** | v1 |
| **Status** | `done` (`CERT-012` pass) |
| **Date** | 2026-12-01 |
| **Owner** | Technical lead |
| **Depends on** | ARCH-001 v1; SEC-001 v1; FEAT-004 v3 |
| **Amends** | FEAT-004 K13 / K23 / K24 “warn if not gitignored” → auto-create/append first; warn only when update is impossible |
| **Dependencies** | Node.js ≥ 22.18 stdlib only |

---

## 1. Intent

Machine-local Kalaga paths (`.kala/`, vendor hook configs) must not be committed. FEAT-004 only **warned** when those paths were unignored. Operators still forgot to edit `.gitignore`.

**Outcome:** `ensureGitignored` creates or appends the needed patterns automatically on `kala init` and `kala hooks install`. Warn only when `.gitignore` is a symlink or unwritable.

---

## 2. In / out of scope

**In:**

- `ensureGitignored(repoDir, patterns)` in `src/state/git.ts`.
- `kala init` ensures `.kala/`.
- Hook installers ensure their machine-local hook path (`.agents/hooks.json`, `.cursor/hooks.json`, `.grok/hooks/kalaga-checkpoint.json`, `.codex/hooks.json`).
- Stderr notice when created or appended; warning when `none`.

**Out:**

- Modifying `.git/info/exclude` instead of `.gitignore`.
- Removing user patterns.
- Force-rewriting a symlinked `.gitignore`.

---

## 3. Requirements

| ID | Requirement |
|----|-------------|
| G1 | `ensureGitignored(repoDir, patterns)` returns `'created' \| 'appended' \| 'ok' \| 'none'`. Creates `.gitignore` with a kalaga header when absent; appends only missing patterns otherwise; returns `'ok'` when already ignored (line match or `git check-ignore`); returns `'none'` for symlink / non-file / write failure — never throws. |
| G2 | `kala init` calls `ensureGitignored(repoDir, ['.kala/'])` and prints created/appended notices on stderr. |
| G3 | Hook install path uses `ensureHookGitignored` (wraps `ensureGitignored`): on created/appended, log `kalaga: added <path> to .gitignore`; only emit the legacy “not gitignored” warning when the helper returns `'none'` and the path is still unignored. |
| G4 | `tests/run.ts` asserts init/hooks install create or append `.gitignore` entries for `.kala/` and hook paths (including Codex). |

---

## 4. Touch map

| File | Scope |
|------|-------|
| `src/state/git.ts` | `ensureGitignored` |
| `src/hooks.ts` | `ensureHookGitignored` on install |
| `src/index.ts` | `doInit` `.kala/` ensure |
| `tests/run.ts` | G2–G4 coverage |
| `README.md` | Documents auto-gitignore on init/hooks |

**Pass criteria:** `npm test` green for G1–G4; CERT-012 matrix `met`.
