# ARCH-002 — Vendor Adapter Contract

| Field | Value |
|-------|-------|
| **ID** | ARCH-002 |
| **Version** | v1 |
| **Status** | `done` |
| **Date** | 2026-12-01 |
| **Depends on** | ARCH-001 v1; FEAT-002 v1; FEAT-004 v3; FEAT-005 v1 |
| **Owner** | Technical lead |
| **Dependencies** | Node.js ≥ 22.18 stdlib only |

---

## 1. Intent

Vendor CLIs change binaries, argv, session-store layouts, and hook JSON. That knowledge is spread through `src/config.ts`, `src/ledger.ts`, `src/launch.ts`, `src/hooks.ts`, and `src/hook.ts` as `agent.key` branches. A new CLI means editing all five.

**Outcome:** Each vendor lives in its own adapter. The orchestrator (CLI, handoff state, picker, trust, external-state absorb) calls one registry. Adding a CLI is a new adapter plus a registry entry.

The untracked sketch under `src/adapters/` (Claude and Antigravity only, calling unexported hook helpers) is **replaced**, not wired in.

---

## 2. In / out of scope

**In:**

- `VendorAdapter` for launch, resume argv, live-ask argv, usage, session freshness, and last-session text.
- `VendorHookAdapter` for hook install, uninstall, status, stop-nudge rules, and nudge JSON. Loaded on the `kala _hook` path **without** importing ledger, launch, live-ask, picker, trust, or prompt.
- Registry: `adapterFor`, `hookAdapterFor`, `AGENTS`, `AGENT_ORDER`.
- Core dispatch only: `readLedger`, `sessionHintFor`, `sessionFresh`, `lastSessionText`, `installHooks`, `uninstallHooks`, `hooksStatus` per-agent branches, `evaluateHook` stop rules, `formatVendorOutput`.
- Tests: existing suite stays green; one registry test that every `AGENT_ORDER` key has both adapters.

**Out (later ARCH-002 slices):**

- `kala doctor`.
- Versioned store fixtures.
- Hook-first continuity beyond what FEAT-004 already does.
- `kala run --goal` and `kala init --wire-docs` (parked last on the roadmap).

---

## 3. Layout

| Module | May import | Must not import |
|--------|------------|-----------------|
| `src/adapters/types.ts` | `config.ts` types only | ledger, launch, hooks, hook |
| `src/adapters/<agent>.ts` | config helpers, util, `node:sqlite` | `hook.ts`, `hooks.ts` |
| `src/adapters/<agent>-hook.ts` | `src/hooklib.ts`, `config.ts` types | `<agent>.ts`, ledger, launch, liveask |
| `src/adapters/index.ts` | store adapters | hook adapters, ledger |
| `src/adapters/hook-index.ts` | hook adapters | store adapters, ledger, launch |
| `src/hooklib.ts` | `state/git.ts`, node fs | adapters, ledger, launch |
| `src/hook.ts` | `config.ts`, `adapters/hook-index.ts` | ledger, launch, liveask, picker, trust, prompt, store adapters |
| `src/ledger.ts`, `src/launch.ts` | `adapters/index.ts` | per-agent store parsers |
| `src/hooks.ts` | `adapters/hook-index.ts`, `hooklib.ts` | per-agent install bodies |

`src/config.ts` keeps PATH lookup, Kalaga home, hook-config YAML, and limit-pattern list. It re-exports `AGENTS` and `AGENT_ORDER` from the store registry so existing imports keep working. It does not embed vendor argv or store paths.

---

## 4. Contracts

```ts
interface UsageSnapshot {
  tokens: number;
  lastUsed: number | null;
  sessionHint: string | null;
}

interface VendorAdapter {
  key: AgentKey;
  config: AgentConfig;
  usage(repoDir: string): Promise<UsageSnapshot>;
  sessionFresh(repoDir: string, rec: { id: string; at: string }): Promise<boolean>;
  lastSessionText(repoDir: string): Promise<string>;
  resumeArgv(id: string): string[];
  liveAskArgv(prompt: string, sessionId: string | undefined, trust: boolean): string[];
}

interface VendorHookAdapter {
  key: AgentKey;
  relPath: string;
  install(repoDir: string, kalaBin: string, cfg: HookConfig): { gitignoreWarning: boolean };
  uninstall(repoDir: string): boolean;
  status(repoDir: string): { installed: boolean; events: string[]; error: string | null };
  /** Stop event: true when a nudge is allowed. PostToolUse / PreInvocation stay in hook.ts. */
  allowStopNudge(payload: Record<string, unknown>): boolean;
  formatOutput(event: string, nudge: string): Record<string, unknown>;
}
```

