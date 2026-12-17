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

## Current Milestone Status (updated 2026-12-17)

Repository milestone numbers differ from `Project.md` §16 (see [ADR-002](decisions/ADR-002-telegram-client-in-node-api.md#milestone-numbering-note)).

| Repository milestone | Roadmap phase | Status |
| --- | --- | --- |
| M1: read-only observatory and dashboard | 0–1 | Complete |
| M2: signal interpretation, context, revisions | 1 | Complete (fixture-fed) |
| M3: simulation-only risk engine | 5 | Complete |
| M4: identity, tenancy, RBAC | 2 | Complete. Hardened 2026-12-17: auth enforced by default, CSRF guards, dashboard sign-in. |
| M5A: Telegram connection and channel discovery | 4 (connection and source picker only) | **✅ Closed 2026-12-17.** The real-account test passed. See [milestone-5a-status.md](milestone-5a-status.md). |
| M5B: Telegram message ingestion | 4 | **Entry gates met on 2026-12-17** (terms signed off, ADR-003 accepted, retention approved, D1 fixed). **Implementation not started; awaiting the owner's go-ahead.** |

## Next milestone

**Not selected.** The owner chooses the next milestone.

If the owner chooses **Milestone 5B (allowlisted message ingestion)**, its entry gate is:
1. ~~M5A closed.~~ ✅ Done 2026-12-17. The open owner decisions in `milestone-5a-status.md` §3 should still be answered.
2. A formal re-review of the current Telegram API terms for passive reading of allowlisted channels, recorded in `compliance.md`.
3. An ADR for the ingestion worker boundary (separate process; see ADR-002 consequences).
4. ~~A fix for audit finding D1: Postgres `ingest()` must be workspace-scoped.~~ ✅ Done 2026-12-17.

Out of scope regardless: live MT5 execution, broker credentials, order placement, AI processing of Telegram data, and unauthorized scraping.
