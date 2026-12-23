# Kalaga

**Local handoff across AI coding CLIs.** Use all your subscriptions efficiently.

Kalaga (`kala`) sits in front of the agent tools you already use—Antigravity (`agy`), Grok Build, Claude Code, OpenAI Codex (`codex`), and the Pi Coding Agent (`pi`). When one hits a usage or session limit, it refreshes a shared project handoff file and lets you continue on another installed agent with a single keypress.

*Kalaga* (Telugu): a mix / blending — capacity across CLIs without replacing them. The shell command is `kala`.

No cloud account. No runtime dependencies. A git checkout runs as-is. `npm pack` builds plain JavaScript into `dist/` so an install does not ask Node to strip TypeScript inside `node_modules`.

## Watch the demo

A two-minute walkthrough: one project built across Antigravity, Claude, Grok, Codex, and Pi, handing off through `.kala/state.yaml`. Captions are included.

[![Kalaga demo: one project handed off across five AI coding CLIs](docs/assets/demo-poster.png)](https://youtu.be/-WEUn2p0YbM)

[Watch on YouTube](https://youtu.be/-WEUn2p0YbM)

## Why it exists

I already held the AI subscriptions, some strong and some still improving, and kept looking for a way to combine them so tokens did not sit idle when one product hit a wall. Coding CLIs are close enough now that the missing piece is continuity. Unpredictable Google AI Pro / Antigravity limits made that gap hard to ignore.

Kalaga is the handoff layer that came out of that. Switching tools by hand means re-explaining the goal, what already shipped, and what to avoid. Kalaga keeps that contract in the repo (`.kala/state.yaml`), detects limits from each vendor’s local session store (without piping the interactive TUI), and asks which agent should take over.

| | |
|---|---|
| **License** | MIT |
| **Runtime** | Node.js ≥ 22.18 (LTS 22 / 24 / 26) |
| **Agents** | Antigravity (`agy`) · Grok Build (`grok`, and `cursor-agent` when it is the same executable) · Claude Code · OpenAI Codex (`codex`) · Pi (`pi`, a harness over ChatGPT / Copilot / Google AI Ultra / Grok / BYO models) |
| **Install** | `npm install -g kalaga`, or source symlink / `node bin/kala` |

## Requirements

- [Node.js](https://nodejs.org/) **22.18 or newer** (LTS 22, 24, or 26; git checkouts run TypeScript directly; packed installs use `dist/`)
- At least one supported agent CLI on your `PATH`, authenticated as usual for that product. When `cursor-agent` and `grok` resolve to the same file, Kalaga keeps one Grok Build pool and `kala run cursor` launches `grok`. A `cursor-agent` that is a different program stays the Cursor adapter.
- A git working tree for the project you are handing off (recommended)

## Install

### npm

```sh
npm install -g kalaga
kala --version
```

`npx kalaga` works as a one-off trial.

**Node version:** the packed install runs basic commands (`--version`, `status`)
on older Node, but the Grok and Codex session readers need `node:sqlite`
(Node 22.5+), and running from a git checkout needs **22.18+** to strip
TypeScript. Use Node 22 LTS or newer for the full CLI.

### Linux / macOS (from source)

```sh
git clone https://github.com/vgundala/kalaga.git
cd kalaga
chmod 755 bin/kala
ln -sf "$(pwd)/bin/kala" ~/.local/bin/kala   # ensure ~/.local/bin is on PATH
kala --help
```

### Windows (PowerShell)

> **Platform scope:** Full CLI + project hooks (`kala hooks install`) run natively on **Linux, macOS, Windows (PowerShell / `cmd.exe`), and WSL**.

```powershell
git clone https://github.com/vgundala/kalaga.git
cd kalaga
# Option A — call Node directly
node .\bin\kala status
# Option B — add a user alias, or put bin\ on PATH and use bin\kala.cmd
.\bin\kala.cmd status
```

### Windows (Git Bash)

Same as Linux: symlink or alias `bin/kala`, or run `node bin/kala …`.

### Verify

```sh
node -v          # ≥ v22.18 (LTS 22 / 24 / 26)
npm test         # zero-dependency suite; no network
kala status      # or: node bin/kala status
```

## Quick start

```sh
cd your-project
kala init
kala status
kala run claude          # or: agy | cursor | grok | codex | pi
# On a limit hit → pick the next agent from the menu
# After that vendor’s window resets:
kala resume claude
```

## Commands

```text
kala                               Pick an installed agent and start
kala init [--force] [--no-hooks]   Create .kala/state.yaml + install checkpoint hooks
                                   + create/append .gitignore (.kala/, hook files)
kala status                        Measured usage per agent + handoff state
kala run <agent>                   Interactive session; post-exit handoff
kala recover                       Trap after a limit when the agent was launched outside kala
kala switch <agent>                Hand off now
kala resume [agent]                Reopen a captured session by id (default: owner)
kala trust [status|revoke <path>|revoke --all]
                                   Manage Kalaga path trust grants
kala hooks install [--agents claude,agy,cursor,grok,codex,pi]
                                   Install/merge checkpoint hooks in this repo
kala hooks status                  Show installed hooks + last checkpoint age
kala hooks uninstall               Remove Kalaga hooks (keep user hooks)
kala --version                     Print the version (-v works too)
```

`--assume-limit`, `--force`, and `--no-hooks` may appear before or after the command. `--force` lets `kala init` replace an existing `.kala/state.yaml`, and `--no-hooks` skips automatic checkpoint hook setup during `kala init`. Unknown flags exit with status 2.

### CLI surface — deliberately small

Kalaga is an orchestrator / extractor: it launches CLIs and keeps `.kala/state.yaml` current via hooks, live-ask, and external-state absorb. It does not author your project goal — that belongs to the coding CLI you choose.

| Kept | Role |
|------|------|
| `kala` / `run` / `switch` / `resume` | The launch and handoff verbs (`resume` reopens a captured session id) |
| `init` / `status` | Bootstrap + measured usage / handoff summary |
| `recover` | Trap after a limit hit when the agent ran outside kala |
| `hooks` / `trust` | Checkpoint hooks and path-trust grants |

Removed as redundant or product-misaligned: `kala why`, `kala agents`, `kala state`, `--strict-state`. If a new command doesn't replace something `status` or the picker already answers — or starts authoring project goals through Kalaga — it shouldn't exist.

### Post-exit behavior

| Evidence | Behavior |
|----------|----------|
| Limit signature in the vendor session store | Limit menu — Enter selects the recommended taker |
| No session store + non-zero exit | Confirm assume-limit (`y` / `N`), or pass `--assume-limit` |
| Clean exit | Stay by default — type a number to hand off |

`q` or `e` returns to the shell without launching another agent.

`--assume-limit` is honored on a TTY by itself. **Off-TTY** (scripts, CI,
piped stdin) it is ignored unless `KALA_ASSUME_LIMIT=1` is also set — so a
flag left in a wrapper script or a copied command cannot silently pre-approve
a limit assumption nobody saw.

## Handoff protocol

`.kala/state.yaml` is the contract between agents. Kalaga extracts progress into it (hooks during a session, live-ask at handoff seams, absorb from any coexisting repo session-state file) and instructs every launched agent to keep it current from the work they just did.

| Field | Purpose |
|-------|---------|
| `goal` | Why the work exists |
| `summary` | What the last agent actually did, in its own words (optional) |
| `done` | What already landed (≤12 × 300 chars) |
| `next_step` | One concrete next action |
| `negative_constraints` | Failures not to repeat |
| `notes` | Short situational summary |
| `modified_files` | Git porcelain (maintained by Kalaga) |
| `sessions` | Captured vendor session ids for `kala resume` |

**Cross-agent launches** receive a sanitized protocol inject (goal, done, next, avoid, standing orders). Optional `inject_rich_prompt: true` in `~/.kala/config.yaml` adds notes and modified files (also sanitized).

**Approval before the taker starts (`FEAT-014`):** one sentence in the header of `.kala/state.yaml` — *"Summarize what you did, show next_step to the user, and ask for approval or an override — they may type their own next step. If the direction changes mid-task, pause and ask before acting."* Kalaga asks nothing; the **next agent** asks you, in its own UI, before it begins. The same sentence rides in the standing orders, so the file and the inject cannot disagree.

**Live-ask:** `kala switch` may ask the previous agent for a YAML update when Kalaga still has a fresh session id for that agent (headless, 30 second timeout). The call resumes that session and passes the vendor trust flag when this directory already has a Kalaga grant. A limit exit does not ask the agent that just ran out. If the ask fails, the existing state stays.

**Continuous checkpointing (`kala init` / `kala hooks`):** `kala init` automatically installs non-destructive lifecycle hooks for the supported agents found on your `PATH` — Claude Code (`.claude/settings.local.json`), Antigravity (`.agents/hooks.json`), Cursor (`.cursor/hooks.json`), Grok (`.grok/hooks/kalaga-checkpoint.json`), and/or Codex (`.codex/hooks.json`), and/or Pi (`.pi/extensions/kalaga-checkpoint-hook/index.js`). When `cursor-agent` is Grok Build, init installs the Grok hook only. Pass `kala init --no-hooks` to skip, or run `kala hooks install [--agents claude,agy,cursor,grok,codex,pi]` separately (`--agents cursor` still writes the Cursor file when you ask for it). While you work, Kalaga tracks edits and checkpoint age in `.kala/.hook-state.json` (deduplicating cross-vendor calls) and nudges the active agent to refresh `.kala/state.yaml` when stale. Grok requires project folder trust (`/hooks-trust`) before executing repo hooks, and Pi loads `.pi/extensions` only after the project is trusted. Use `kala hooks status` to inspect installed hooks and checkpoint age, and `kala hooks uninstall` at any time to remove only Kalaga entries cleanly.

**Same-agent continuity:** `kala resume` reopens a captured session id when the vendor supports it. The conversation already has context, so Kalaga does not inject a handoff prompt. Session ids are discovered from each vendor’s local store when a stable signature exists (Claude jsonl, Cursor chat meta, Grok sqlite, Codex sqlite/rollout jsonl, Antigravity `~/.gemini/antigravity-cli`).

**Measured usage, not headroom:** `kala status` prints what was actually recorded — tokens, session count, compaction count, and (for Pi) the real context window of the model the session is running. Claude, Grok, Codex, and Pi are `[logged]` (usage recorded in the local store for the current repo only; fresh non-cached tokens from the last 5 hours — not account-wide or web/mobile usage). Cursor is `[est.]`. agy shows no token spend (no public usage API); its conversation id is still captured for resume and live-ask when present.

```text
kalaga · my-project · main

  agy      — tok  [est.]
  grok     480k tok · [logged]
  claude   480k tok · [logged]
  codex    — tok  [logged]
  pi       1.2M tok · 3 sess · 3 compact · [ctx] 384k  [logged] ai-server/qwen-multi · owns handoff
```

There is **no ceiling and no "left" figure**. The old `tokens/250k … left` row was a fixed builtin guess, not the vendor's balance, and it cannot forecast a limit hit — a limit arrives whether or not the estimate says so. A context window is a model property, not a budget: it is printed as information and never used to rank or gate anything. A handoff is triggered by the limit-hit signal itself (exit trap + transcript signature).

### Pi and Crust

[Pi](https://pi.dev) is a harness rather than a subscription: one install can drive ChatGPT, Copilot, Google AI Ultra, Grok, or your own models, so Kalaga reports what Pi measured instead of modelling a quota. Launch it with `kala run pi`, reopen a session with `kala resume pi`, and add the checkpoint extension with `kala hooks install --agents pi` (Pi loads it after you trust the project). If `pi` is installed under nvm and missing from `PATH`, point `PI_BIN` (or `KALA_PI_BIN`) at the executable.

[Crust](https://github.com/vgundala/crust) is a companion Pi extension from the same author: execution guardrails, a read-only plan mode, a live context monitor, YAML session archiving, silent continuity, and `/handoff`. Install it into Pi from npm (`@vgundala/crust`):

```sh
pi install npm:@vgundala/crust
```

Kalaga works without Crust. When both are in a project, Kalaga detects Crust's continuity file `.pi/.crust-auto-state.yaml` as external state and folds any fresher goal or next step into `.kala/state.yaml`. It never reads the `.pi/crust-history/` archives, which can contain secrets. Keep both paths in `.gitignore`.

`kala init` and `kala hooks install` auto-create or append `.gitignore` entries for `.kala/` and machine-local hook configs. Never store secrets in handoff state.

## Known vendor seams

Kalaga owns the handoff contract (`.kala/state.yaml`, switch, resume, ranking). Each CLI still owns login, folder trust, and session-store layout. Stores move; Kalaga discovers with a documented signature, validates the artifact, and fails soft with a stderr line when discovery misses.

| Seam | What you see | Kalaga’s stance |
|------|----------------|-----------------|
| **Claude folder trust** | Claude’s own “trust this folder?” (often defaults to No / exit) | Noted on stderr right before Claude launches. Kalaga’s `trust.yaml` does not cover this. |
| **Antigravity (agy) sessions** | Resume / live-ask after `agy` | Ids from `~/.gemini/antigravity-cli/cache/last_conversations.json` when `conversations/<uuid>.db` exists. No token ledger. |
| **Grok live-ask** | Large sessions may exceed the 30s ask | Headless ask uses low reasoning / one turn; on miss: keep existing `state.yaml`. |
| **Cursor usage** | `[est.]` in `kala status` | Coarse heuristic only; not quota. |
| **Pi models** | `[ctx] 384k` for a 384k-mode session | Read from Pi's own catalog for the active model; no catalog entry → nothing printed, never a guess. Display only. |
| **Pi extensions** | Hooks shim at `.pi/extensions/kalaga-checkpoint-hook/index.js` | Pi loads it only after project trust; install prints the trust requirement. |
| **Limit detection** | Limit menu after exit | Best-effort phrase match on local session tails. |
| **Vendor login / plan UI** | Sign-in or upgrade banners inside a TUI | Not automated. |
| **Headless `-p` hooks (`agy` / `grok`)** | One-shot `-p` runs may wait on a `Stop` follow-up | Interactive PTY sessions and mid-turn `PostToolUse` checkpoints complete normally. |

Verified against Antigravity CLI, Cursor Agent, Grok Build, Claude Code, OpenAI Codex, and Pi as of 2026-12. Open an issue if a vendor moves its store.

## Configuration

Per-user files live under `~/.kala/` (`config.yaml`, `trust.yaml`). Override with `$KALA_HOME`.

```yaml
# ~/.kala/config.yaml (optional) — no token ceilings to tune
inject_rich_prompt: false
trust_ttl_days: 30
hooks:
  enabled: true
  edit_threshold: 5
  max_age_minutes: 10
  cooldown_minutes: 3
  timeout_seconds: 5
```

`kala status` shows measured usage; there are no builtin ceilings. Claude, Grok, Codex, and Pi are labeled `[logged]`; Cursor is `[est.]`; agy tokens stay unset. Limit-detection phrases and binary names live in `src/config.ts` and `src/limits.ts` (Pi uses a narrow, Pi-only list).

## Security

See **[SECURITY.md](SECURITY.md)** for the trust model, guarantees, and residual risks.

Summary: trust flags are never invented; inject fields and resume session ids are constrained; state writes refuse symlinks; there is no network client and no runtime npm dependencies. Agents inherit your environment and may read on-disk `.kala/state.yaml` beyond the sanitized inject—treat that file as untrusted in hostile repos.

**Claude folder trust:** Kalaga’s grant does not cover Claude Code. Before launching Claude, Kalaga prints a reminder on stderr. On a folder Claude has not accepted yet, Claude often defaults to “No, exit”—press Down, then Enter, to trust it. That prompt is Claude’s.

## Testing and CI

```sh
npm test              # unit/component (stdlib only)
npm run test:e2e:auto # S/R + F-15 — CI-safe, no agent TTY
npm run test:e2e      # full real-agent E2E (PTY; needs installed CLIs)
```

GitHub Actions (`.github/workflows/test.yml`) runs `npm test`, `npm run test:e2e:auto`, and a packaged install smoke on Node 22, 24, and 26 for pushes to `main` and `release/**` and for pull requests to `main`. Full real-agent proof: [qa-e2e-regression.md](docs/guides/qa-e2e-regression.md).

## Documentation

| Document | Audience |
|----------|----------|
| [guides/what-is-kalaga.md](docs/guides/what-is-kalaga.md) | Multi-subscription users |
| [guides/qa-approach.md](docs/guides/qa-approach.md) | System test procedure (real agents) |
| [guides/qa-e2e-regression.md](docs/guides/qa-e2e-regression.md) | Repeatable E2E regression how-to |
| [SECURITY.md](SECURITY.md) | Trust & threat residuals |
| [papers/kalaga-multi-cli-handoff.md](docs/papers/kalaga-multi-cli-handoff.md) | Design + competitive landscape |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to change the tree safely |
| [CHANGELOG.md](CHANGELOG.md) | Release history |
| [ROADMAP.md](ROADMAP.md) | Product roadmap (Horizons 1–3) |
| [docs/specs/INDEX.md](docs/specs/INDEX.md) | Design specs |
| [docs/](docs/) | Docs hub (public vs historical) |

Internal build/certify records (optional): [docs/specs/history/](docs/specs/history/).

## Design principles

- **Interactive TTY first** — never pipe the live agent UI for limit detection
- **Human confirms the taker** — no silent auto-handoff of interactive sessions
- **Approval, not a gate** — the taker asks you before starting; you approve, or type your own next step
- **Zero runtime dependencies** — Node standard library only
- **Honest headroom** — label logged vs estimated usage clearly

## Support

Best-effort — there is no SLA.

- Found a bug? Open an issue and let us know.
- Want more features? Feel free to fork and build what you need.
- Contributions back via pull request are appreciated when you can share them.

The intended path is clone → run from source → adapt for your agents. See [CONTRIBUTING.md](CONTRIBUTING.md).

## About the name

**Kalaga** is Telugu for a mix or blending. The project mixes headroom across AI coding CLIs; it does not merge vendors into one product. **kala** is the command-line form of that name.

## License

[MIT](LICENSE) — Copyright © 2026 **Infoverse Data LLC**

Maintained by **Vinay Gundala** · Infoverse Data LLC
