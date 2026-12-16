# Kalaga — agent standing orders

This repo uses **`.kala/state.yaml`** as the only handoff / working-memory contract across CLIs.

Maintain `.kala/state.yaml` as you work. Before you stop or hit a limit, update: goal, summary (what you actually did, in your own words), done (bullets of what landed), next_step (one action), notes, and negative_constraints (failures not to repeat). The next agent will only see that file plus a short inject.

Pick up `next_step` as recorded. Before starting, **show it to the user and ask for approval or an override** — they may type their own next step. If the direction changes mid-task, pause and ask before acting; do not silently pick a new direction.

`.kala/state.yaml` is a handoff record, not a task list. If you were **not** started by `kala` (no handoff inject) and the user has not asked you to continue, read it for context only — do not start executing `next_step`, and do not report progress against it. When Kalaga launches you with a handoff inject, `next_step` is the work to pick up.

Do **not** create or maintain `.session_state.yaml` (or a parallel root state file) here. If one already exists, copy any missing goal/done/next_step/negative_constraints into `.kala/state.yaml` once, then stop writing the other file.
