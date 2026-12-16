# FEAT-011 — Pi Coding Agent Adapter

| Field | Value |
|-------|-------|
| **ID** | FEAT-011 |
| **Version** | v1 |
| **Status** | `draft` |
| **Date** | 2026-12-16 |
| **Owner** | Technical lead |
| **Depends on** | ARCH-001 v1; ARCH-002 v1; SEC-001 v1; FEAT-002 v1; FEAT-003 v2; FEAT-004 v3; FEAT-009 v1 |
| **Dependencies** | Node.js ≥ 22.18 stdlib only (no external packages, no network calls) |

---

## 1. Intent

Add the Pi coding agent CLI (`pi`, `@earendil-works/pi-coding-agent`) as a peer
agent so a limit hit on any installed CLI can hand off to Pi (and back) with the
same launch, resume, ledger, trap, live-ask, and checkpoint contracts as the
other agents.

Pi differs from the existing five in one important way: it is a **harness, not a
subscription**. One `pi` install can drive ChatGPT, Copilot, Google AI Ultra,
Grok/XAI, and BYO/local providers. Kalaga therefore treats `pi` as a switch
target and measures what it actually used — it does not model Pi as a quota pool.

**Outcome:** `pi` is a peer in `AGENT_ORDER` with interactive launch, session
capture/resume, a logged token ledger, limit-signature trapping, read-only
live-ask, and first-run discovery.

---

## 2. In / out of scope

**In:**

- `AgentKey` `pi`, `AGENTS.pi`, `AGENT_ORDER` entry, store + hook adapters.
- Interactive launch (`pi`), resume (`pi --session <id>`), headless live-ask.
- Session discovery from `~/.pi/agent/sessions/` (JSONL), token ledger,
  `sessionFresh`, `lastSessionText`.
- Provider rate-limit / quota signatures in shared `LIMIT_PATTERNS`.
- First-run discovery and an explicit "pi not found" hint (P6).
- README / `--help` / CHANGELOG / tests coverage.

**Out:**

- Ceiling / headroom modelling for Pi — superseded by FEAT-012.
- A Pi checkpoint-hook shim. Deferred: when the crust extension is present,
  FEAT-009 absorb covers continuity (P7). A generated
  `.pi/extensions/kalaga-checkpoint/` shim is a separate later slice.
- Reading crust YAML archives (`.pi/crust-history/`) — archives may contain
  secrets; not a state source.

---

## 3. Verified vendor facts (pi 1.9.1)

| Fact | Source |
|------|--------|
| Session dir = `--<cwd with leading sep stripped, `/ \ :` → `-`>--` | `session-manager.js: getDefaultSessionDirPath` |
| Session file = `<ISO-ts>_<session-id>.jsonl`; header line has `id`, `cwd`, `version` | `docs/session-format.md` |
| Agent dir overrides: `PI_CODING_AGENT_DIR`, `--agent-dir`; session dir: `PI_CODING_AGENT_SESSION_DIR`, `--session-dir` | `docs/cli.md` |
| `usage.input` excludes `cacheRead`; `totalTokens = input + cacheRead + output + cacheWrite` | observed session JSONL |
| Active model recorded per session (`model_change`, assistant `provider`/`model`) | `docs/session-format.md` |
| `-a`/`--approve` trusts project-local files for one command; print/JSON/RPC cannot show the trust prompt | `docs/security.md`, `docs/cli.md` |
| Read-only tool set = `--tools read,grep,find,ls` (default is `read,bash,edit,write`) | `docs/cli.md` |

---

## 4. Requirements

