# Feature matrix

Status meanings: **implemented and tested** = code plus tests actually passing in this repository; **partially implemented** = a bounded slice exists but acceptance criteria remain open; **documented only** = design/docs without functional feature; **not implemented** = absent; **blocked** = intentionally prevented by safety/compliance/dependency; **unknown** = public/private behavior cannot be verified from legitimate access.

| Area | Status | Current evidence / qualification |
| --- | --- | --- |
| Fixture source allowlisting | implemented and tested | Fixture/API tests cover enable/disable and refusal of unallowlisted events. |
| Fixture message deduplication and revisions | implemented and tested | `tests/ingestion.test.ts` and repository/API tests cover the local fixture flow. |
| PostgreSQL repository code | implemented and tested | Migration 001 applied, schema validated, transactions, concurrency, and restart recovery verified against live local PostgreSQL. |
| Persistent PostgreSQL observatory | implemented and tested | PostgreSQL service provisioned locally; isolated-schema integration tests verified all 5 tests passing on 127.0.0.1:5432. |
| Deterministic text signal parser | partially implemented | Supported basic BUY/SELL, limit/stop, SL/TP patterns have unit tests; no complete grammar/context lifecycle. |
| Signal persistence and revisions | documented only | Schema exists but API/repository do not create/query `signals` or `signal_revisions`. |
| Context resolution / follow-up proposal | not implemented | Reply reference is stored; no resolver or review model exists. |
| Dashboard overview | implemented and tested | Responsive dark-theme dashboard displays real-time health, runtime mode, storage status, and telemetry counters with auto-refresh. |
| Sources manager / timeline / signal review UI | implemented and tested | Filterable message timeline, deterministic signal observations, parameter cards, evidence spans, warnings, and source allowlist management form (`PUT /api/sources`). |
| Real Telegram listener | blocked | No Python/Telethon runtime or authorized session; compliance gate remains mandatory. |
| AI/OCR for Telegram messages | blocked | Current Telegram API Terms prohibit AI/ML use of Telegram-platform data. |
| Other source adapters | not implemented | No Discord, TradingView, email, or webhook adapter. |
| Authentication, workspaces, RBAC | not implemented | Local development API only; remote deployment is not authorized. |
| Broker accounts, risk engine, sizing | not implemented | No credentials, accounts, policies, or order-intent model. |
| Order/execution/trade management | blocked | Explicitly disallowed in Milestone 1; no endpoint or SDK capability exists. |
| Execution logs, latency, analytics | documented only | Basic health endpoint only; no audit/telemetry model. |
| API keys, OpenAPI, rate limiting, SSE | not implemented | Local API is unauthenticated and intentionally narrow. |
| Outgoing webhooks | not implemented | No delivery, signing, or retry implementation. |
| MCP / AI assistant | blocked | No MCP surface; execution and Telegram-data AI prohibited. |
| Subscription, billing, plans, partners | not implemented | No identity/entitlement/payment foundation. |
| Calculators | not implemented | No separate calculator module or market-data policy. |
| Trust/status/legal operational controls | documented only | Local security/compliance/runbooks exist; no production control evidence. |
| Public reference private functionality | unknown | No authenticated reference-site access was provided or attempted. |
