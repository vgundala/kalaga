# FEAT-005 — OpenAI Codex CLI Adapter

| Field | Value |
|-------|-------|
| **ID** | FEAT-005 |
| **Version** | v1 |
| **Status** | `done` (`CERT-010` pass) |
| **Date** | 2026-12-01 |
| **Owner** | Technical lead |
| **Depends on** | ARCH-001 v1; SEC-001 v1; FEAT-001 v1; FEAT-002 v1; FEAT-003 v2; FEAT-004 v3 |
| **Dependencies** | Node.js ≥ 22.18 stdlib only (no external packages, no network calls) |

---

## 1. Intent

Expand Kalaga’s subscription pool with first-class support for OpenAI Codex CLI (`codex`) so a limit hit on Claude / Cursor / Grok / Antigravity can hand off to Codex (and back) with the same launch, resume, ledger, trap, live-ask, and checkpoint-hook contracts as the other agents.

**Outcome:** `codex` is a peer in `AGENT_ORDER` with interactive launch, session capture/resume, fresh-token headroom, limit-signature trapping, read-only live-ask, and `.codex/hooks.json` checkpoint hooks.

---

## 2. In / out of scope

**In:**

- `AgentKey` / `AGENTS.codex` / `AGENT_ORDER` entry in `src/config.ts`.
- Interactive launch, interactive resume (`codex resume <id>`), and headless live-ask argv (`codex exec --sandbox read-only` [+ `resume` + trust + id]).
- Local session discovery (Codex sqlite + rollout JSONL), fresh non-cached token ledger, `sessionFresh`, `lastSessionText`, `codexPlainFromJsonl` limit extraction.
- Limit pattern coverage for Codex usage/spend error tokens.
- `kala hooks install|status|uninstall` for `.codex/hooks.json` (PostToolUse / Stop).
- README / help / ROADMAP / tests coverage.

**Out:**

- Pluggable `src/adapters/` extraction (`ARCH-002`).
- Gemini / OpenCode / Aider adapters.
- Changing other agents’ store parsers.

---

## 3. Requirements

| ID | Requirement |
|----|-------------|
| C1 | `AGENTS.codex` exists with `interactive: ['codex']`, `resumeByIdPrefix: ['resume']`, `headless: ['exec', '--sandbox', 'read-only']`, `headlessResumePrefix: ['exec', '--sandbox', 'read-only', 'resume']`, `trustFlags: ['--trust']`, `ceiling: 250_000`, `store.kind: 'sqlite'`, and Codex-relevant entries in shared `limitPatterns`. `AGENT_ORDER` includes `codex`. |
| C2 | `resumeArgv(codex, id)` → `['resume', id]`. `liveAskArgv(codex, prompt, id?, trust?)` uses `headlessResumePrefix` when a session id is present and appends trust flags only when `trust` is true. |
| C3 | Session discovery reads Codex local store under `~/.codex` (sqlite + dated rollout JSONL); `readLedger` reports `codex` with `exact: true` using fresh non-cached tokens in the current usage window; `sessionFresh` / `lastSessionText` / `codexPlainFromJsonl` extract assistant text and usage-limit errors for `scanChunk`. |
| C4 | `SUPPORTED_HOOK_AGENTS` includes `codex`. `installCodexHooks` non-destructively merges `.codex/hooks.json` (PostToolUse + Stop), auto-gitignores the path via FEAT-010, refuses symlinks, aborts on malformed JSON. `uninstall` / `hooks status` isolate Codex like other agents. |
| C5 | `tests/run.ts` section `FEAT-005` covers C1–C4. README / `--help` list Codex alongside the other agents. |

---

## 4. Touch map

| File | Scope |
|------|-------|
| `src/config.ts` | `codex` agent config + order + limit patterns |
| `src/launch.ts` | `codexPlainFromJsonl`, resume/session helpers |
| `src/ledger.ts` | Codex sqlite/rollout ledger + session hint |
| `src/liveask.ts` | `headlessResumePrefix` path |
| `src/hooks.ts` | Codex hook install/status/uninstall |
| `src/trap.ts` | Limit scan uses shared patterns (Codex tokens) |
| `src/index.ts` | Help / PATH roster mentions |
| `tests/run.ts` | FEAT-005 tests |
| `README.md` / `ROADMAP.md` | User-facing Codex coverage |

**Pass criteria:** `npm test` green including FEAT-005 tests; CERT-010 matrix `met` for C1–C5.
