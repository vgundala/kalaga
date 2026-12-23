# Multi-CLI Build Validation — LedgerLite (2026-12-22)

## Executive summary

Kalaga **0.9.5.1** was validated through a **live, multi-agent build** of **LedgerLite**: a full-stack bookkeeping sample app assembled across **five coding agents** (Antigravity, Claude Code, Grok Build, OpenAI Codex, and Pi). The exercise ran about **32 minutes** and finished with **all automated checks passing** — **22/22** unit and integration tests, a command-line walkthrough, HTTP behavior, and a completed project state.

This document is **test evidence** for that run: what was built, what was proven, and how each agent contributed.

| Result | Detail |
|--------|--------|
| Overall | **Pass** — application complete, tests green |
| Kalaga version | 0.9.5.1 |
| Run identifier (UTC) | 2026-12-22T14:02:13Z |
| Duration | ~32 minutes (real agent sessions) |
| Agents used | agy, claude, grok, codex, pi |
| Application tests | 22 passed, 0 failed |
| Handoff state | Final owner: pi; project marked **COMPLETED** |
| Checkpoint hooks | Installed and verified for all five agents |

## What LedgerLite is

LedgerLite is a **deliberately realistic sample product** used to validate multi-agent handoffs. It is defined by a fixed specification (`SPEC.md`) in the exercise workspace, not shipped inside the Kalaga npm package.

The app is **local double-entry bookkeeping** with:

- **SQLite** storage for accounts, journal entries, and invoices
- **Integer cents only** (no floating-point money)
- **Invoicing** (draft → issue → pay) with correct postings to cash, accounts receivable, revenue, and sales tax
- **RFC-4180 CSV** export for trial balance and account registers
- A **command-line interface** and a small **JSON HTTP API**
- **No third-party npm packages** — only Node 24+ standard library modules (`node:sqlite`, `node:http`, `node:test`, etc.)

Work is split into **four milestones**. Each agent is instructed to complete **only the current milestone**, update Kalaga’s shared handoff file (`.kala/state.yaml`), and stop so the next agent can continue.

### Milestone deliverables

| Milestone | What ships | Technical scope |
|-----------|------------|-----------------|
| **1 — Ledger core** | `package.json`, `src/db.js`, `src/ledger.js` | Schema, chart of accounts, balanced posting with rollback on errors, trial balance and registers |
| **2 — Invoicing & export** | `src/invoices.js`, `src/export.js` | Invoice lifecycle, aging report, CSV export |
| **3 — Interfaces** | `src/server.js`, `bin/ledgerlite` | HTTP routes for accounts, entries, invoices, reports; executable CLI |
| **4 — Quality & docs** | `tests/ledgerlite.test.js`, `README.md` | Automated test suite, cross-module fixes, documentation |

A successful run produces a **small but coherent codebase** (on the order of nine source files and roughly fifteen hundred lines) where **different vendors** wrote different layers that still agree on schemas, error codes, and behavior.

### Verification performed (independent of agents)

1. **`npm test`** — posting rules, invoice state machine, CSV escaping, CLI subprocess flows, and HTTP tests on an ephemeral port.
2. **CLI smoke** — create, issue, age, pay, and balance an invoice for a customer name with **embedded quotes** (`Acme, "Inc."`), then export trial balance data.
3. **Kalaga integration** — checkpoint hooks for each agent; recover/handoff after a simulated usage limit; handoff state consistent across recorded snapshots.

## What this exercise validates

| Focus | Question | Outcome (this run) |
|-------|----------|-------------------|
| **Product** | Can multiple agents implement one spec without breaking contracts? | Yes — full test suite pass, balanced books in smoke |
| **Kalaga** | Do init, hooks, prompts, trust, and recover work with real TUIs? | Yes — hooks wired; handoff state progressed cleanly |
| **Continuity** | Can another agent pick up when one agent does not finish a milestone? | Yes — Codex did not finish milestone 4; Pi completed it |

