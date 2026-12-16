# FEAT-012 — Measured Usage Ledger (no invented ceiling)

| Field | Value |
|-------|-------|
| **ID** | FEAT-012 |
| **Version** | v1 |
| **Status** | `implemented` (v1 amendment 2026-12-16: U10–U11 added, §2 bullet split) |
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
actually measured — tokens used, session count, compaction count, and the **real**
context window of the model the session is running — as information, and let the
**limit-hit signal**, not a budget estimate, drive handoff.

> **Amendment (2026-12-16).** An earlier revision of this spec recorded that
> "real context size per model" was rejected by the user. That was never decided:
> the request was overwritten by a later redirect, and the rejection was written
> into §2 and into `.kala/state.yaml` `negative_constraints` as if the user had
> made it. The correction is the §2 bullet split below — a context *window* is
> real information about the model; a *ceiling* or *remaining* derived from it
> would be an invented budget, and that part stays rejected.

---

## 2. In / out of scope

**In:**

- Per-agent measured token totals in `kala status`.
- Per-agent session counts discovered from each vendor's local store.
- Per-agent compaction counts (U11).
- Removal of `ceiling` / `remaining` from `AgentUsage`, status output, and the picker.
- A replacement signal for the router's "can this agent take over" question.
- **Real context window of the session's active model** (U10) — read from the
  vendor's own local catalog (Pi: `models.json` / `models-store.json`), display only.

**Out:**

- Any **ceiling**, `remaining`, headroom, or freshness verdict derived from a
  context window. A window is a model property, not a balance; deriving a budget
  from it is the invented number again, and Pi auto-compacts long before it.
- Context figures for agents with no local model catalog (agy, Grok, Claude, Codex):
  hardcoding one would be a guess, so nothing is printed for them.
- Account-wide or web/mobile usage. Nothing here claims to be the vendor's balance.
- Per-provider breakdown for Pi.

---

## 3. Requirements

| ID | Requirement |
|----|-------------|
| U1 | `AgentUsage` carries `tokens`, `sessions`, `lastUsed`, `sessionHint`, `exact`, `installed`. `ceiling` and `remaining` are gone from the type, the ledger, and every adapter. |
| U2 | `tokens` is measured, not estimated, for agents whose store records usage (Claude, Codex, Grok, Pi). Cursor stays `exact: false` and is labelled `[est.]`. agy stays at 0 tokens with a session id when present. |
| U3 | `sessions` is the count of session records discovered for **this repo** from that vendor's store: Pi `.jsonl` files in the encoded cwd dir, Claude project `.jsonl` files, Codex `threads` rows / rollout files, Grok sqlite rows, Cursor chat-meta dirs, agy conversation entries. Discovery is capped and best-effort; a count of `?` is honest, a guess is not. |
| U4 | Status prints measured tokens · session count · compaction count · `[ctx] <real window>` per agent, plus `[logged]` / `[est.]` and the active model. It no longer prints a ceiling or a "left" figure. |
| U5 | `rankTakers` carries **no headroom term**. Ranking is (owns the handoff state) → (least recently used) → (installed). An agent is demoted only on a **confirmed** limit hit in its own recent transcript, never on an estimate of remaining budget. |
| U6 | `WARN_THRESHOLD`, `isFresh`, and the `⚠` / `low` markers are deleted. `kala status` renders no freshness verdict; token totals and session counts are informational. |
| U7 | The limit hit stays the trigger, detected where it is today (exit trap + transcript signature). This spec adds no prediction — Kalaga does not guess that a limit is coming, and no requirement may reintroduce a quota forecast. |
| U8 | Existing tests that assert `ceiling` / `remaining` / `isFresh` are rewritten against U1–U7; no test keeps asserting the old shape. |
| U9 | README, `--help`, CHANGELOG, and ROADMAP stop describing headroom/remaining and describe measured usage, session counts, and limit-hit continuity instead. |
| U10 | The context window is resolved from the session's **active** model: Pi reads `~/.pi/agent/models.json`, then `models-store.json`, then `settings.json` `defaultProvider`/`defaultModel`, honouring `PI_CODING_AGENT_DIR`. No catalog entry → no figure, never a guess. The figure is display-only and may not gate ranking (ARCH-001 stays v1). |
| U11 | `compactions` counts `{"type":"compaction"}` entries across the repo's Pi session files, under a bounded byte budget; when the budget runs out the count is reported as unknown, not guessed. Crust handoff count only if a non-secret source exists — archive bodies are never read. |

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

**Pass:** U1–U11 met, `npm test` green, `kala status` shows no ceiling and no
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