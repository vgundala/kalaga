# Changelog

## 0.9.6 — 2026-12-25

- **Grok 2.x `agent-host` session store**: updated `src/adapters/grok.ts` to discover sessions, read fresh measured tokens from `usage.json` (with `grok usage <sid>` fallback and multi-session count), check session freshness, and extract assistant text / error blobs from `~/.grok/agent-host/sessions/<sid>/` (`meta.json`, `grok-last-active-at`, `usage.json`, `session.sqlite`, `grok-last-turn-summary`).
- **Grok 1.x SQLite fallback**: fixed broken dynamic import (`./util/sqlitewarn.ts` → `../util/sqlitewarn.ts`) in `grokSessionHint()` so `~/.grok/sessions/session_search.sqlite` fallback works instead of silently returning `null`.
- **New-repo automatic hook setup**: `kala` and `kala run <agent>` now gitignore `.kala/` and install checkpoint hooks automatically on new repos (no `.kala/state.yaml` yet) unless `--no-hooks` is passed or `hooks.enabled: false`; existing opted-out repos are left alone.
- **Hook path / silent-failure warnings**: added `verifyInstalledHooks()` (checks missing `kala` binaries, legacy/wrong-location hook files, and live `grok inspect --json` trust/load state) plus per-agent `lastFiredBy` tracking in `.kala/.hook-state.json` with a post-session warning when an installed hook fails to fire during an active session.
- **Pi hook runner**: added `pi` to `VALID_HOOK_AGENTS`, mid-turn `PostToolUse`, and `PreCompact` handling in `src/hook.ts`.

## 0.9.5 — 2026-12-22

npm publishes **0.9.5** (registry semver is `major.minor.patch` only). Git tag **v0.9.5.1** marks the same release line on GitHub.

- **E2E driver** lives at `tests/e2e/qa-e2e-regression.sh`; `npm run test:e2e:auto` / `test:e2e` work from a git checkout.

## 0.9.5.1 — 2026-12-22 (git tag)

- **Codex interactive launch** no longer passes `--trust` on `codex <prompt>` / resume (exec-only flag); headless live-ask still uses `--trust` under `codex exec`.
- **`kala run` trust resolution** fixed — interactive runs now call `resolveTrust` before spawn (avoids `trust is not defined`).
- **Pi checkpoint extension** installs at `.pi/extensions/kalaga-checkpoint-hook/index.js`; install/uninstall remove legacy managed paths under `.pi/extensions/`.
- **`rankTakers`** can deprioritize agents with `"<agent> limit hit:"` in `negative_constraints` when callers pass handoff state (optional fourth argument).
- **LedgerLite multi-CLI validation evidence** (0.9.5.1, five agents): see [`docs/guides/ledgerlite-stress-report-20261222T140213Z.md`](docs/guides/ledgerlite-stress-report-20261222T140213Z.md).

## 0.9.4 — 2026-12-16

