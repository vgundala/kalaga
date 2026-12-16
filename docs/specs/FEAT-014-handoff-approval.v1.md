# FEAT-014 — Approval Question, Asked by the Agent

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
What was missing is the moment where the user can say *"not that — do this
instead"*, before the work starts.

**All Kalaga has to do is add one sentence to the state file.** It does not ask
the user anything: the sentence tells the agent to summarize what it did, show
`next_step`, and ask for approval or an override — the user may type their own
next step. The agent asks, in its own UI.

> **Corrections (2026-12-16).** Built twice wrong before landing. First pass: a
> hard gate — a missing summary blocked the launch until the user typed one.
> Second pass: a Kalaga-side terminal prompt (`approve the next step … proceed?
> [Enter = yes · type an alternate direction · q = stay]`), which is an
> unreadable prompt drawn in the wrong surface, moments before the terminal is
> handed to a child process. Both were rejected. What remains is one sentence,
> written into the state file and reused by the standing orders. A test asserts
> Kalaga renders no approval prompt of its own.

---

## 2. In / out of scope

**In:**

- `STATE_CONTRACT` — one sentence, written as a `#` comment in the header of
  `.kala/state.yaml`, and reused verbatim by `STANDING_ORDERS`.
- A `summary` field in the handoff state schema — optional, self-authored, and
  shown in the inject and `kala status` when present.
- The stale-state nudge asking for `summary` and repeating the pause.
- Live-ask being able to author `summary`.

**Out:**

- Any Kalaga-side prompt, question, or gate at a handoff seam. No stdin read
  before launch, no `steer`/`gate` module.
- Any block on launching for want of a summary or an approval.
- Kalaga writing, guessing, or defaulting a summary or a direction.
- Requiring the previous session to leave a summary behind.
- Detecting a direction change mechanically in Kalaga — the agent and the user
  decide.

---

## 3. Requirements

| ID | Requirement |
|----|-------------|
| S1 | `STATE_CONTRACT` is one sentence covering all four acts: summarize, show `next_step`, ask for approval **or** an override, and pause if the direction changes mid-task. The override is free text ("type their own next step"), not Yes/No. |
| S2 | The sentence is written into the header of every `.kala/state.yaml` Kalaga writes, as a `#` comment — so a CLI that opens only the file, with no Kalaga inject, sees it. |
| S3 | `STANDING_ORDERS` carries the **same constant**, not a paraphrase. The file and the inject cannot disagree. |
| S4 | **Kalaga renders no approval prompt.** No code path prints a question or reads stdin to collect an answer before launching. Asserted by a source scan and a CLI run. |
| S5 | `HandoffState` carries `summary: string`, optional. It round-trips through `saveState`/`loadState` as a real key; blank stays blank, never a placeholder. |
| S6 | The inject prints `Summary (what <from> did): …` when present and **nothing** when blank/whitespace-only. Sanitized like every other field (`FIELD_MAX.summary` = 400). |
| S7 | The stale-state nudge asks for `summary` and repeats the pause, staying under the K8 250-char cap. |
| S8 | Live-ask can author the summary: prompt asks for the key, parser extracts it, `sanitizeLiveAskPatch` caps at 400 with an ellipsis rather than dropping it. |
| S9 | `kala status` prints the summary line when present, nothing when absent. |

---

## 4. Touch map

| File | Scope |
|------|-------|
| `src/state/state.ts` | `STATE_CONTRACT`, `summary` field, file header |
| `src/prompt.ts` | standing orders, inject summary line, `summaryHint` |
| `src/hook.ts` | nudge text (S7) |
| `src/liveask.ts` | summary in prompt, parser, sanitizer |
| `src/index.ts` | status line, `--help` wording |
| `tests/run.ts` | S1–S9 |
| `AGENTS.md`, `README.md`, `CHANGELOG.md`, `docs/specs/INDEX.md` | wording |

**Pass:** S1–S9 met, `npm test` green, and a handoff with no summary behaves
exactly as it did before this spec.

**Not a pass:** a Kalaga-drawn prompt at the seam — however readable — because it
answers the question in the wrong surface and steals the terminal from the child.
Also not a pass: Kalaga filling in a direction or summary the user never gave.

---

## 5. Open decisions

- **Which agents actually honour the order?** The inject asks; whether Claude,
  Grok, Codex, Cursor, agy, and pi each pause and ask as instructed is vendor
  behaviour, not enforceable here. Worth a CERT pass before claiming it works on
  all six.
- **Should the pause be per-agent configurable?** Today it is a standing order
  only; a `pause_on_direction_change` key would let a repo opt out. Deferred.
- **Provenance of a steered direction.** When the user gives an alternate path,
  the agent records it in `next_step`; nothing marks who wrote it. Deferred until
  a taker misreads it.