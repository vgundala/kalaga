# FEAT-009 — External State Detect, Absorb & Steer

| Field | Value |
|-------|-------|
| **ID** | FEAT-009 |
| **Version** | v1 |
| **Status** | `done` (`CERT-011` pass) |
| **Date** | 2026-12-01 |
| **Owner** | Technical lead |
| **Depends on** | ARCH-001 v1; SEC-001 v1; FEAT-003 v2; FEAT-004 v3 |
| **Dependencies** | Node.js ≥ 22.18 stdlib only |

---

## 1. Intent

Kalaga is an **orchestrator / extractor**. Goals and progress originate in the active coding CLI; hooks and live-ask continuously extract them into `.kala/state.yaml`. Some repos already keep a parallel session-state file (often named from standing orders in `CLAUDE.md` / `AGENTS.md`, commonly `.session_state.yaml`).

**Outcome:** At repo scope only, Kalaga detects those external state files, best-effort absorbs fresher semantic fields into `.kala/state.yaml`, and steers the next CLI to treat `.kala/state.yaml` as authoritative — without blocking agent spawn or defining the user’s project goal.

---

## 2. In / out of scope

**In:**

- Repo-relative instruction-file scan (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`, `.claude/CLAUDE.md`, `.claude/CLAUDE.local.md`, `.cursor/rules`) for root-level `*.yaml|yml|json` names matching `/state|session|handoff/i`.
- Fallback detect of `.session_state.yaml` / `.session_state.json` even when no instruction file names them.
- Freshness-aware absorb of `goal` / `next_step` / `notes` / `done` / `negative_constraints` into `.kala/state.yaml`.
- Inject + stderr steering that `.kala/state.yaml` wins; stop maintaining the external file.
- Rename public identifiers from `foreign*` → `external*`.
- Non-blocking absorb: never delay `runAgent`; fail-soft (caps, no throw).

**Out:**

- Scanning home / global instruction files (`~/.claude/CLAUDE.md`, etc.).
- Background polling while an agent owns the TTY (hooks own continuous extract).
- `kala init --wire-docs`.
- Deleting or rewriting the external state file.

---

## 3. Product rules

1. Kalaga does **not** author the project goal. Blank / thin `.kala/state.yaml` is filled by CLI session extract (hooks / live-ask) and by absorb from external files when present.
2. Continuous in-session updates remain **hook-driven**; live-ask remains a handoff-seam fallback.
3. Absorb is housekeeping: size-capped, never throws into the user project loop, never sits on the `runAgent` critical path.

---

## 4. Requirements

| ID | Requirement |
|----|-------------|
| E1 | `externalStateFiles(repoDir)` returns only existing **repo-root** external state filenames discovered via instruction scan + `.session_state.yaml|.json` fallback. Ignores path-qualified refs (e.g. `.kala/state.yaml`). Caps each instruction read at 512 KiB. |
| E2 | `mergeExternalState(repoDir)` best-effort parses handoff-shaped YAML/JSON from those files (skip symlink / >1 MiB / unreadable). Merge rules: blank/placeholder kala fields ← freshest external; non-blank ← external only if newer `updated`/mtime; `done` / `negative_constraints` ← union capped; never patch `status`, `owner`, `branch`, `modified_files`, `sessions`. Returns `null` when nothing to merge. |
| E3 | Absorb runs only at **non-launch** seams: `kala init` (notice + optional absorb into new/existing state), post-exit / `refreshState` / handoff preparation **after** the previous agent has exited and **before** building the next inject — never immediately before `runAgent` in a way that blocks spawn beyond cheap already-completed disk work kicked off earlier. Fail-soft: errors swallowed; stderr notice only. |
| E4 | When external files exist, handoff inject includes `externalStateInjectLine(files)` stating `.kala/state.yaml` is authoritative; copy any still-missing fields once; maintain only `.kala/`. `kala init` prints `externalStateNotice`. |
| E5 | Public API / tests / stderr use `external*` names (no `foreignState*` exports). `tests/run.ts` covers detect, no false positives on `config.yaml`, merge freshness, and inject steering. |

---

## 5. Touch map

| File | Scope |
|------|-------|
| `src/state/state.ts` | Detect + merge (`external*`) |
| `src/prompt.ts` | `externalStateInjectLine` |
| `src/index.ts` | Seams: init / refreshState / inject wiring; no launch-blocking absorb |
| `tests/run.ts` | External-state tests |
| `CLAUDE.md` / `AGENTS.md` | Dogfood: `.kala/state.yaml` only |

**Pass criteria:** `npm test` green for E1–E5; CERT-011 matrix `met`.