- **The taker asks before it starts** (`FEAT-014`). One sentence now rides in the header of `.kala/state.yaml`: *"Summarize what you did, show next_step to the user, and ask for approval or an override — they may type their own next step. If the direction changes mid-task, pause and ask before acting."* The **agent** asks you, in its own UI — Kalaga renders no prompt of its own, and a state with no summary hands off exactly as before. `summary` is a new optional field the outgoing agent fills in with what it actually did; it shows in the inject and `kala status` when present, and Kalaga never authors one.
- **Pi is a sixth CLI** (`FEAT-011`). `kala run pi`, `kala resume pi`, read-only headless live-ask, and session discovery from `~/.pi/agent/sessions/` — matched by each session file's header `cwd`, never by the encoded directory name, which a symlinked or differently-spelled path breaks. Sessions are counted, not guessed. `PI_BIN` / `KALA_PI_BIN` name the executable when an nvm-scoped `PATH` hides it, so `pi` no longer silently disappears from the roster. Pi is treated as a **harness, not a subscription**: one install spans ChatGPT, Copilot, Google AI Ultra, Grok/XAI, and BYO providers, so Kalaga measures what it used instead of modelling a quota, and it gets a narrow, Pi-only limit-signature list — the shared patterns would fire on Pi's own benign output ("Hugging Face rate limit reached; retry in 5s", "Compacting context") and force a handoff Pi would compact straight through.
- **`kala status` reports measurements, not headroom** (`FEAT-012`). The fixed 250k ceiling, the `remaining` figure, `WARN_THRESHOLD`, `isFresh`, and the `⚠` / `low` markers are gone, and ranking no longer carries a headroom term — a limit hit is the trigger, and it cannot be forecast from token counts. Status now prints tokens · session count · compaction count · `[ctx] <real window>` for the session's **active** model (read from Pi's own `models.json` / `models-store.json`, honouring `PI_CODING_AGENT_DIR`). No catalog entry → no figure; nothing is invented. A context window is a model property, not a budget, so it is display-only and gates nothing.
- **Pi checkpoint extension** (`kala hooks install --agents pi`) writes `.pi/extensions/kalaga-checkpoint/index.js`, mapping `turn_end` → `PostToolUse`, `agent_before_settle` → `Stop`, and `session_before_compact` → `PreCompact` — the compaction boundary is the highest-value checkpoint on any vendor, because it is about to collapse the transcript. The shim carries **zero policy**: thresholds, ages, and cooldowns stay in `kala`, and nudges are gated, never unconditional (an unconditional `continue: true` is an endless loop). Pi loads project-local extensions only after the project is trusted, so install prints that requirement, and uninstall refuses to delete an extension Kalaga did not write.
- **Crust handoff detection**: `.pi/.crust-auto-state.yaml` is reported as external state. The path is detected; the archive body is never read, and `.pi/crust-history/` is not a state source at all.
- `kala status` no longer reports headroom for an agent whose CLI is not installed. Previously every supported agent printed a `0/250k … 250k left … ok` row even with nothing on `PATH`, so a first run on a clean machine looked like a healthy, ready-to-launch setup. Uninstalled agents now print `not installed — no CLI on PATH`, and when none are installed Kalaga says so plainly instead of implying a launch is possible.
- CI now runs the 3-OS × Node 22/24/26 matrix on `release/**` branch pushes, not only on `main` and pull requests. Release branches previously produced no CI evidence at all.

## 0.9.3 — 2026-12-16

- The post-exit trap no longer fabricates a limit hit from a store-tail scan. Both tail scans (`refreshState` and the recover path) ran with an unknown exit code, and the false-positive filters only applied to a clean exit — so a recovered provider 429, a compaction/retry notice, or error text the agent merely read from a log could be recorded as `<agent> limit hit` and written into `.kala/state.yaml`. A null exit code is now treated as a tail scan and filtered like a clean exit; explicit vendor limits, error-anchored lines, and definite non-zero exits still match.

- A `/btw` side question is read-only, so Kalaga no longer tells it to write `.kala/state.yaml`. The prompt is read from `lastUserInput` (Antigravity), `user_prompt` (Claude), `userPrompt` (Grok), or `prompt` (Codex and Cursor). A second Stop at the same edit count is allowed to finish, instead of continuing until the write succeeds.

## 0.9.1 — 2026-12-02

- When `cursor-agent` and `grok` are the same executable, Kalaga keeps one Grok Build pool. `kala run cursor`, `kala switch cursor`, and `kala resume cursor` launch `grok`. Status and the picker omit the extra Cursor row. A different `cursor-agent` binary still uses the Cursor adapter, including `~/.cursor` headroom and `.cursor/hooks.json`.

## 0.9.0 — 2026-12-01

Codex as a fifth CLI, one handoff file when another session-state convention is already in the repo, automatic `.gitignore` entries, a smaller public CLI, and vendor logic moved behind adapters.

### Codex (FEAT-005)

- First-class `codex` agent: interactive launch, `codex resume <id>`, read-only live-ask (`codex exec --sandbox read-only`), fresh-token ledger from `~/.codex` sqlite and rollout JSONL, limit-signature trapping, and `.codex/hooks.json` checkpoint hooks.

### External state (FEAT-009)

- Repo-only scan of `CLAUDE.md`, `AGENTS.md`, and the other instruction files for a coexisting session-state file (plus a `.session_state.yaml` fallback).
- Fresher `goal`, `next_step`, `notes`, `done`, and `negative_constraints` are absorbed into `.kala/state.yaml` at init, after an agent exits, and on `kala switch`. A cold `kala run` does not wait on that read before spawn.
- The next CLI is told `.kala/state.yaml` is the file to maintain.

