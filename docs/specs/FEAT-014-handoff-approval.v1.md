# FEAT-014 — Handoff Approval Question + Direction-Change Pause

| Field | Value |
|-------|-------|
| **ID** | FEAT-014 |
| **Version** | v1 |
| **Status** | `implemented` |
| **Date** | 2026-12-16 |
| **Owner** | Technical lead |
| **Depends on** | ARCH-001 v1; FEAT-003 v2 (handoff state protocol); FEAT-004 v3 (checkpointing hooks) |
| **Dependencies** | Node.js ≥ 22.18 stdlib only |
| **Amends** | FEAT-003 v2 §"standing orders" (field list); FEAT-004 v3 K8 (nudge template) |

---

## 1. Intent

A taker reading `.kala/state.yaml` and **plowing through with the recorded
`next_step` is the right behaviour** — that is the whole point of the handoff.
What was missing is the one moment where the user can say *"not that — do this
instead"*. Today the taker starts before anyone is asked, so a changed direction
is discovered minutes later, in the wrong CLI, with the wrong context.

Two things follow, at different layers:

1. **Kalaga asks, at the handoff seam.** It shows the recorded next step and
   asks for approval — with an answer space wider than Yes/No. Enter approves;
   **typed text is an alternate direction** and becomes the next step; `q` stays.
   It is a question, never a gate: off-TTY it is skipped and the taker launches
   with whatever the state says.
2. **The agent is told, in the standing orders.** If the work is about to change
   direction from `next_step`, the agent pauses and asks the user before acting,
   and records `summary` (what it did) plus `next_step` on the way out.

Kalaga records the user's words; it never invents a direction and never authors
a summary.

> **Correction (2026-12-16).** This was first built as a hard gate: a missing
> summary blocked `kala switch` / the post-exit handoff until the user typed one.
> Wrong shape twice over — the state does not have to carry a summary forward,
> and a refusal is not an approval question. The gate is gone. What remains is
> the question above, plus the agent-facing order. A test pins that a
> summary-less state still hands off and launches.

---

## 2. In / out of scope

**In:**

- The **approval question** at a handoff seam: recorded next step shown, Enter
  approves, free text is an alternate direction, `q`/`n` stays.
- Recording a user-typed alternate direction as `next_step` (the user's words,
  verbatim, sanitized and capped).
- A `summary` field in the handoff state schema — optional, self-authored.
- The contract in the **state file header**, so a CLI that opens only
  `.kala/state.yaml` sees what it owes without a Kalaga inject.
- `summary` in the standing orders, the handoff inject, the stale-state nudge,
  the live-ask prompt, and `kala status`.
- The direction-change pause, stated once (`DIRECTION_PAUSE_ORDER`) and reused.

**Out:**

- Any block on launching for want of a summary or an approval. Only an explicit
  decline stays put.
- Kalaga writing, guessing, or defaulting a summary or a direction.
- Requiring the previous session to leave a summary behind.
- Detecting a direction change mechanically in Kalaga. The agent and the user
  decide; a heuristic here would be a guess about intent.
- Prompting on a non-TTY stdin (scripts, CI, pipes proceed silently).

---

## 3. Requirements

| ID | Requirement |
|----|-------------|
| S1 | At a handoff seam (picker tier, post-exit clean handoff, `kala start`, `kala run`, `kala switch`) Kalaga shows the recorded next step and asks before launching. The question names who recorded it. |
| S2 | The answer space is **more than Yes/No**: Enter/`y` approves as recorded; any other text is an alternate direction; `q`/`e`/`n`/`no`/`exit` stays. A blank answer never means "no". |
| S3 | A typed alternate direction is recorded verbatim as `next_step` (sanitized, capped at 300) and reaches the taker through the inject. The previous direction is superseded, not appended to. |
| S4 | **Never a gate.** Off-TTY the question is skipped entirely — nothing is read, nothing is refused. A summary-less or thin state hands off and launches exactly as before; a test asserts this. |
| S5 | Nothing worth approving is not asked about: a blank or placeholder `next_step` ("read the repo, then ask the user what to do") skips the question. |
| S6 | `HandoffState` carries `summary: string`, optional. It round-trips through `saveState`/`loadState` as a real key; blank stays blank, never a placeholder. |
| S7 | The state file header states the contract in two comment lines (record `summary` + `next_step`; pause for approval before changing direction). The text is one constant (`DIRECTION_PAUSE_ORDER`), reused by the standing orders and the nudge. |
| S8 | `STANDING_ORDERS` asks for `summary` and names the pause — one source, not a paraphrase. |
| S9 | The handoff inject prints `Summary (what <from> did): …` when present and **nothing** when blank/whitespace-only. Sanitized like every other field (`FIELD_MAX.summary` = 400). |
| S10 | The stale-state nudge asks for `summary` and repeats the pause, staying under the K8 250-char cap. |
| S11 | Live-ask can author the summary: prompt asks for the key, parser extracts it, `sanitizeLiveAskPatch` caps at 400 with an ellipsis rather than dropping it. |
| S12 | `kala status` prints the summary line when present, nothing when absent. |

---

## 4. Touch map

| File | Scope |
|------|-------|
| `src/steer.ts` | the question: `interpretSteer`, `steerLines`, `askSteer`, `hasSteerableStep` |
| `src/index.ts` | `steerHandoff` wired into all five handoff seams |
| `src/util/ttyask.ts` | `readLine` — free text, cooked mode (the single-key reader cannot collect a sentence) |
| `src/state/state.ts` | `summary` field, `DIRECTION_PAUSE_ORDER`, file-header contract |
| `src/prompt.ts` | standing orders, inject summary line, `summaryHint` |
| `src/hook.ts` | nudge text (S10) |
| `src/liveask.ts` | summary in prompt, parser, sanitizer |
| `tests/run.ts` | S1–S12 |
| `AGENTS.md`, `README.md`, `CHANGELOG.md` | S7/S8 wording |

**Pass:** S1–S12 met, `npm test` green, and — verified live under a pty — Enter
launches as recorded, typed text launches with the alternate direction recorded,
`q` launches nothing and leaves the state untouched.

**Not a pass:** a refusal for a missing summary or a missing answer — that turns
an approval question into a gate and breaks every non-interactive handoff. Also
not a pass: Kalaga filling in a direction or summary the user never gave.

---

## 5. Open decisions

- **Should the question be skippable per-invocation?** A `--no-steer` flag (or
  `KALA_NO_STEER=1`) would let a script opt out explicitly rather than relying on
  the TTY check. Deferred — the TTY rule covers scripts today.
- **Should the pause be per-agent configurable?** Today it is a standing order
  only; a `pause_on_direction_change` key would let a repo opt out. Deferred
  until someone wants the opt-out.
- **Provenance of a steered direction.** The alternate replaces `next_step` and
  the inject does not say who wrote it. Adding a marker is cheap; deferred until
  a taker actually misreads it.