Shared JSON merge, symlink refusal, and `ensureGitignored` stay in `hooklib.ts`. Adapters call them. They do not reimplement them.

Session-id validation stays in `resumeArgv` (throw on an invalid id). `liveAskArgv` keeps today's Codex `headlessResumePrefix` behavior and only adds trust flags when `trust` is true.

`sessionFresh` keeps the 7-day TTL and today's fail-open rules (Cursor artifact walk, Grok sqlite errors).

Usage accounting stays as it is: Claude and Codex and Grok fresh tokens in a 5-hour window, Cursor file-count estimate, Antigravity tokens stay 0 with a session id when present.

---

## 5. Requirements

| ID | Requirement |
|----|-------------|
| A1 | `src/adapters/types.ts` exports `VendorAdapter`, `VendorHookAdapter`, and `UsageSnapshot` as in §4. The old sketch (`diagnoseStore`, calls to `installClaudeHooks` / `agyHooksStatus`) is gone. |
| A2 | `adapterFor(key)` returns the store adapter. `AGENTS` and `AGENT_ORDER` are built from that registry. `agentFor` / `loadAgents` still return copies and still throw on an unknown key. |
| A3 | `src/ledger.ts` `readLedger` and `sessionHintFor` call `adapter.usage` only. No `claudeUsage` / `grokUsage` / `cursorUsage` / `agyUsage` / `codexUsage` functions remain in `ledger.ts`. Exported helpers tests already import (`parseGrokTokenTotal`, `agySessionHint`, `codexSessionHint`, `repoPathVariants`, `normalizeEpochMs`) stay exported from the adapter or are re-exported from `ledger.ts`. |
| A4 | `sessionFresh` and `lastSessionText` in `src/launch.ts` delegate to the store adapter. `claudePlainFromJsonl` and `codexPlainFromJsonl` live in the Claude and Codex adapters and stay importable from `launch.ts` for existing tests. |
| A5 | `resumeArgv` / `liveAskArgv` behavior is unchanged and implemented on the adapter (live-ask may call `adapter.liveAskArgv`). |
| A6 | `installHooks` and `uninstallHooks` dispatch through a per-agent function table (no `if (agent === …)` chain). Nudge policy (`allowStopNudge`, `formatOutput`) lives in `src/adapters/<agent>-hook.ts`. Hook JSON merge bodies stay in `src/hooks.ts` in v1 because they share the local path/JSON helpers; `hooksStatus` still reads each vendor file directly. |
| A7 | `evaluateHook`'s Stop branches and `formatVendorOutput`'s per-agent JSON call `VendorHookAdapter.allowStopNudge` and `formatOutput`. Overlap suppression for Cursor/Grok loading Claude hooks stays correct (K26). |
| A8 | `src/hook.ts` does not import ledger, picker, launch, liveask, trust, or prompt. `kala _hook` does not load those modules (K1). |
| A9 | `npm test` passes, including FEAT-004 hook tests and FEAT-005 Codex tests. A registry test asserts every `AGENT_ORDER` key resolves both adapters and that `adapter.config.key` matches. |

---

## 6. Touch map

| File | Change |
|------|--------|
| `src/adapters/*.ts` | New store and hook adapters; sketch removed |
| `src/hooklib.ts` | Shared hook JSON / path helpers moved out of `hooks.ts` |
| `src/config.ts` | Vendor argv table removed; re-export registry |
| `src/ledger.ts`, `src/launch.ts`, `src/liveask.ts` | Dispatch only |
| `src/hooks.ts`, `src/hook.ts` | Install/uninstall table; nudge policy via hook adapters |
| `tests/run.ts` | A9 registry test |
| `docs/specs/INDEX.md` | ARCH-002 row |

**Pass:** A1–A9 met, `npm test` green.

**Not a pass:** adapters that only wrap functions still defined as `agent.key` switches in the core files.