### Auto `.gitignore` (FEAT-010)

- `kala init` and `kala hooks install` create or append `.gitignore` entries for `.kala/` and machine-local hook files.
- A path already ignored by a broader rule is left alone. A symlinked `.gitignore` is not rewritten.

### CLI prune (OPS-006)

- Removed public `kala state`, `kala why`, `kala agents`, and `--strict-state`.
- Kalaga does not author the project goal. Standing orders tell the coding CLI to keep `.kala/state.yaml` current from the work it just did.

### Vendor adapters (ARCH-002)

- Each CLI's usage, session freshness, last-session text, resume argv, and live-ask argv live in `src/adapters/<agent>.ts`.
- Stop-nudge rules and nudge JSON live in `src/adapters/<agent>-hook.ts`, so `kala _hook` still does not load the ledger.
- `installHooks` / `uninstallHooks` dispatch through a per-agent table. The JSON merge bodies remain in `src/hooks.ts`.

## 0.8.2 — 2026-11-29

Native Windows + macOS cross-platform parity, dynamic agent allowlist, 3-OS CI matrix, and `ROADMAP.md` (serial role-based multi-CLI orchestration & dual-control workflows).

- **Native Windows hook commands (`src/hooks.ts`):** `kala init` and `kala hooks install` now emit native Windows hook commands for Claude Code (`.claude/settings.local.json`), Cursor (`.cursor/hooks.json`), Antigravity (`.agents/hooks.json`), and Grok (`.grok/hooks/kalaga-checkpoint.json`) without requiring WSL.
- **Windows & macOS runtime/store hardening (`src/config.ts`, `src/ledger.ts`, `src/launch.ts`):** `resolveSpawnTarget()` unwraps `.js`/`.mjs`/`.cjs` targets on Windows; `repoPathVariants()` and `sameRepoPath()` reconcile macOS `/var` → `/private/var` and `/tmp` → `/private/tmp` symlinked working directories across vendor session stores.
- **Dynamic agent allowlist (`src/state/state.ts`, `src/prompt.ts`):** Replaced hardcoded `['agy', 'cursor', 'grok', 'claude']` checks with `AGENT_ORDER` from `src/config.ts`.
- **Cross-OS CI & test suite (`tests/run.ts`, `.github/workflows/test.yml`):** Updated `tests/run.ts` (`110` tests) to pass natively across Linux, macOS, and Windows; expanded GitHub Actions matrix to `ubuntu-latest`, `macos-latest`, and `windows-latest` across Node 22, 24, and 26.
- **Roadmap (`ROADMAP.md`):** Added product roadmap covering Horizon 1 (v1.0 distribution, Big-6 CLIs, vendor store resilience), Horizon 2 (serial role-based pipeline handoffs: Architect → Plan → Dev → QA → Dual-Control Signoff), and Horizon 3 (universal local agent state standard & `kala mcp`).

## 0.8.1 — 2026-11-28

Automatic continuous checkpointing hook setup on `kala init`.

- **`kala init` auto-hooks:** Automatically installs non-destructive project checkpoint hooks for supported CLIs found on `PATH` (`claude`, `agy`, `cursor`, `grok`), printing the installed agents plus `kala hooks status`, `kala hooks uninstall`, and `kala init --no-hooks` instructions on stderr.
- **`--no-hooks` & fail-soft behavior:** Added `kala init --no-hooks` to skip hook installation; empty `PATH` or symlinked/malformed vendor hook configs fail soft with a warning without blocking `.kala/state.yaml` creation.
- **Docs & tests:** Updated `README.md`, `SECURITY.md`, CLI `--help`, and `tests/run.ts` (`110` tests).

## 0.8.0 — 2026-11-27

Continuous checkpointing hooks across all four supported CLIs (`claude`, `agy`, `cursor`, `grok`), Node 22 LTS support (`>=22.18.0`), and post-v0.7.0 UX/handoff hardening.

### Runtime & CI

- Lowered minimum supported Node.js engine to `>=22.18.0` (covering Maintenance LTS 22 alongside 24 and 26) and updated CI (`.github/workflows/test.yml`) to test across Node 22, 24, and 26 including a packaged tarball install smoke test.

### Continuous checkpointing (FEAT-004 v2 / v3, CERT-008 / CERT-009)

