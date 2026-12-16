# FEAT-012 — Measured Usage Ledger (no invented ceiling)

| Field | Value |
|-------|-------|
| **ID** | FEAT-012 |
| **Version** | v1 |
| **Status** | `draft` |
| **Date** | 2026-12-16 |
| **Owner** | Technical lead |
| **Depends on** | ARCH-001 v1; ARCH-002 v1; FEAT-003 v2; FEAT-011 v1 |
| **Dependencies** | Node.js ≥ 22.18 stdlib only |
| **Amends** | ARCH-001 v1 §"fixed builtin ceilings"; FEAT-005 C1 (`ceiling`); SEC-001 M2 (ceiling config key) |

---

## 1. Intent

Kalaga exists for **continuity when a CLI hits its limit** — an event that arrives
irrespective of how many tokens are left, and which no budget estimate can
predict. `kala status` currently prints `tokens/ceiling` and `remaining left`,
where the ceiling is a fixed builtin guess (250k for all five agents). That number
is not the vendor's balance, it does not forecast a limit hit, and for a BYO
harness like Pi it is meaningless — one Pi install can run a 32k, 128k, or 384k
model.

**Outcome:** Drop the invented ceiling and the headroom gate. Report what was
actually measured — tokens used and how many sessions — as information, and let
the **limit-hit signal**, not a budget estimate, drive handoff.

---

## 2. In / out of scope

**In:**

- Per-agent measured token totals in `kala status`.
- Per-agent session counts discovered from each vendor's local store.
- Removal of `ceiling` / `remaining` from `AgentUsage`, status output, and the picker.
- A replacement signal for the router's "can this agent take over" question.

**Out:**

- Context-window derivation from vendor model catalogs (rejected: it measures a
  context limit, not usage, and Pi auto-compacts near it).
- Account-wide or web/mobile usage. Nothing here claims to be the vendor's balance.
- Per-provider breakdown for Pi.

---

## 3. Requirements

| ID | Requirement |
|----|-------------|
| U1 | `AgentUsage` carries `tokens`, `sessions`, `lastUsed`, `sessionHint`, `exact`, `installed`. `ceiling` and `remaining` are gone from the type, the ledger, and every adapter. |
| U2 | `tokens` is measured, not estimated, for agents whose store records usage (Claude, Codex, Grok, Pi). Cursor stays `exact: false` and is labelled `[est.]`. agy stays at 0 tokens with a session id when present. |
| U3 | `sessions` is the count of session records discovered for **this repo** from that vendor's store: Pi `.jsonl` files in the encoded cwd dir, Claude project `.jsonl` files, Codex `threads` rows / rollout files, Grok sqlite rows, Cursor chat-meta dirs, agy conversation entries. Discovery is capped and best-effort; a count of `?` is honest, a guess is not. |
| U4 | Status prints measured tokens and the session count per agent, plus `[logged]` / `[est.]`. It no longer prints a ceiling or a "left" figure. |
| U5 | `rankTakers` carries **no headroom term**. Ranking is (owns the handoff state) → (least recently used) → (installed). An agent is demoted only on a **confirmed** limit hit in its own recent transcript, never on an estimate of remaining budget. |
| U6 | `WARN_THRESHOLD`, `isFresh`, and the `⚠` / `low` markers are deleted. `kala status` renders no freshness verdict; token totals and session counts are informational. |
| U7 | The limit hit stays the trigger, detected where it is today (exit trap + transcript signature). This spec adds no prediction — Kalaga does not guess that a limit is coming, and no requirement may reintroduce a quota forecast. |
| U8 | Existing tests that assert `ceiling` / `remaining` / `isFresh` are rewritten against U1–U7; no test keeps asserting the old shape. |
| U9 | README, `--help`, CHANGELOG, and ROADMAP stop describing headroom/remaining and describe measured usage, session counts, and limit-hit continuity instead. |

---

## 4. Touch map

| File | Scope |
|------|-------|
| `src/ledger.ts` | `AgentUsage` shape; session counts per adapter |
| `src/adapters/*.ts` | drop `ceiling`; add `countSessions(repoDir)` |
| `src/adapters/types.ts` | `VendorAdapter.countSessions` |
| `src/router.ts` | U5 ranking; drop `isFresh` headroom gate |
| `src/config.ts` | drop `ceiling`, `WARN_THRESHOLD` |
| `src/picker.ts` | render measured usage |
| `src/index.ts` | status output |
| `tests/run.ts` | U7 |
| `README.md`, `CHANGELOG.md`, `ROADMAP.md` | U8 |

**Pass:** U1–U9 met, `npm test` green, `kala status` shows no ceiling and no
freshness verdict.

**Not a pass:** a ceiling kept internally but hidden from the user while the
picker still ranks on it — that is the invented number, just undiscoverable. Also
not a pass: any ranking term that estimates remaining budget.

---

## 5. Open decisions

Both are now cosmetic — tokens no longer gate anything, so the choice affects only
what the user reads:

- **Token window:** rolling 5-hour window (today's convention), current session,
  or repo-lifetime totals? U2/U3 assume *window* tokens plus a *lifetime* session count.
- **Session count scope:** all discovered sessions for the repo, or sessions
  touched in the last N days?

## 6. Related, not here

**Cross-CLI context portability.** "Keep the context intact even after a switch"
is not the same feature as this spec: today a same-vendor resume restores the real
transcript (`--session <id>`), but a switch to a *different* CLI carries only
`.kala/state.yaml` plus a text tail. Porting conversation context across vendors —
and across model personalities within Pi — is a separate product decision and is
captured as a FEAT-013 candidate, not a requirement of U1–U9.