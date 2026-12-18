# Feature matrix

*Updated 2026-12-17 against `development`. Test baseline: `npm test` 82/82 and `npm run test:integration` 16/16, both run 2026-12-17.*

Status meanings:

| Status | Meaning |
|---|---|
| **implemented and tested** | Code plus passing tests in this repository |
| **implemented, not live-verified** | Code and tests pass, but it has not yet been exercised against the real external service |
| **partially implemented** | A bounded slice exists; acceptance criteria remain open |
| **documented only** | Design or docs exist, but no functional feature |
| **not implemented** | Absent |
| **blocked** | Intentionally prevented by safety, compliance or a dependency |
| **unknown** | Cannot be verified from legitimate access |

| Area | Status | Current evidence / qualification |
| --- | --- | --- |
| Source allowlisting | implemented and tested | Fixture and Postgres repositories, `PUT /api/sources`, and channel selection; workspace-scoped upsert |
| Message deduplication and edit revisions | implemented and tested | Unit tests; Postgres integration tests cover duplicates, edits, concurrency, rollback and restart |
| PostgreSQL persistence (migrations 001–005) | implemented and tested | The integration suite applies all 5 migrations in a throwaway schema |
| Deterministic signal parser | implemented and tested | `services/signal-engine/src/parser.ts`; documented formats only, with `UNCLASSIFIED` for anything unsupported |
| Context resolution and signal lifecycle/revisions | implemented and tested | Context resolver handles BREAKEVEN, MODIFY_SL, PARTIAL_CLOSE, CLOSE and CANCEL, and refuses actions on terminal signals; Postgres-tested |
| Simulation-only risk engine | implemented and tested | `services/risk-engine`; `POST /api/simulation/evaluate` (OPERATOR and above); no broker connectivity |
| Identity, workspaces, RBAC, sessions | implemented and tested | Login, logout, me, change-password; revocable sessions; auth enforced by default |
| Dashboard sign-in | implemented and tested | httpOnly cookie session; browser-verified in fixture mode |
| Password change UI, user management, password reset delivery | not implemented | Change-password is API-only; reset returns a uniform message but sends nothing |
| Telegram account connection (phone, code, 2FA) | implemented and tested | GramJS adapter; flow-stage routing, cancel, 5-attempt cap, rate limits. Automated tests use the mock adapter; the owner's live real-account test passed on 2026-12-17. |
| Telegram channel discovery | implemented and tested | Up to 1,000 dialogs with truncation reporting; metadata only. Live-verified 2026-12-17. |
| Telegram disconnect | implemented and tested | Remote LogOut plus a transactional local cleanup. Live-verified 2026-12-17: the session was removed from Telegram Devices and the database cleanup was confirmed. |
| Continuous Telegram ingestion (listener) | blocked | Milestone 5B needs owner approval, a formal Telegram-terms re-review, a worker ADR, and the D1 ingest workspace fix |
| AI/OCR for Telegram messages | blocked | Telegram API Terms prohibit AI/ML use of Telegram data; see `compliance.md` |
| Dashboard observatory (health, signals, timeline, filters) | implemented and tested | Fed by fixtures, or by the 5B ingestion worker once it is enabled |
| Ingestion status (`/health`, Message Ingestion panel, gaps) | implemented and tested (5B step 5) | Heartbeat-based; live behaviour checked in the step 6 owner test |
| Audit/event log | not implemented | No audit trail of admin or Telegram actions |
| Other source adapters (webhook, Discord, TradingView) | not implemented | Each needs its own terms review |
| Broker accounts, order intents, execution | blocked | Not authorized; no endpoint or SDK exists |
| Execution logs, latency, analytics | not implemented | Health endpoint only |
| API keys, OpenAPI, SSE | not implemented | Bearer sessions only |
| Rate limiting | partially implemented | Login, reset, Telegram send-code and sync; in-memory and per-process |
| Outgoing webhooks, MCP/AI assistant, billing, calculators | not implemented / blocked | Out of scope |
| Public reference private functionality | unknown | No authenticated reference-site access was used |