- Extended lifecycle checkpoint hooks to all four agents (`claude`, `agy`, `cursor`, `grok`), adding `.cursor/hooks.json` and `.grok/hooks/kalaga-checkpoint.json` install/status/uninstall support, `workspace_roots`/`workspaceRoot` root resolution, Grok teardown `Stop` filtering (`reason: "end_turn"`), and cross-vendor overlap / `tool_use_id` deduplication so coexisting configs never double-count edits.
- New `kala hooks install [--agents claude,agy,cursor,grok]`, `kala hooks status`, and `kala hooks uninstall` commands for opt-in, non-destructive project hook wiring (`install` defaults to installed supported CLIs found on `PATH` and errors clearly if none are present, with `.gitignore` warnings for machine-local files and a missing-binary shell guard for `agy`; `status` isolates per-agent config errors).
- New fast-path internal runner (`kala _hook --agent <key> --event <name>`, hidden from `--help`, with fail-open `try/catch` in `bin/kala`) tracking edits and checkpoint staleness in `.kala/.hook-state.json` (atomic `0600`, self-edit skip, mtime/size reset with non-self `PostToolUse` fall-through count, mid-turn cooldown + `editsSinceCheckpoint >= 1` guard on `max_age_minutes`, `Stop` re-entry/termination guards).
- Optional `hooks:` block in `~/.kala/config.yaml` (`$KALA_HOME` override) for `enabled`, `edit_threshold`, `max_age_minutes`, `cooldown_minutes`, and `timeout_seconds`.
- Symlink refusal across `.hook-state.json`, `hook-errors.log`, and vendor hook configs; 64 KB stdin cap, staggered 1600ms stdin deadline inside the 2000ms hook deadline, sanitized bounded `<=32 KB` `.kala/hook-errors.log`, and fail-open `{}` + exit `0`.

### UX & Handoff hardening

- Picker is one keypress on a TTY (no Enter). Hint text says so; interactive confirmations (`confirmAssumeLimit`, `doRecover`) use `readSingleKeyOrLine()`.
- Non-TTY and piped input handling fixes in `ttyask.ts` (`terminal: false`, `done(ans)` before `rl.close()`, raw `\r`/`\n` and `end`/`close`/`error` handling without double-consuming stdin).
- After a pick, stderr shows `→ <agent> — preparing…` then refresh/launch progress so the screen is never silent.
- Claude folder-trust note appears on stderr on Claude launch rather than in the shortlist picker.
- Path-trust prompt is clearly separate from the picker; skipped grant prints a line, and YAML trust records use `parseYamlScalar` (preserving Windows backslashes).
- `node:sqlite` ExperimentalWarning is suppressed selectively without blanket `--no-warnings` or silencing unrelated `ExperimentalWarning`s.
- Prevented self-poisoning limit-hit cascades by filtering `<agent> limit hit:` from injected `Avoid:` lines (`src/prompt.ts`) and skipping echoed/prior Kalaga limit notes in `scanChunk()` (`src/trap.ts`).
- `liveAskAndMerge()` ignores YAML `null`/`~` values and merges/deduplicates `done` and `negative_constraints` lists; `afterExit()` skips false limit prompts on `exitCode === 127` and classifies non-zero `!hit` `agy` exits as `suspect`; `doRun`/`doSwitch` (after `--strict-state`)/`doResume` verify target CLI binary availability before mutating state.

### Hardening & Reliability (`FEAT-003 v2`, `OPS-004`)