This is **live integration** evidence (real CLIs and session time), distinct from Kalaga’s in-repo unit tests (`npm test` on the Kalaga package).

## Session flow and results

Only standard Kalaga commands were used: **`kala init`**, **`kala run`**, **`kala switch`**, and **`kala recover`**. Recover used an assumed limit path because the optional live limit drill was not run for this evidence capture.

| Step | Agent | Time | Milestone | Outcome |
|------|--------|------|-----------|---------|
| 1 | **agy** | ~1 min | 1 | Ledger core on first attempt |
| 2 | **claude** | ~3 min | 2 | Invoicing and CSV export; checkpoint hooks during edits |
| 3 | — | — | Limit drill | Not run |
| 4 | **grok** | ~12 min | 3 (recover) | CLI and HTTP via recover handoff; session ended at a time bound while still in the UI, with required files already present |
| 5 | **codex** | ~9 min | 4 (attempt 1) | Folder trust cleared; remainder of window spent on vendor **hook approval** UI |
| 6 | **pi** | ~5 min | 4 (attempt 2) | Test suite, fixes, README; **COMPLETED** |
| 7 | **pi** | under 1 min | 5 (verify) | Confirmation pass |

**Milestone ownership:** M1 agy · M2 claude · M3 grok · M4 pi · M5 pi.

### Behaviors observed

**Recover after a limit.** Milestone 3 used **`kala recover`** as if the prior agent had hit a usage ceiling. Grok received the handoff, path trust was granted, and server plus CLI modules were created. Verification accepted the milestone when expected artifacts were on disk.

**Codex interactive gates.** Codex works normally in a full terminal. This run cleared startup and folder trust; the **hook review** step (after Kalaga installed checkpoint hooks) used the rest of the milestone window. Pi completed tests and documentation — demonstrating handoff when one vendor’s first-run UI blocks progress.

**Post-exit prompt.** When an agent exits, Kalaga may offer hand off or stay; the exercise advanced the workflow so independent verification could run.

## Integration audit (recorded)

| Check | Result |
|-------|--------|
| Hooks wired (agy, claude, grok, codex, pi) | Pass |
| Hook error log | None |
| Claude permissions preserved | Pass |
| Recover limit semantics | Limit recorded; no false cascade |
| Application README + tests | Present |
| Handoff `status` | **COMPLETED** |
| Owner lineage | agy → claude → grok → pi |

## Test inventory (`npm test`, 22 cases)

Representative coverage from the passing suite:

- Balanced and unbalanced `postEntry`, including rollback on `UNBALANCED_ENTRY`
- Idempotent chart of accounts and register running balances
- Invoice lifecycle with tax split; invalid state guards
- Aging buckets; paid invoices excluded
- CSV escaping (commas, quotes, newlines)
- CLI subprocess flows against a temp database
- HTTP: health, entries (success and validation failure), invoice lifecycle, trial balance JSON and CSV

## Related evidence

| Document | Notes |
|----------|--------|
| [`qa-live-build-report.md`](qa-live-build-report.md) | Earlier LedgerLite run (different roster); historical seam narrative |
| [`qa-approach.md`](qa-approach.md) | How Kalaga system validation is approached |
| [`qa-results.md`](qa-results.md) | E2E regression execution log |

### Demo video (from this run’s capture)

Two **1080p** exports from the same redacted capture (larger terminal/YAML fonts, ~2s holds on handoff-ready frames):

| File | Use |
|------|-----|
| [`kalaga-ledgerlite-multicli-demo-20261222-muted.mp4`](../assets/kalaga-ledgerlite-multicli-demo-20261222-muted.mp4) | **README / social feeds** — no audio track (~2 min with between-chapter pauses) |
| [`kalaga-ledgerlite-multicli-demo-20261222.mp4`](../assets/kalaga-ledgerlite-multicli-demo-20261222.mp4) | **Narrated** — Kokoro `am_michael` voiceover (~1m50s) |

Six chapters: **agy** (M1) → **claude** (M2) → **grok** recover (M3) → **pi** (M4–M5) → verification finale.