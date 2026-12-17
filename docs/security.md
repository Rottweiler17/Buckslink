# BucksLink Security Architecture & Hardening Specifications

## 1. System Security Boundaries & Trust Architecture

BucksLink enforces strict boundary controls across all tiers:
- **Telegram Ingestion Layer:** The ingestion service operates purely as a local, read-only observer. Source selection is controlled via an explicit source allowlist where new sources default to disabled. Ingestion parsing treats all third-party message content as untrusted input. No arbitrary code execution or unvalidated command dispatch paths exist.
- **Simulation Isolation:** Signal evaluation, position sizing, and risk enforcement execute entirely within a deterministic sandbox (`DeterministicRiskEvaluator`). No external broker connections, order placement APIs, or live execution SDKs are connected.
- **Network Boundaries:** By default, the API binds strictly to `127.0.0.1`. Remote deployments require a reverse proxy (e.g. Nginx/Envoy), strict TLS termination, authenticated users, role-based authorization, and origin-validated CORS.

---

## 2. Multi-Tenancy & Workspace Data Isolation

All application data is strictly scoped by workspace:
- **Tenant Partitioning:** All messages, signals, revisions, and sources belong to a specific `workspace_id`.
- **Server-Side Enforcement:** Isolation is enforced in every database query and repository method, never delegated to client-side filtering:
  - `GET /api/messages`: Returns only messages associated with the authenticated user's active workspace.
  - `GET /api/signals`: Filters signals strictly by `auth.workspaceId`.
  - `GET /api/signals/:id`: Cross-workspace lookups fail closed with `404 Not Found` to prevent tenancy enumeration.
  - `PUT /api/sources`: Scoped to `auth.workspaceId`, preventing cross-tenant configuration tampering.
  - `GET /api/workspaces`: Lists only workspaces where the authenticated user has verified membership.

---

## 3. Authentication & RBAC Hierarchy

Access control is enforced on the server across all data endpoints:

### Role Hierarchy
$$\text{VIEWER (Level 1)} \subset \text{OPERATOR (Level 2)} \subset \text{ADMIN (Level 3)}$$

| Role | Permissions | Guarded Endpoints |
| :--- | :--- | :--- |
| **VIEWER** | Read messages, view signals, query simulation instruments, read profile | `GET /api/messages`<br>`GET /api/signals`<br>`GET /api/signals/:id`<br>`GET /api/simulation/instruments`<br>`GET /api/auth/me`<br>`GET /api/workspaces` |
| **OPERATOR** | All VIEWER privileges plus hypothetical simulation evaluation | `POST /api/simulation/evaluate` |
| **ADMIN** | All OPERATOR privileges plus source allowlist configuration and system administration | `PUT /api/sources` |

Public probe: `GET /health` remains unauthenticated for external liveness and storage readiness monitoring.

---

## 4. Credential Management, Password Policies, & Production Lockout

### Password Hashing
- Utilizes `node:crypto` standard `scryptSync` with a unique, cryptographically random 16-byte salt per user.
- Password hashes are stored formatted as `scrypt$<salt_hex>$<derived_key_hex>`.
- Verification utilizes `crypto.timingSafeEqual` over the derived key buffer to neutralize timing attack vectors.
- Password hashes are strictly omitted from all API responses and log outputs.

### Password Strength & Complexity
- Minimum 8 characters, maximum 128 characters.
- Must not be empty or whitespace-only.

### Production Development Credential Lockout
To prevent default development credentials from persisting in production environments:
- When `NODE_ENV === 'production'`:
  - Seeded test accounts ending in `@buckslink.local` or seeded UUIDs fail closed with HTTP 403 `DEV_CREDENTIALS_DISALLOWED_IN_PRODUCTION`.
  - Default development passwords (`Password123!`, etc.) are rejected fail-closed.
  - The default development `AUTH_SECRET` is rejected at configuration parsing time.
  - `AUTH_ENFORCED=true` is strictly required.

---

## 5. Rate Limiting & Brute Force Defense

Authentication routes are protected by sliding-window rate limiters (`InMemoryRateLimiter`):
- **Target Endpoints:** `POST /api/auth/login` and `POST /api/auth/reset-password`.
- **Default Policy:** Maximum 5 failed attempts per 60,000 ms sliding window per client IP address.
- **Fail-Safe Response:** Returns HTTP 429 Too Many Requests with:
  - Header: `Retry-After: <seconds>`
  - Body: `{ error: 'too many requests', code: 'RATE_LIMIT_EXCEEDED', retryAfterSeconds: N }`
- **Reset Behavior:** A successful authentication immediately clears the failure counter for that client IP.

---

## 6. Session Lifecycle & Credential-Change Revocation

### Token Design
- URL-safe tokens signed using HMAC-SHA256 (`alg: 'HS256'`).
- Payload contains `sessionId`, `userId`, `workspaceId`, `role`, `issuedAt`, and `expiresAt` (24-hour lifetime).
- Signatures verified with constant-time equality check (`crypto.timingSafeEqual`).

### Per-Request Session Validation
On every protected endpoint, the server validates:
1. JWT format and HMAC signature validity.
2. Token expiration (`Date.now() > payload.expiresAt` $\rightarrow$ `401 SESSION_EXPIRED`).
3. Persistent session record in `user_sessions`:
   - If the session does not exist or `revoked_at` is set $\rightarrow$ `401 SESSION_REVOKED`.
   - If the database `expires_at` is in the past $\rightarrow$ `401 SESSION_EXPIRED`.