- **Hooks-first, read-only `live-ask` (`FEAT-003 v2`):** `shouldSkipLiveAsk()` skips redundant `live-ask` calls during `kala switch` when hooks confirm `.kala/state.yaml` is non-thin and `editsSinceCheckpoint === 0`; enforces read-only vendor headless flags (`cursor --mode ask`, `agy --mode plan --effort low --disable-slash-commands`, `grok --permission-mode plan`, `claude --disallowedTools Edit,Write,MultiEdit,Bash`), raises timeout to `30s`, suppresses hooks via `KALA_LIVE_ASK=1`, and snapshots/restores `.kala/state.yaml` (preserving `sessions` UUIDs) if a child writes directly to disk.
- **Scoped CLI flag parsing (`OPS-004`):** Extracted `parseCliArgs()` (`src/util/cliargs.ts`) stopping flag extraction after `kala state <field>` and supporting `--` end-of-flags, eliminating false exits when `state` text contains dash-prefixed tokens while preserving `K14` validation.
- **Packaging, security & recovery hardening:** Full ancestor-segment `lstatSync` symlink walk in `src/hooks.ts` across all 4 vendors; source-first `bin/kala` loading + clean `npm test` without leaving `dist/`; canonical git worktree `resolveRepoDir()`; `agy` `metadataOnlyStore` + four-branch `doRecover --assume-limit`; `tailFile` partial leading-line drop + strict JSONL filtering in `claudePlainFromJsonl`; tighter `LIMIT_PATTERNS` + full-length clean-exit prose filtering in `scanChunk`; POSIX/WSL hook scope in `README.md` and repo-owned `.kala/state.yaml` trust boundary in `SECURITY.md`.
- **4-CLI regression harness:** Updated `tests/e2e/pty_drive.py` (Claude v2.1.332 ready hints, Grok trust prompt + larger ANSI inspection window, missing `--wait-path` exit `3`) and `scripts/live-stress-ledgerlite.sh` (all 4 hook configs audited, non-zero exit on incomplete milestones/0 tests).

## 0.7.0 — 2026-11-25

Soft-launch release: packaging for npm installs, handoff protocol hardening from the GTM audit, Antigravity session discovery, and documented vendor seams.

### Packaging

- Packed installs ship plain JavaScript in `dist/` (`npm run build`, and `prepack` before `npm pack`). `bin/kala` loads that build and falls back to TypeScript in a git checkout.
- Windows `.cmd` shims spawn Node with `shell: false`. `grok` resolves from `PATH` first.

### Handoff / state

- Handoff YAML round-trips quotes, newlines, block scalars, and flow lists. An empty `goal` no longer drops the file. `status: DONE` loads as `COMPLETED`.
- Live-ask waits 15 seconds, resumes a fresh session on `kala switch`, passes trust flags when granted, and is skipped after a limit exit.
- Handoff prompts name the previous agent. Takers clear `BLOCKED`, run post-exit capture, and stay within an 8-hop cap.
- `kala init` does not overwrite `.kala/state.yaml` unless `--force` is set. Git porcelain `-z` keeps leading-space paths and rename destinations.

### Sessions / ledger

- Antigravity (`agy`) session ids come from `~/.gemini/antigravity-cli` when the conversation DB exists (resume / live-ask). Tokens stay unset.
- Claude and Grok headroom are `[logged]`; Cursor is `[est.]`. Grok JSON usage deducts cached reads and honors a 5-hour window.
- Limit phrases are more specific; clean exits ignore long prose false positives. Claude tails skip user/tool payloads.

### UX / security

- `-v` / `--version`, `--force`, and `--strict-state` work in any argument position. `kala state goal` with no text prints the field. Picker answers `n`, `no`, `exit`, and out-of-range numbers stay.
- Claude folder trust is noted on Claude launch (Down then Enter on a new folder).
- `kala status` strips terminal escapes. State and trust files refuse symlinks and are replaced atomically (`0600`).

### Docs / QA

- README **Known vendor seams**. Help no longer claims agy ids are missing from disk.
- E2E harness (`npm run test:e2e` / `test:e2e:auto`), CI auto lane, GTM audit record, and live-build stress report under `docs/guides/`.

## 0.6.3 — 2026-11-24

- Removed optional `ceilings:` from `~/.kala/config.yaml`. Token headroom uses
  fixed builtins only; config keeps `inject_rich_prompt` and `trust_ttl_days`.
- Picker: off-TTY / EOF / garbage input stays (no auto-launch). Bare `kala`
  honors `choice.stay` instead of starting an agent anyway.
- `offerHandoff` no longer passes fake dead agent `'none'` into the picker.
- Tests: `interpretPickAnswer` coverage (45 checks).

## 0.6.2 — 2026-11-24

Release package after verifying the 0.6.1 pre-release security audit.

- **Audit verdict:** four 0.6.1 findings remain correctly fixed (owner
  sanitize + allowlist; `--assume-limit` off-TTY gate; status `done?`
  defensive; leading `--flag` bare start). `npm test` — **38 passed**.
- **SECURITY.md** updated for owner allowlist and off-TTY assume-limit.
- **Docs:** CERT records → `docs/specs/history/`; handoff blurbs removed from
  living specs; README / CONTRIBUTING / docs hub demote internal process;
  etymology, support policy, and maintainer attribution from the 0.6.x polish
  pass included in this release tree.

