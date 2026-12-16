# Kalaga Product Roadmap

**Core Vision:** A **serial, human-in-the-loop multi-CLI relay harness** where different AI coding CLIs (`agy`, `cursor`, `grok`, `claude`, `codex`, `pi`) act as specialized stations on a single codebase—**Architect → Planner → Developer → QA → Dual-Control Verifier**—while seamlessly pooling subscription capacity when any single vendor hits a limit.

Kalaga stays true to its architectural invariants ([ARCH-001](docs/specs/ARCH-001-product-architecture.v1.md)):
- **Serial interactive TTY first** (`stdio: 'inherit'`, one active agent on the working tree at a time, never piping live TUIs)
- **Human confirms the taker** (single-keypress picker, never silent auto-spend)
- **Zero runtime npm dependencies** (Node.js ≥ 22.18 standard library only)
- **Single source of truth** (`.kala/state.yaml` as the auditable contract across every vendor seam)

---

## Why Serial Invocation Beats Parallel Swarms (And When Parallel Works)

| Mode | How it touches the repo | Verdict |
|------|-------------------------|---------|
| **Parallel in the SAME working tree** | Two agents edit files and `.kala/state.yaml` simultaneously | **Anti-pattern.** Causes race conditions, overwritten edits, dirty git index collisions, and conflicting architectural choices. |
| **Serial Relay in ONE working tree (Kalaga's Core)** | One agent holds the baton (`owner`), does its role (`architect` → `plan` → `dev` → `qa` → `dual-control`), checkpoints `.kala/state.yaml`, and hands off to a different vendor CLI | **Sweet spot.** Zero git conflicts, true cross-vendor diversity (Vendor B audits Vendor A's work), full interactive TTY control, and deterministic state transitions. |
| **Parallel Read-Only Verification (`--role review` / `qa`)** | Two different CLIs inspect the *same* commit in read-only plan/ask mode (`--mode ask` / `--mode plan`) and emit independent findings | **Safe & high-leverage** for dual-control signoff (no file mutations). |
| **Parallel via Git Worktrees** | Each CLI runs in its own isolated `git worktree` with its own `.kala/state.yaml` | **Optional power-user pattern**, but serial role-handoff remains the primary workflow. |

---

## Horizon 1 — v1.0 Public Launch, Big-5 CLIs & Vendor Store Resilience (Weeks 1–4)

Goal: Remove trial friction, achieve 100% cross-platform parity (Linux, macOS, native Windows), cover the major paid subscription pools, and insulate Kalaga from vendor storage churn.

### 1.1 Frictionless Distribution (`OPS-005`)
- [x] **v0.8.2 Cross-Platform Parity**:
  - [x] Native `win32` hook command generation (`src/hooks.ts`) for Claude Code, Cursor, Grok, and Antigravity (`agy`).
  - [x] macOS `/private/var` and `/private/tmp` realpath normalization across session stores (`src/config.ts`, `src/ledger.ts`, `src/launch.ts`).
  - [x] 3-OS GitHub Actions matrix (`ubuntu-latest`, `macos-latest`, `windows-latest` × Node 22, 24, 26) and all unit checks passing natively on Windows.
- [ ] **npm Registry Release (`kalaga`)**: Publish `kalaga` so install is `npm i -g kalaga` or `npx kalaga init`.
- [ ] **Homebrew Tap (`brew install kalaga`)**: Formula for macOS/Linux developers.

### 1.2 Expanding to the "Big 5" Subscription Pools (`FEAT-005`)
Add first-class adapters (launch, resume-by-id, store limit trap, measured usage ledger, and lifecycle checkpoint hooks) for the remaining major subscription CLIs:
- [x] **Cursor CLI folded into Grok Build** when `cursor-agent` and `grok` resolve to the same executable: one pool, Grok's store and hooks, and `kala run cursor` launches `grok`. A distinct `cursor-agent` binary stays the Cursor adapter.
- [x] **OpenAI Codex CLI (`codex`)**:
  - Pool: ChatGPT Plus / Pro / Team subscriptions or OpenAI API keys (strong at deep reasoning, code review, and surgical refactors).
  - Capabilities: Interactive launch (`codex`), read-only headless `live-ask` (`codex exec --sandbox read-only`), local session store & fresh-token ledger discovery (`~/.codex/state_*.sqlite` + rollout `.jsonl`), limit signature matching (`codexPlainFromJsonl`), native session resume (`codex resume <id>`), and `.codex/hooks.json` checkpoint hooks.
