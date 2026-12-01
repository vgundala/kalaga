# CERT-012 — Certification of FEAT-010 v1

| Field | Value |
|-------|-------|
| **ID** | CERT-012 |
| **Version** | v1 |
| **Status** | `final` |
| **Date** | 2026-12-01 |
| **Certifier** | Technical lead |
| **Builder** | Cursor agent (cf046e8 + certify fix) |
| **Spec under test** | FEAT-010 v1 → [`FEAT-010-auto-gitignore.v1.md`](../FEAT-010-auto-gitignore.v1.md) |
| **Git ref** | `cf046e8` |

---

## 1. Verdict

**Final verdict: `pass`**

All `FEAT-010` requirements (`G1`–`G4`) are `met`. No waivers.

---

## 2. Requirement matrix

| ID | Result | Evidence |
|----|--------|----------|
| G1 | met | `ensureGitignored` in `src/state/git.ts` returns created/appended/ok/none |
| G2 | met | `doInit` ensures `.kala/`; stderr created/appended notices |
| G3 | met | `ensureHookGitignored` in `src/hooks.ts`; tests match `added … to .gitignore` |
| G4 | met | Hooks/init/Codex tests assert `.gitignore` entries |

---

## 3. Verification

- `npm test` → **117 passed, 0 failed**.

---

## 4. Waivers

None.

---

## 5. ARCH-001 Compliance

- Never throws; symlink `.gitignore` → `'none'` + warning only.