## 0.6.1 — 2026-11-24

Pre-release security audit (source distribution). Four findings fixed:

- **Owner sanitization.** A poisoned `.kala/state.yaml` `owner` value could
  carry control/escape bytes into the handoff prompt. The owner is now
  sanitized before interpolation (prompt) and restricted to known agent keys
  on load (state) — anything else becomes `null`.
- **`--assume-limit` off-TTY.** The flag now only pre-approves a limit
  assumption on a TTY. Off-TTY (scripts/CI/piped stdin) it is ignored unless
  `KALA_ASSUME_LIMIT=1` is also set, so a flag left in a wrapper script or a
  copied command can't silently pre-approve what nobody saw.
- **Status `done` crash.** `kala status` crashed on state written by an older
  version (no `done:` key). Now defensive (`state.done?.`).
- **`--strict-state` at bare start.** `kala --strict-state` (and any leading
  `--flag`) now starts a bare run instead of falling through to help, matching
  how `--assume-limit` already behaved.

Tests: 38 (was 36). LICENSE copyright updated to Infoverse Data LLC (MIT).

## 0.6.0 — 2026-11-24

Production-grade open-source polish (source distribution; no binary packaging).

### Platform (OPS-003)

- `resolveExecutable` uses `path.delimiter` and Windows `PATHEXT` / `.cmd` /
  `.exe` rules; Unix keeps the executable-bit check.
- `bin/kala.cmd` for PowerShell-friendly launches.
- README install sections for Linux, macOS, Windows (Git Bash + PowerShell).

### CI (OPS-002)

- GitHub Actions workflow: Node 24, `npm test` only (no `npm install`).

### Security (from 0.5.1)

- Resume session-id allowlist; rich-inject path sanitize; `SECURITY.md`.

### Professional surface

- README rewrite; `CONTRIBUTING.md`; `CODE_OF_CONDUCT.md`; `.editorconfig`;
  `.gitattributes`; expanded `.gitignore`.
- CLI messages use a consistent `kalaga:` prefix (no emoji markers).
- User guide aligned with install story; package metadata (`license`,
  `files`, `keywords`, `engines`).
- Name etymology codified: *Kalaga* (Telugu) = mix / blending; `kala` = CLI
  form (README, guide, paper, ARCH-001, `package.json` description).
- README / CONTRIBUTING: best-effort support — report bugs, fork for
  features, PRs appreciated.
- Copyright holder: **Infoverse Data LLC** (MIT); author/maintainer:
  **Vinay Gundala** (LICENSE, README, `package.json`, paper).
- README motivation: combine subscriptions / efficient token use; Google AI
  Pro / Antigravity limits as the forcing function.
- Docs cleanup: CERT records → `docs/specs/history/`; handoff blurbs removed
  from living specs; README/CONTRIBUTING/docs hub demote internal process.

### Tests

- 36 checks including OPS-003 PATH delimiter coverage.

## 0.5.1 — 2026-11-24

Security hardening (source-trust pass before public clone):

- Resume session ids allowlisted (`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`) on
  normalize/capture/YAML load/`kala resume` — blocks flag-shaped
  `sessions.*.id` values from becoming vendor argv.
- Rich inject sanitizes `modified_files` (controls + path caps).
- `SECURITY.md` + README: dual-channel handoff (sanitized inject vs
  on-disk state agents are told to read) and residual risks stated plainly.
- `npm test`: +3 security checks (id allowlist, poisoned load/capture,
  rich path sanitize).

## 0.5.0 — 2026-11-22

FEAT-003 v1 (handoff state protocol + seam enrichment):

- New `done: []` in `.kala/state.yaml` — shared bullets of what already
  landed, readable/writable by every CLI (agent, live-ask, or
  `kala state done <text>`). Capped at 12 items × 300 chars (drop oldest).
- Protocol inject is now the **default** for all handoff launches (amends
  SEC-001 P3 for handoffs only, still sanitized + capped): pointer +
  `Goal:` + `Done:` bullets + `Next step:` + `Avoid:` + standing orders.
  `inject_rich_prompt: true` adds `Context:` + modified files. Resume stays
  inject-free (FEAT-002).
