# Kalaga — agent standing orders

This repo uses **`.kala/state.yaml`** as the only handoff / working-memory contract across CLIs.

Maintain `.kala/state.yaml` as you work. Before you stop or hit a limit, update: goal, done (bullets of what landed), next_step (one action), notes, and negative_constraints (failures not to repeat). The next agent will only see that file plus a short inject.

`.kala/state.yaml` is a handoff record, not a task list. If you were **not** started by `kala` (no handoff inject) and the user has not asked you to continue, read it for context only — do not start executing `next_step`, and do not report progress against it. When Kalaga launches you with a handoff inject, `next_step` is the work to pick up.

Do **not** create or maintain `.session_state.yaml` (or a parallel root state file) here. If one already exists, copy any missing goal/done/next_step/negative_constraints into `.kala/state.yaml` once, then stop writing the other file.
