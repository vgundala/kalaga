# CERT-010 — Certification of FEAT-005 v1

| Field | Value |
|-------|-------|
| **ID** | CERT-010 |
| **Version** | v1 |
| **Status** | `final` |
| **Date** | 2026-12-01 |
| **Certifier** | Technical lead |
| **Builder** | Cursor agent (cf046e8 + certify fix) |
| **Spec under test** | FEAT-005 v1 → [`FEAT-005-codex-adapter.v1.md`](../FEAT-005-codex-adapter.v1.md) |
| **Git ref** | `cf046e8` (Codex land) + working tree certify fixes |

---

## 1. Verdict

**Final verdict: `pass`**

All `FEAT-005` requirements (`C1`–`C5`) are `met`. No waivers.

---

## 2. Requirement matrix

| ID | Result | Evidence |
|----|--------|----------|
| C1 | met | `src/config.ts` `AGENTS.codex` + `AGENT_ORDER`; tests `codex: config, resumeArgv…` |
| C2 | met | `resumeArgv` / `liveAskArgv` with `headlessResumePrefix`; same test |
| C3 | met | `src/ledger.ts` / `src/launch.ts` Codex sqlite+rollout; test `codex: SQLite + rollout…` |
| C4 | met | `src/hooks.ts` Codex install/status/uninstall; test `codex: hooks install…` |
| C5 | met | `tests/run.ts` FEAT-005 section; README / `--help` list Codex |

---

## 3. Verification

- `npm test` → **117 passed, 0 failed** (includes FEAT-005 section).

---

## 4. Waivers

None.

---

## 5. ARCH-001 Compliance

- Zero runtime deps; Node stdlib only.
- No shell spawn for Codex store reads beyond existing spawn patterns for CLIs.