- Standing orders: every launch is told to keep `.kala/state.yaml` current
  before stopping; first-run (uncaptured) launches print them on stderr with
  a "set goal/next_step" nudge.
- Live-ask: on a limit handoff or `kala switch`, Kalaga asks the dying agent
  (headless print mode, piped stdio, 45s timeout, never `shell: true`) for a
  YAML state update, sanitizes it, and merges it as `_source: live-ask`.
  Fail-soft — a failed/timeout ask just keeps the existing state.
- Thin-state warning before a cross-agent launch when goal/done/next look
  blank (`kalaga: handoff state looks thin — taker may drift`);
  `kala switch <agent> --strict-state` aborts instead.
- `kala status` shows the `done` count + first bullet.
- Fixed CERT-004 W1/R4: `refreshState` now captures the dead agent's session
  **before** returning (the old call was unreachable dead code), so
  `kala recover` → handoff captures a resumable session.
- `npm test`: 32 checks (was 25) — protocol inject shape, list caps,
  `isThinState`, live-ask YAML parser fixtures, `done` append + cap,
  live-ask argv.

## 0.4.0 — 2026-11-22

FEAT-002 v1 (session capture + resume):

- Captures each agent's session id as it runs (Claude jsonl name, Grok
  `session_id`, Cursor chat dir) into `.kala/state.yaml`
  (`sessions.<agent>.{id,at}`); never invents ids.
- `kala resume [agent]` reopens a captured conversation by id (claude/grok
  `-r`, cursor `--resume`, agy `--conversation` when known) — no handoff
  inject, full context preserved. Freshness gate: ≤7 days + vendor artifact
  exists where checkable.
- Limit-picker "wait for reset" row now prints `kala resume <dead>` when a
  fresh session was captured.
- Structured `resumeByIdPrefix` config replaces the misleading flat
  `--continue` stub.
- `npm test`: +5 cases (normalize, resume argv, freshness reject, state
  round-trip, id-not-in-inject).

## 0.3.1 — 2026-11-22

OPS-001 v2 (share readiness):

- Closed CERT-001 waivers: **W1** expired trust grants pruned on the write
  path (record/revoke) while `kala trust` still shows them marked;
  **W2** next-step hint now prints *before* the picker; **W3** the trap's
  cursor session walk is bounded by the shared `CURSOR_META_SCAN_CAP`;
  **W4** `$KALA_HOME` documented in README.
- Durable zero-dependency test suite: `npm test` / `node tests/run.ts`
  (20 checks: sanitize, inject, classifyExit, scanChunk, claude dir
  disambiguation, copy-on-load, binary resolve, symlink/atomic/0600 state,
  trust record/prune/revoke).
- LICENSE (MIT) + this CHANGELOG.

## 0.3.0 — 2026-11-21

FEAT-001 v1 (evidence-tiered post-exit handoff):

- Every agent launched via bare `kala` or `kala run` now flows through a
  shared post-exit path with the child's exit code.
- Exit classified as **limit** (signature in store) → limit picker;
  **suspect** (no store + non-zero exit) → `[y/N]` or `--assume-limit`;
  **clean** → stay-default menu (Enter = back to shell, number = hand off).
- `q`/`e` returns to the shell without launching in any tier.
- A clean exit is never a limit hit and never auto-launches.
- `kala --flag` now starts (e.g. `kala --assume-limit`).

## 0.2.0 — 2026-11-21

SEC-001 v1 (security remediation):

- Path-scoped trust grants (`~/.kala/trust.yaml`), Option A cold-start
  prompt, `--trust` only on a valid grant; `kala trust` status/revoke.
- Safe state I/O: refuse symlinked `.kala`/`state.yaml`, atomic temp+rename,
  mode 0600.
- Honest limit detection: empty tail ≠ limit hit; store-less recover needs
  `--assume-limit` or `[y/N]`; limit note persisted on match.
- Prompt sanitization (single `handoffInject` API, caps + control stripping,
  short inject by default).
- Binary resolution to absolute path before spawn; shared Claude
  project-dir helper with cwd disambiguation; bounded store reads;
  config copy-on-load.

## 0.1.0 — 2026-11-21

Baseline: store-based limit trap, per-repo handoff state
(`.kala/state.yaml`), dumb router + picker, per-agent ledger (exact vs
estimate), CLI discovery.
