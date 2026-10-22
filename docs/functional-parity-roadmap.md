# Functional parity roadmap

## Guardrails

BucksLink's master specification and `AGENTS.md` prevail over public-reference parity with PipSync. The present product is a read-only observatory: no broker credentials, order execution, modification, close action, AI processing of Telegram-platform data, or real Telegram authorization is in scope. Public reference capabilities are therefore a discovery catalogue, not authorization to implement them.

## Dependency and risk order

| Phase | Backend and integration work | Frontend work | Dependencies / risk gate | Value |
| --- | --- | --- | --- | --- |
| 0. Proven persistence foundation | Provision disposable PostgreSQL; execute migration and the existing integration suite; make repository migrations/recovery operational; add source/message/signal query model. | None beyond developer diagnostics. | PostgreSQL service and least-privilege test role. | Critical: turns fixtures into trustworthy persisted observations. |
| 1. Read-only observatory core | Persist deterministic parser observations/revisions; context-link proposals; source lifecycle/status; API pagination/filtering; audit/error event model. | Overview, source manager, message timeline, signal observations, review/ambiguity queue; all show clear read-only/fixture/postgres state. | Phase 0; auth design before any remote deployment. | Highest immediate user value without external execution risk. |
| 2. Identity and tenancy | Workspace, user, role, session, API authorization, audit/event retention; OpenAPI documentation. | Login, workspace switcher, role-aware settings, account/export/deletion views. | Threat model, secret/session management, legal privacy policy. | Required before shared/remote use, API keys, or admin configuration. |
| 3. Compliant non-Telegram source adapters | Signed webhook source with idempotency, rate limit, source-specific policy; Discord/TradingView only after their terms review. | Source wizard and inbound event diagnostics. | Separate provider terms/security review. | Extends read-only observatory without Telegram AI conflict. |
| 4. Telegram listener decision | If current terms and owner authorization allow: authorized local listener, explicit allowlist, recovery checkpoints, no AI. Otherwise retain fixture/non-Telegram adapters. | Connection status and source picker only after legitimate access. | Formal compliance re-review, owner credentials/session handled locally, Python runtime. | Important but blocked for AI-assisted parity; never bypass the gate. |
| 5. Simulation and risk research | Decimal calculator/risk simulation, forward-test ledger, policy explanations; no broker connector. | Risk simulator, source quality and replay views. | Instrument/market data rights; risk specification. | Enables safe evaluation and future execution design. |
| 6. Future broker/demo execution | Isolated demo-only adapters, intents, reconciliation, fills, idempotency, audit and kill switches. | Explicit simulation/demo state, execution evidence. | Separate approved milestone, legal/security review, demo accounts, operational monitoring. | High risk; not available in Milestone 1. |
| 7. Ecosystem/product operations | API keys, outgoing webhooks, reports, notification outbox, calculators, subscription/partner/status features. | Developer settings, webhook delivery log, billing/partner/status pages. | Tenant/auth/audit foundation; commercial/legal decisions. | Valuable after core safety and tenancy are real. |
| 8. AI/MCP assessment | Only non-Telegram, legally approved use cases; read-only tools first. | Assistant/MCP configuration and audit UX. | Explicit product/legal approval. Telegram data remains excluded while current terms prohibit AI/ML use. | Optional and high risk. |

## Frontend versus backend sequencing

- Build visual shells only where backed by an honest state model. A dashboard card must say unavailable/empty rather than imitate live balances, trades, or latency.
- Backend data contracts, migrations, filtering, authorization and audit precede dynamic UI. The immediate dashboard work belongs in Phase 1 after the source/message/signal query model exists.
- Broker, billing, and MCP screens are later product areas; creating a screenshot-like page without the underlying permission/audit behavior is explicitly not parity.

## Single highest-priority next milestone

**Milestone: Verified PostgreSQL-backed Read-only Observability.**

Complete the existing persistence path against a disposable PostgreSQL service, persist deterministic signal observations and revisions, and expose them in a real message/signal timeline with truthful health/source states. This is the highest-priority milestone because it closes the gap between the current fixture demonstration and an auditable observatory while preserving the safety boundary.

Dependencies:

1. A disposable PostgreSQL database and a test role that can create/drop schemas.
2. Successful `npm run test:integration` execution; until that happens PostgreSQL behavior remains unproven.
3. A migration for persisted parser observations and read query/filter support.
4. Local-only API configuration and, before remote deployment, authentication/RBAC design.

Out of scope: real Telegram login, AI/OCR of Telegram content, broker credentials, order routing, MCP write tools, and every execution/billing feature.
