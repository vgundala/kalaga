# CERT-011 — Certification of FEAT-009 v1

| Field | Value |
|-------|-------|
| **ID** | CERT-011 |
| **Version** | v1 |
| **Status** | `final` |
| **Date** | 2026-12-01 |
| **Certifier** | Technical lead |
| **Builder** | Cursor agent (cf046e8 + certify fix) |
| **Spec under test** | FEAT-009 v1 → [`FEAT-009-external-state.v1.md`](../FEAT-009-external-state.v1.md) |
| **Git ref** | `cf046e8` + rename/absorb-path fix |

---

## 1. Verdict

**Final verdict: `pass`**

All `FEAT-009` requirements (`E1`–`E5`) are `met`. No waivers.

---

## 2. Requirement matrix

| ID | Result | Evidence |
|----|--------|----------|
| E1 | met | `externalStateFiles` in `src/state/state.ts`; tests detect + no false positives on `config.yaml` |
| E2 | met | `mergeExternalState` freshness/union rules; test `external-merge` |
| E3 | met | `absorbExternalState` only on post-exit (`refreshState` with `deadKey`), `doInit`, and `doSwitch` handoff seam — not on cold `refreshState(null)` before first `runAgent` |
| E4 | met | `externalStateInjectLine` + `externalStateNotice`; inject test names external file |
| E5 | met | No `foreignState*` exports; tests use `external*` |

---

## 3. Verification

- `npm test` → **117 passed, 0 failed**.

---

## 4. Waivers

None. Global (`~/`) instruction scans remain out of scope by design.

---

## 5. ARCH-001 Compliance

- Fail-soft absorb (`try/catch`); size caps 512 KiB / 1 MiB; no new deps.
