# Kalaga — Design specs

Living requirement documents for architecture, security, features, and ops.
These describe **what the product must do**. They are useful for serious
forks and reviewers.

Certification records (pass / waive evidence) live under
[`history/`](history/) — optional audit trail, not user documentation.

| ID | Version | Title | Status |
|----|---------|-------|--------|
| ARCH-001 | [v1](ARCH-001-product-architecture.v1.md) | Product architecture baseline | `locked` |
| ARCH-002 | [v1](ARCH-002-vendor-adapters.v1.md) | Vendor adapter contract | `done` |
| SEC-001 | [v1](SEC-001-security-remediation.v1.md) | Security remediation | `done` |
| OPS-001 | [v1](history/OPS-001-share-readiness.v1.md) | Share readiness (early framing) | `superseded` |
| OPS-001 | [v2](OPS-001-share-readiness.v2.md) | Share readiness | `done` |
| OPS-002 | [v1](OPS-002-ci.v1.md) | CI for `npm test` | `done` |
| OPS-003 | [v1](OPS-003-cross-platform.v1.md) | Cross-platform PATH | `done` |
| OPS-004 | [v1](OPS-004-cli-arg-parsing.v1.md) | Scoped CLI flag parsing & state payload preservation | `done` |
| FEAT-001 | [v1](FEAT-001-post-exit-handoff.v1.md) | Evidence-tiered post-exit handoff | `done` |
| FEAT-002 | [v1](FEAT-002-session-capture-resume.v1.md) | Session capture + `kala resume` | `done` |
| FEAT-003 | [v1](FEAT-003-handoff-state-protocol.v1.md) | Handoff state protocol + live-ask | `done` |
| FEAT-003 | [v2](FEAT-003-handoff-state-protocol.v2.md) | Handoff state protocol + live-ask hardening | `done` |
| FEAT-004 | [v1](FEAT-004-continuous-checkpointing.v1.md) | Continuous checkpointing via agent lifecycle hooks | `superseded` |
| FEAT-004 | [v2](FEAT-004-continuous-checkpointing.v2.md) | Continuous checkpointing via agent lifecycle hooks (review fixes) | `done` |
| FEAT-004 | [v3](FEAT-004-continuous-checkpointing.v3.md) | Cursor and Grok hooks + cross-vendor deduplication | `done` |
| FEAT-005 | [v1](FEAT-005-codex-adapter.v1.md) | OpenAI Codex CLI adapter | `done` (`CERT-010`) |
| FEAT-009 | [v1](FEAT-009-external-state.v1.md) | External state detect + absorb + steer | `done` (`CERT-011`) |
| FEAT-010 | [v1](FEAT-010-auto-gitignore.v1.md) | Auto-manage `.gitignore` | `done` (`CERT-012`) |
| OPS-006 | [v1](OPS-006-cli-surface-prune.v1.md) | CLI surface prune (extractor-only public surface) | `done` (`CERT-013`) |
| FEAT-011 | [v1](FEAT-011-pi-adapter.v1.md) | Pi coding agent adapter | `implemented` |
| FEAT-012 | [v1](FEAT-012-usage-ledger.v1.md) | Measured usage ledger (no invented ceiling) | `implemented` |
| FEAT-014 | [v1](FEAT-014-handoff-approval.v1.md) | Taker asks for approval or an override before starting | `implemented` |

Certify evidence: [`history/README.md`](history/README.md).

## Backlog ideas (unspecced)

| Idea | Notes |
|------|-------|
| npm / Homebrew (`OPS-005`) | Public registry distribution |
| Pluggable vendor adapters & `kala doctor` (`ARCH-002`) | Isolate per-CLI store/hook schemas |
| Gemini CLI (`gemini`) adapter | Future backlog (Enterprise Gemini Code Assist / API key users; individual tiers use `agy`) |
| Live-ask prompt polish | Only if live-ask often returns junk |
| `kala run --goal` | Parked last. Rejected public command (OPS-006): Kalaga does not author the project goal |
| `kala init --wire-docs` | Rejected. Kalaga state is opt-in: a CLI launched outside Kalaga is not bothered by it, and hooks stay inert without `.kala/state.yaml`. Want the state? Start with Kalaga as a habit. |

## Status legend

`draft` · `locked` · `in-build` · `certify` · `done` · `superseded`