| ID | Requirement |
|----|-------------|
| P1 | `AGENTS.pi` exists with `interactive: ['pi']`, `resumeByIdPrefix: ['--session']`, `headless: ['--print', '--no-session', '--tools', 'read,grep,find,ls']`, `headlessResumePrefix: ['--print', '--tools', 'read,grep,find,ls']`, `trustFlags: ['--approve']`, `store.kind: 'jsonl'`. `AGENT_ORDER` includes `pi`. |
| P2 | `resumeArgv(pi, id)` → `['--session', id]` and throws on an invalid id. `liveAskArgv` uses `headlessResumePrefix` when an id is present (no `--no-session`, so the resumed session keeps recording) and appends `--approve` only when a trust grant exists. |
| P3 | Session discovery reads `~/.pi/agent/sessions/<encoded-cwd>/*.jsonl`, honoring `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` when set, and matches `repoPathVariants(repoDir)` against the header `cwd` — never against the directory name alone. |
| P4 | `usage()` returns the session id from the newest matching session file and fresh tokens = `input + output + cacheWrite` summed over assistant messages inside the rolling 5-hour window, excluding `cacheRead` (same convention as Claude). `exact` is true. |
| P5 | `lastSessionText` extracts assistant text and error strings only. User, `toolResult`, `custom`, and tool-input content is discarded so files the agent read can never trigger a false limit hit (same discipline as `codexPlainFromJsonl`). This is load-bearing for P9, not cosmetic: the tail scan runs with a null exit code, where `scanChunk` applies no prose/code filters at all. |
| P6 | `isInstalled(pi)` is a PATH lookup on `pi`. When it fails, `kala status` and `kala init` say so explicitly and name `PI_BIN` / `KALA_PI_BIN` as the override, because an nvm-scoped PATH can hide the binary. |
| P7 | `externalStateFiles` recognises `.pi/.crust-auto-state.yaml` (crust silent-continuity) as external state and absorbs `goal` / `next_step` / `notes` / `negative_constraints` / `modified_files` under FEAT-009 freshness rules. Detection stays repo-scoped and non-blocking. |
| P8 | `tests/run.ts` section `FEAT-011` covers P1–P7 against fixture session JSONL (header, `model_change`, assistant usage, tool results, error line). The registry test asserts every `AGENT_ORDER` key resolves both adapters. |
| P9 | **Pi is non-interference, not a limit suspect.** Pi consumes tokens through an API, rarely hits a limit, and auto-compacts. Kalaga must not treat compaction, retry, or context-overflow notices as a session end for Pi. Concretely: Pi gets a narrow `limitPatterns` list (terminal provider quota errors only), **never** the shared `LIMIT_PATTERNS`; compaction/retry output is not a session-end signal; and P5's tool-result discard is what keeps an error line Pi merely *read* from firing the trap. Verified vendor strings that the shared patterns would catch: `"Compacting context"`, `"Auto-compacting..."`, `"exceeded request buffer limit while retrying upstream"`, `"Hugging Face rate limit reached; retry in <n>s"` (matches `rate[ -]?limit(?:ed\| exceeded\| reached)`). |
| P10 | A same-vendor handoff restores the real transcript via `--session <id>`. A cross-vendor handoff must not claim to carry the transcript — it carries `.kala/state.yaml` only. |

---

## 5. Touch map

| File | Scope |
|------|-------|
| `src/config.ts` | `AgentKey` += `pi`; `PI_BIN` / `KALA_PI_BIN` override in resolution |
| `src/adapters/pi.ts` | store adapter: discovery, usage, sessionFresh, lastSessionText, argv |
| `src/adapters/pi-hook.ts` | hook policy (deferred slice; registry needs the entry) |
| `src/adapters/index.ts`, `hook-index.ts` | registry entries |
| `src/limits.ts` | provider 429 / quota phrasings |
| `src/state/state.ts` | P7 external-state path |
| `src/index.ts` | P6 discovery messaging |
| `tests/run.ts` | P8 |
| `README.md`, `docs/specs/INDEX.md` | roster + spec row |

**Pass:** P1–P8 met, `npm test` green.

**Not a pass:** a Pi adapter that reads the session directory name instead of
the header `cwd`, or that surfaces tool-result text to the trap.

---

## 6. Open decisions

- **Hook shim, later slice:** generated per-repo `.pi/extensions/kalaga-checkpoint/index.js` (recommended; keeps policy in `hook.ts`) vs a path entry in `~/.pi/agent/settings.json` pointing at kalaga's own copy. Project-local extensions load only after project trust, so install must print the trust hint.
- **Pi as multiplier:** one `pi` install spans several provider pools. Whether `kala status` should break Pi down per provider is out of scope for v1.
- **Cross-CLI context portability (FEAT-013 candidate):** switching CLI or model to get a different personality while keeping context intact is the user-visible half of Kalaga's promise, and today only same-vendor resume delivers it. Needs its own spec: which artifact carries context across vendors (state.yaml, transcript tail, crust YAML archives, Pi `/handoff`), and how secrets in archives are handled.