# OPS-006 — CLI Surface Prune

| Field | Value |
|-------|-------|
| **ID** | OPS-006 |
| **Version** | v1 |
| **Status** | `done` (`CERT-013` pass) |
| **Date** | 2026-12-01 |
| **Owner** | Technical lead |
| **Depends on** | ARCH-001 v1; FEAT-001 v1; FEAT-003 v2; FEAT-004 v3; OPS-004 v1 |
| **Supersedes (CLI surface)** | Public `kala why`, `kala agents`, `kala state`, `--strict-state` (FEAT-003 H5 / OPS-004 C4 references amended) |
| **Dependencies** | Node.js ≥ 22.18 stdlib only |

---

## 1. Intent

Kalaga is an **orchestrator / extractor**. It does not define the user’s project; the active coding CLI does. The public CLI must stay limited to launch, handoff, bootstrap, inspect, hooks, and trust — nothing that makes Kalaga a second place to author goals or duplicate what `status` / the picker already answer.

**Outcome:** Remove redundant and product-misaligned commands/flags; rewrite standing orders and blank-goal copy so they never push `kala state` or human goal-setting through Kalaga.

---

## 2. In / out of scope

**In:**

- Remove public `kala state` (JSON dump and field setters).
- Confirm removal of `kala why`, `kala agents`, `--strict-state` (already deleted in tree; certify as intentional).
- Rewrite `STANDING_ORDERS`, cold-start stderr, and blank `goal` placeholder so they do not mention `kala state goal`.
- Update README, `--help`, `package.json` scripts, FEAT-003 / OPS-004 stale flag text, tests that invoked `kala state`.

**Out:**

- Folding `hooks status` into `kala status` (soft / later).
- Removing `kala trust` or `--assume-limit` / `--force` / `--no-hooks` / `--agents`.
- `kala run --goal` / cold-start goal capture (rejected product direction).
- `kala init --wire-docs`.

---

## 3. Certified public surface

| Keep | Role |
|------|------|
| bare `kala`, `run`, `switch`, `resume`, `recover` | Launch / handoff / same-agent resume / outside-kala trap |
| `init`, `status` | Bootstrap + headroom / handoff summary |
| `hooks install\|status\|uninstall` | Continuous extract channel |
| `trust` (+ `revoke` / `--all`) | Path-trust grants for vendor flags |
| `-v` / `--version` / `help` | Meta |
| `--assume-limit`, `--force`, `--no-hooks`, `--agents` | Real seams |
| `_hook` + `--agent` / `--event` | Internal only (hidden from help) |

| Remove | Why |
|--------|-----|
| `kala state` | Authors project memory via Kalaga; contradicts extractor model |
| `kala why` | Picker already ranks |
| `kala agents` | `status` already lists roster + headroom |
| `--strict-state` | Thin-state warning is enough |

---

## 4. Requirements

| ID | Requirement |
|----|-------------|
| P1 | `kala state` is not a public command: `main` has no `case 'state'`; `--help` and README omit it; invoking `kala state …` exits non-zero with usage/unknown guidance (or help), and does not mutate `.kala/state.yaml`. |
| P2 | `kala why`, `kala agents`, and `--strict-state` remain absent. Unknown flags (including `--strict-state`) exit `2`. Thin-state paths warn only. |
| P3 | `STANDING_ORDERS` and cold-start / fresh-session stderr instruct the agent to maintain `.kala/state.yaml` from **session work** and never tell humans or agents to set goals via `kala state …`. |
| P4 | `blankState().goal` placeholder does not recommend `kala state goal`; it reflects that the coding CLI owns the goal and Kalaga extracts. |
| P5 | `package.json` has no `why` script pointing at a removed command. README “CLI surface” table matches §3. FEAT-003 / OPS-004 docs note `--strict-state` / `kala state` superseded by OPS-006. |
| P6 | `tests/run.ts` covers P1–P2 and drops or rewrites tests that required `kala state` setters as the primary contract (hook `isSelfEdit` may still treat literal `kala state` strings in tool input as self-edits for back-compat with older agent habits). |

---

## 5. Touch map

| File | Scope |
|------|-------|
| `src/index.ts` | Remove `doState` / `case 'state'`; help text; cold-start stderr |
| `src/prompt.ts` | `STANDING_ORDERS` |
| `src/state/state.ts` | Blank goal placeholder |
| `tests/run.ts` | P1–P2 / prune regressions |
| `README.md` | Commands + surface table |
| `package.json` | Drop `why` script |
| `docs/specs/FEAT-003-*.md`, `OPS-004-*.md` | Stale-flag amendments |

**Pass criteria:** `npm test` green for P1–P6; CERT-013 matrix `met`.
