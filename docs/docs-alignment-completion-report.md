# Completion Report — Documentation Alignment (Post-5A)

**Date:** 2026-12-17
**Scope:** Bring the docs in line with the code at `development`. **Documentation only:** no code, schema, data or configuration changed.

## Files

| File | Change |
|---|---|
| `docs/decisions/ADR-002-telegram-client-in-node-api.md` | **New.** Records, retroactively, that GramJS runs in the Node API instead of a Python/Telethon listener. Covers security consequences, the requirement for a separate worker in 5B, and the milestone numbering mismatch with `Project.md`. |
| `docs/decisions/ADR-001-architecture.md` | Status line: "superseded in part by ADR-002". The original text is unchanged. |
| `docs/architecture.md` | Rewritten to describe the real topology, request security, Telegram flow, fixture-fed signal pipeline, the D1 gap and what is out of scope |
| `docs/data-model.md` | Covers all 11 tables across migrations 001–005, sensitive columns and lifecycle rules (previously only migration 001) |
| `docs/feature-matrix.md` | Statuses refreshed. Adds an "implemented, not live-verified" status for the Telegram features. |
| `docs/functional-parity-roadmap.md` | Milestone status table and repository-vs-`Project.md` numbering. "Next milestone: not selected (owner decision)" plus the 5B entry gate. |
| `docs/implementation-plan.md` | Checkboxes updated. Python/Telethon marked superseded. |
| `docs/runbooks.md` | All five migrations with cautions; integration-test procedure and leftover check; Telegram connection runbook (replaces "not yet implemented") |
| `docs/postgresql-local-setup-guide.md` | Applies all five migrations and checks for 11 tables; `AUTH_SECRET`; notes that `/health` Telegram status is static |
| `docs/compliance.md` | New §6 Milestone 5A addendum: data touched and stored, mapping to the gates, open items. **States plainly that no fresh Telegram-terms review was performed.** |
| `docs/milestone-5a-status.md` | **New.** 5A close-out checklist, open owner decisions, 5B entry gate |
| `README.md` | Rewritten for the current state, setup and limitations |

## Accuracy notes

* **Statements were checked against the code and migrations**, for example:
  * 002–005 are idempotent and 001 is not;
  * 003 resets the seeded passwords;
  * `/health` reports a static `telegram` field;
  * `user_sessions.token_hash` holds the session ID.
* **Historical reports were not edited.** The milestone reports and audit reports remain as written.
* **Not updated:** `docs/security.md` §9 still says "Milestone 5" for MT5 demo reconciliation (`Project.md` numbering). This is minor; it is covered by the numbering note in ADR-002.