- [x] **Pi Coding Agent (`pi`, `FEAT-011`)**:
  - Pool: none — Pi is a **harness**, not a subscription. One install drives ChatGPT, Copilot, Google AI Ultra, Grok/XAI, and BYO/local providers, so Kalaga measures what it used instead of modelling a quota.
  - Capabilities: interactive launch (`pi`), resume (`pi --session <id>`), read-only headless live-ask (`pi --print --tools read,grep,find,ls`), session discovery from `~/.pi/agent/sessions/` matched by the header `cwd` (never the encoded directory name), fresh-token ledger, narrow Pi-only limit signatures, and a generated `.pi/extensions/kalaga-checkpoint/index.js` checkpoint extension (no policy in the shim; install prints the project-trust requirement).
- [x] **Measured usage ledger (`FEAT-012`)**: `kala status` prints tokens · session count · compaction count · `[ctx] <real window>` for the session's active model, plus `[logged]` / `[est.]`. The fixed 250k ceiling, the `remaining` figure, `WARN_THRESHOLD`, `isFresh`, and the `⚠` / `low` markers are gone; ranking no longer carries a headroom term. A context window is display-only information — it never gates or ranks anything.
- [x] **Handoff approval + direction-change pause (`FEAT-014`)**: before the taker launches, Kalaga shows the recorded `next_step` and asks — Enter approves, typed text is an alternate direction, `q` stays. Off-TTY it is skipped, so scripts and CI are unaffected. The agent-facing half is the standing order: record `summary` + `next_step` on the way out, and pause for the user's approval before changing direction.
- [ ] **Backlog (Future / Enterprise & Community Tiers)**:
  - **Google Gemini CLI (`gemini`)**: Deferred to future backlog because Google deprecated `@google/gemini-cli` for individual Free / Pro / Ultra accounts in favor of Antigravity (`agy`); only relevant for corporate Gemini Code Assist Enterprise licenses or raw `GEMINI_API_KEY` billing.
  - **OpenCode / Aider**: Evaluate adapter support for terminal-native developers mixing BYOK/local models with paid subscriptions.

### 1.3 Solving Vendor Store Fragility (`ARCH-002`)
Vendor CLIs frequently change their on-disk SQLite schemas, JSONL formats, and directory layouts. To prevent vendor churn from breaking Kalaga:
- [x] **Pluggable Vendor Adapter Contract (`src/adapters/<agent>.ts`)** — ARCH-002 v1:
  - Store, resume, live-ask, and session text live on `VendorAdapter`. Stop-nudge rules and nudge JSON live on a separate hook adapter so `kala _hook` does not load the ledger.
  - Hook JSON install bodies still sit in `src/hooks.ts` and are dispatched through a per-agent table.
- [ ] **Versioned Store Probes & Schema Fixtures**:
  - Maintain fixture snapshots for multiple vendor versions (Claude v2.x, Grok Build v1.x, Cursor chat meta, `agy` conversation DBs, Codex sessions) so format migrations are caught in CI.
- [ ] **`kala doctor` Diagnostic Command**:
  - Inspect installed CLIs, verify whether each vendor's local session store is readable, test hook executability, and print a clear health matrix (`store: ok | schema-drift | empty`) so store changes are surfaced immediately.
- [ ] **Hook-First Continuity (Zero-Store Resilience)**:
  - Guarantee that even if a vendor encrypts or moves its session store tomorrow, Kalaga's **lifecycle hooks + git facts + `--assume-limit` / clean-exit picker** still deliver 100% state continuity without needing to read vendor logs.

---

## Horizon 2 — Serial Role-Based Orchestration, Dual Control & 100% State Reliability (Months 1–3)

Goal: Turn Kalaga into the definitive **serial multi-model software engineering pipeline** (where Vendor A architects, Vendor B builds, and Vendor C verifies) with deterministic state handoffs.

### 2.1 Serial Role-Based Handoffs & Dual-Control Workflows (`FEAT-007`)
Using the *same* model vendor to write code and review its own code leads to blind spots (correlated hallucinations). Kalaga is uniquely positioned to enforce **cross-vendor separation of duties**:

- [ ] **First-Class Role Handoffs (`kala run <agent> --role <role>` / `kala switch <agent> --role <role>`)**:
  Record `role: architect | plan | dev | qa | review` in `.kala/state.yaml` and tailor the injected protocol contract + tool permissions per station:
  1. **`architect` (`--role architect`)**: Defines system boundaries, invariants, and `negative_constraints` in `.kala/state.yaml`.
  2. **`plan` (`--role plan`)**: Breaks `goal` into ordered milestones in `next_step` and `notes` without mutating production source code.
  3. **`dev` (`--role dev`)**: Executes the current `next_step`, writes code/tests, and appends completed work to `done`.
  4. **`qa` (`--role qa`)**: Runs the test suite, writes adversarial/edge-case tests, and either advances `next_step` or records failures in `negative_constraints` and sets `status: BLOCKED`.
  5. **`review` / Dual Control (`--role review`)**: Launches a **different vendor CLI** from the author (`fromOwner !== next.key`) in read-only/audit mode (`--mode plan` / `--mode ask` or restricted edit tools) to verify the implementation against `goal`, `done`, and `negative_constraints` before signoff.
- [ ] **Dual-Control Signoff Contract (`kala verify` / `--dual-control`)**:
  - Track `authored_by` and `verified_by` in `.kala/state.yaml`.
  - Enforce the rule that **`verified_by` cannot equal `authored_by`** (e.g., if `claude` or `cursor` wrote the code in `--role dev`, `agy` or `grok` must verify it in `--role review` or `--role qa` before `status` transitions to `COMPLETED`).
- [ ] **Serial Pipeline Recipes (`~/.kala/config.yaml` or `.kala/pipeline.yaml`)**:
  - Optional user-defined serial sequences, e.g.:
    ```yaml
    pipeline:
      - role: architect
        prefer: [claude, agy]
      - role: dev
        prefer: [cursor, claude]
      - role: qa
        prefer: [grok, agy]
      - role: review
        prefer: [agy, grok] # must differ from dev owner
    ```
  - At each clean exit or `kala next`, the picker highlights the recommended agent for the *next role in the serial chain* while still respecting quota headroom and requiring a single-keypress human confirmation.

### 2.2 Closing the Last 15% of State Management Reliability (`FEAT-006`)
Kalaga's mechanical state engine is 100% deterministic, while semantic fields (`goal`, `done`, `next_step`, `negative_constraints`) currently depend on agent compliance with hooks or `live-ask`. To make semantic state 100% reliable:
- [ ] **Hook-Driven Deterministic Fact Ledger**:
  - On every `PostToolUse` edit/command, record the touched file paths and test commands in `.kala/.hook-state.json`.
  - If an agent hits a hard quota wall mid-turn before updating `.kala/state.yaml` (`editsSinceCheckpoint > 0`), automatically inject the uncheckpointed file list (`"Uncheckpointed edits before exit: src/a.ts, src/b.ts — inspect git diff"`) into the next agent's handoff prompt.
- [ ] **Incoming-Agent Pre-Flight Reconciliation**:
  - When Agent A dies on a hard limit (so `live-ask` cannot query Agent A), instruct incoming Agent B on turn 1 to reconcile `git diff` against `.kala/state.yaml` before writing new code.

---

## Horizon 3 — The Universal Local Agent State Standard (Months 3–12)

Goal: Establish `.kala/state.yaml` as the open local standard for **dynamic working memory** across all AI coding tools (complementing static instruction files like `AGENTS.md`, `CLAUDE.md`, and `.cursorrules`).

### 3.1 Zero-Dependency MCP Server Mode (`FEAT-008`)
- [ ] **`kala mcp` (Stdio JSON-RPC Server)**:
  - Built using only Node.js standard library streams (`process.stdin` / `process.stdout`).
  - Exposes structured tools to any MCP-capable CLI or IDE:
    1. `kala_read_state`: Returns `.kala/state.yaml`, current `role`, `authored_by` / `verified_by`, and git porcelain status.
    2. `kala_checkpoint`: Atomically updates `goal`, `done`, `next_step`, `notes`, and `negative_constraints`.
    3. `kala_signoff`: Records dual-control verification signoff (`verified_by`) when an independent reviewer agent approves the diff.

### 3.2 Open Handoff Protocol Specification (`SPEC-1.0`)
- [ ] Publish the `.kala/state.yaml` schema, role-handoff state machine, and security sanitization rules as a standalone, vendor-neutral specification.

---

## Parked (last)

Not scheduled. Do these only after the horizons above are done.

- [ ] **`kala run <agent> --goal "…"`** — rejected for the public CLI (OPS-006). Kalaga does not author the project; the coding CLI does, and hooks / live-ask extract into `.kala/state.yaml`. Revisit only if that product lock changes.
- [ ] **`kala init --wire-docs`** — append a one-line `.kala/state.yaml` standing order to a consumer repo's `AGENTS.md` / `CLAUDE.md`. External-state absorb (FEAT-009) already reads those files; rewriting them is a separate, last-priority tool.
