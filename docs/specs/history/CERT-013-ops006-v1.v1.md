# CERT-013 — Certification of OPS-006 v1

| Field | Value |
|-------|-------|
| **ID** | CERT-013 |
| **Version** | v1 |
| **Status** | `final` |
| **Date** | 2026-12-01 |
| **Certifier** | Technical lead |
| **Builder** | Cursor agent (cf046e8 prune + certify fix removing `kala state`) |
| **Spec under test** | OPS-006 v1 → [`OPS-006-cli-surface-prune.v1.md`](../OPS-006-cli-surface-prune.v1.md) |
| **Git ref** | `cf046e8` + certify fix tree |

---

## 1. Verdict

**Final verdict: `pass`**

All `OPS-006` requirements (`P1`–`P6`) are `met`. No waivers.

---

## 2. Requirement matrix

| ID | Result | Evidence |
|----|--------|----------|
| P1 | met | No `case 'state'` / `doState`; `kala state …` → help + exit 2; test `OPS-006: kala state is removed…` |
| P2 | met | `kala why` / `agents` / `--strict-state` absent; unknown flag exit 2; thin-state warns only |
| P3 | met | `STANDING_ORDERS` and cold-start stderr have no `kala state goal` nudges |
| P4 | met | `blankState().goal` says coding CLI owns the goal; Kalaga extracts |
| P5 | met | `package.json` dropped `why` script; README surface table matches OPS-006; FEAT-003 / OPS-004 amended |
| P6 | met | Tests rewritten; `isSelfEdit` still treats literal `kala state` tool strings as self-edits |

---

## 3. Verification

- `npm test` → **117 passed, 0 failed**.

---

## 4. Waivers

None.

---

## 5. ARCH-001 Compliance

- Public surface limited to orchestrator verbs; no new deps.