### Immediate Revocation on Credential Change
When a user updates their password via `POST /api/auth/change-password`:
1. Current password must verify against stored hash (`401 INVALID_CURRENT_PASSWORD` on mismatch).
2. New password must pass strength checks and development password prohibition.
3. Password hash is updated in the database.
4. **All active sessions** across all devices for that user ID are immediately revoked (`revokeAllUserSessions`).
5. A single fresh session and token are issued to the active caller. All previous tokens become immediately invalid.

### Password Reset Foundation
- `POST /api/auth/reset-password`: Returns a uniform safe message (`"If the account exists, password reset instructions have been dispatched."`) regardless of whether the email exists, preventing account enumeration attacks. Rate limited by client IP.

---

## 7. Transport Security, CORS, CSRF, & Headers

### Security Headers
All API responses attach mandatory security headers:
- `X-Content-Type-Options: nosniff`: Prevents MIME-type sniffing.
- `X-Frame-Options: DENY`: Prevents UI redressing and clickjacking.
- `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`: Enforces zero unauthorized script or frame execution.
- `Referrer-Policy: strict-origin-when-cross-origin`: Restricts referrer disclosure across origins.
- `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`: Attached in production mode.

### CORS Policy
- Configurable via `CORS_ALLOWED_ORIGINS` (comma-separated).
- **Default (2026-12-17): `http://localhost:3000,http://127.0.0.1:3000`.** The previous default of `*` was removed; a wildcard must now be configured explicitly.
- A request whose `Origin` matches receives `Access-Control-Allow-Origin: <origin>` and `Vary: Origin`.

### Authentication Defaults
- `AUTH_ENFORCED` defaults to **true** (`services/api/src/config.ts`, `createObservatoryApi`). Anonymous requests receive `401`.
- `AUTH_ENFORCED=false` (anonymous requests treated as workspace ADMIN) is accepted **only in fixture mode**; postgres mode refuses to start with it.
- Postgres mode also refuses the built-in development `AUTH_SECRET` or any secret shorter than 32 characters.
- Boolean environment flags (`AUTH_ENFORCED`, `TRUST_PROXY`) are parsed strictly: `true/false, 1/0, yes/no, on/off`. (Previously `z.coerce.boolean()` turned the string `"false"` into `true`.)

### CSRF Protections
Layered, because `AUTH_ENFORCED=false` fixture mode has no bearer token to rely on:
1. **API mutation guard** (`checkMutationGuards` in `services/api/src/server.ts`), applied to every POST/PUT/PATCH/DELETE:
   - A request carrying an `Origin` header that is not in `CORS_ALLOWED_ORIGINS` is refused with `403 ORIGIN_NOT_ALLOWED`. Server-to-server callers (the dashboard proxy) send no `Origin`.
   - A request with a body must declare `Content-Type: application/json`, otherwise `415 UNSUPPORTED_MEDIA_TYPE`. This blocks cross-site "simple" requests (text/plain, form encodings) that need no CORS preflight.
2. **Bearer tokens on the API.** Browsers cannot attach a custom `Authorization` header cross-site without a CORS preflight, which only allowed origins pass.
3. **Dashboard session cookie.** The dashboard stores the API token only in the `buckslink_session` cookie: `httpOnly`, `SameSite=Strict`, `Secure` in production, expiring with the API session. Browser JavaScript never sees the token, and nothing is written to localStorage or sessionStorage.
4. **Dashboard origin check** (`apps/dashboard/lib/api-proxy.ts`, `isSameOriginRequest`). Because SameSite treats other ports on the same host (for example `localhost:8080`) as "same-site", every state-changing dashboard route also requires `Sec-Fetch-Site: same-origin` (when sent) and an `Origin` whose host equals the dashboard host. Otherwise it returns `403 ORIGIN_NOT_ALLOWED`.

---

## 8. Secret Management & Safe Failure Logging

- **Zero Secret Exposure:** Credentials, database passwords, token signing secrets, and Telegram session files must never be committed to source control or logged in reports.
- **Safe Error Reporting:** `reportStorageFailure` deliberately strips connection strings, query parameters, credentials, and message content, logging only safe error classes (e.g., `PostgresObservatoryRepository (code: 28P01)`).

---

## 9. Residual Risks & Production Readiness Caveats

> [!WARNING]
> While Milestone 4 security hardening has passed all automated and integration tests, software correctness is NOT a substitute for live financial operational readiness.

Before any production deployment:
1. **In-Memory Rate Limiter Scalability:** The current `InMemoryRateLimiter` operates in-process. Distributed multi-instance deployments require a shared Redis/KeyDB rate limiter.
2. **TLS Termination:** The Node.js HTTP server must run behind a hardened reverse proxy with valid TLS/SSL certificates and strict transport security.
3. **Audit Log Retention:** Operational access logs, rate-limit triggers, and authentication events should be forwarded to an immutable audit store (e.g. OpenSearch/CloudWatch).
4. **Email Dispatch Integration:** Password reset instructions currently establish the safe API boundary; an enterprise transactional mailer (e.g. SendGrid/SES) with signed time-limited tokens is required for live delivery.
5. **Strict Simulation Boundary:** Live broker execution (MT5) must remain completely decoupled until Milestone 5 demo reconciliation and kill-switch safety agents are implemented.
