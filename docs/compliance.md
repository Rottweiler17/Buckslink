# BucksLink Compliance Gate & Regulatory Assessment

**Last Formally Reviewed:** 2026-10-23T02:26:00+05:30  
**Status:** ENFORCED & GATED  
**Scope:** Milestone 4 (Identity, Tenancy, RBAC & Compliance Gate)

---

## 1. Executive Policy & Operating Principles

BucksLink operates under strict fail-closed compliance guardrails designed to respect platform terms of service, user privacy rights, multi-tenant financial data confidentiality, and regulatory constraints on algorithmic trading execution.

The primary compliance directives are:
1. **Telegram AI/ML Processing Prohibition:** Strictly zero transmission, embedding, prompt engineering, or model inference using Telegram platform data.
2. **Synthetic Fixtures Isolation:** Test suites and development environments must rely exclusively on synthetic fixtures; real Telegram sessions, personal telephone numbers, or private user messages are never committed or replayed in test runs.
3. **Broker Execution Prohibition:** Zero live broker API keys, MT5 SDK calls, trade order execution paths, or hidden routing logic exist in Milestones 1 through 4. All risk sizing and trade evaluations remain strictly deterministic, simulation-only calculations.
4. **Multi-Tenant Data Sovereignty:** Financial market commentary, trade intents, and observatory records are isolated within workspace boundaries with cryptographically enforced Role-Based Access Control (RBAC).

---

## 2. Formal Telegram Platform Terms Assessment

### 2.1 Explicit AI/ML Prohibition
The [Telegram API Terms of Service (clause 1.3)](https://core.telegram.org/api/terms) explicitly prohibit using data retrieved from Telegram to:
> *"train, fine-tune, or otherwise develop, enhance, or deploy artificial intelligence, machine learning, or similar technologies."*

- **BucksLink Architecture Response:** The signal engine relies **entirely** on deterministic, local lexical and grammar parsing (`services/signal-engine/src/parser.ts` and `services/signal-engine/src/context-resolver.ts`).
- **No Third-Party AI APIs:** No calls to OpenAI, Google Gemini, Anthropic, or local open-weights LLMs are permitted or integrated for message parsing.
- **Reference Product Clarification:** While commercial reference applications may advertise AI or vision-assisted parsing, BucksLink formally maintains this restriction as an absolute compliance invariant.

### 2.2 Personal Account & MTProto Client Constraints
Under Telegram developer guidelines:
- Developers must generate and maintain their own `api_id` and `api_hash` under their own verified Telegram accounts.
- Third-party sharing of account session strings or authentication tokens is strictly forbidden.
- Bulk scraping, message forwarding without attribution, or unsolicited automated messaging is classified as platform abuse.
- Ingestion must remain passive, strictly read-only, and bounded to explicitly allowlisted channels/chats where the account holder possesses legitimate membership.

---

## 3. Broker & MetaTrader 5 (MT5) Execution Gate

### 3.1 Simulation-Only Isolation
Under `AGENTS.md` and `Project.md`:
- Milestones 1 through 4 are strictly read-only and simulation-only.
- The `/api/simulation/evaluate` endpoint computes hypothetical position sizes, risk distances, and lot quantization. It has no network socket, DLL, or RPC connection to any broker or MetaTrader 5 terminal.
- Live trading execution, automated order routing, and broker account manipulation are disallowed until future milestones (Milestone 6) after dedicated legal, capital, and risk management reviews.

---

## 4. Multi-Tenant Tenancy & Access Control Compliance Gate

### 4.1 Tenancy Isolation
- Financial signals, trade recommendations, and channel allowlists contain proprietary intellectual property and confidential trading strategy information.
- All sources, messages, signal observations, and simulation requests are tenant-scoped to specific `workspace_id` identifiers.
- Cross-workspace queries are blocked at both the API and database levels (returning `404 Not Found`).

### 4.2 Role-Based Access Control (RBAC) Gate
Access is governed by three hierarchical roles:
1. **`VIEWER`**: Read-only observation of parsed signals, message timelines, simulation instruments, and service health. Denied from evaluating hypothetical simulations or modifying sources.
2. **`OPERATOR`**: Permitted to run hypothetical simulations, ingest test fixtures, and inspect telemetry. Denied from changing workspace administration or membership.
3. **`ADMIN`**: Permitted to configure source allowlists, manage workspace members, and update operational thresholds.

### 4.3 Session & Credential Hygiene
- Password hashing uses salted, constant-time `scrypt` key derivation (`crypto.scryptSync` with 16-byte random salts).
- Session tokens use cryptographically signed HMAC-SHA256 bearer tokens with explicit millisecond expiration timestamps.
- Passwords, salts, password hashes, and database connection strings are strictly omitted from API JSON serialization and error logs.
- Revocation of a session (`POST /api/auth/logout`) immediately invalidates subsequent authentication attempts fail-closed.

---

## 5. Deployment Pre-Flight Checklist

Before enabling live data ingestion or multi-tenant deployment, operators must satisfy the following checklist:

| Verification Item | Requirement | Verification Method | Status |
| :--- | :--- | :--- | :--- |
| **Telegram Terms Re-check** | Confirm no alteration to Telegram AI prohibition | Review `https://core.telegram.org/api/terms` | VERIFIED |
| **Deterministic Parsing Only** | Ensure no AI LLM calls exist in parser | Static analysis across `signal-engine` | VERIFIED |
| **No Broker Credentials** | Verify absence of MT5 login/password in env | Code and env audit | VERIFIED |
| **Synthetic Fixtures** | Ensure tests run without live account login | `npm test` & `npm run test:integration` | VERIFIED |
| **RBAC Enforcement** | Verify 401/403 fail-closed responses | `tests/auth-rbac.test.ts` | VERIFIED |
| **Workspace Isolation** | Confirm zero cross-tenant leakage | `tests/auth-rbac.test.ts` | VERIFIED |
| **Password & Secret Hygiene**| Confirm password hashes never leaked in API | Auth suite assertions | VERIFIED |
