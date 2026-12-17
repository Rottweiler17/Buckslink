# Completion Report — Fail-Closed API & Dashboard Sign-In

**Date:** 2026-12-17
**Branch:** `development` (uncommitted; awaiting owner review)
**Approved scope:** Close audit findings S1 (unauthenticated ADMIN and cross-site access) and S2 (boolean env parsing) from [`handoff-audit-report-2026-12-16.md`](handoff-audit-report-2026-12-16.md). For dashboard authentication, the owner chose **Option A: enforce auth and add a login screen**.
**Out of scope, untouched:** Telegram message ingestion, MT5, AI, database schema and data, migrations, new dependencies.

---

## 1. What changed

### 1.1 API configuration (`services/api/src/config.ts`)

**Strict booleans.**
* `AUTH_ENFORCED` and `TRUST_PROXY` now accept only `true/false`, `1/0`, `yes/no` or `on/off`.
* Any other value is a configuration error.
* `"false"` now means false. Before this change, `z.coerce.boolean()` turned it into `true`.

**Fail-closed defaults.**
* `AUTH_ENFORCED` now defaults to **true**.
* `CORS_ALLOWED_ORIGINS` now defaults to `http://localhost:3000,http://127.0.0.1:3000` instead of `*`.

**Postgres-mode guard.** Startup is refused when either of these holds:
* `AUTH_ENFORCED=false`;
* `AUTH_SECRET` is the public development default, or shorter than 32 characters.

Fixture mode still allows explicit anonymous use for synthetic demos.

### 1.2 API server (`services/api/src/server.ts`)

**New `checkMutationGuards`.** It runs on every POST, PUT, PATCH and DELETE:
* A request whose `Origin` is not in the allowed list gets `403 ORIGIN_NOT_ALLOWED`.
* A request with a non-JSON body gets `415 UNSUPPORTED_MEDIA_TYPE`.

**Other changes.**
* `createObservatoryApi` defaults now match the config: auth is enforced and CORS is limited to the dashboard origins.
* `reset-password` now uses `extractClientIp`, which fixes audit finding S7.
* Startup prints the mode and whether auth is enforced, and warns when anonymous mode is on.

### 1.3 Dashboard

**New `apps/dashboard/lib/api-proxy.ts`.** This is one shared proxy used by all 13 data routes.
* It reads the token from the **httpOnly, SameSite=Strict** `buckslink_session` cookie and forwards it as `Authorization: Bearer`.
* State-changing routes enforce a same-origin check, using `Origin` and `Sec-Fetch-Site`.
* It forwards `Retry-After` and clears the cookie when the API returns 401.
* Two env names were in use. It now resolves them in one place: `API_URL` first, with `PIPSYNC_API_URL` kept as a fallback for compatibility.
* Previously, the sources, messages, signals and simulation proxies did not forward credentials. All 13 routes now go through this helper.

**New routes.**
* `POST /api/auth/login` exchanges credentials for an API session. It sets the cookie and never returns the token to the browser.
* `POST /api/auth/logout` revokes the session server-side and clears the cookie.
* `GET /api/auth/me` returns the current identity.

**New `app/login-screen.tsx`.**
* Fields: email, password, and an optional workspace slug.
* Clear messages for wrong credentials, rate limiting (429) and an unavailable API (503).

**Changes to `app/page.tsx`.**
* On load it checks the session and shows the sign-in screen until one exists.
* Any 401 sends the user back to sign-in with a notice.
* The header shows the user's email, their role and a **Sign out** button.
* Data polling runs only while signed in.

**`app/styles.css`:** sign-in and session-chip styles that use the existing design tokens.

### 1.4 Tests

**New `tests/security-hardening.test.ts`** (6 tests, added to `npm test`) covers:
* `"false"` parses to false, and invalid boolean values are rejected;
* auth is enforced and CORS is not `*` by default;
* the postgres-mode secret and auth requirements;
* anonymous requests get 401;
* text/plain bodies get 415 and foreign origins get 403, even with anonymous mode on;
* a login attempt from a foreign origin gets 403.

**Changed `tests/dashboard.test.ts`.** The old test asserted that CORS returns `*`, which was the insecure default, so it was rewritten. It now asserts that the dashboard origin is allowed and that a foreign origin is not. **This is the only existing test that changed.** It changed because the approved behaviour changed, not to make a failure go green.

### 1.5 Docs and config

* `docs/security.md`: CORS, the new "Authentication Defaults" section, and a rewritten CSRF section. The old statement "CSRF fundamentally mitigated" was false for the previous defaults.
* `docs/runbooks.md`: a new "Dashboard sign-in" section.
* `.env.example`: documents `AUTH_ENFORCED`, `AUTH_SECRET` (commented placeholder only), `CORS_ALLOWED_ORIGINS` and `TRUST_PROXY`. No secrets.
* `.claude/launch.json`: new file, local dev launch configs (`api-fixture`, `dashboard`). Optional; delete it if you don't want it committed.

---

## 2. Verification (actual results)

| Check | Result |
|---|---|
| `npm test` | **72/72 pass** (66 existing, of which 1 rewritten as described, plus 6 new) |
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0 |
| `npm run build` | exit 0. 20 entries: `/`, `/_not-found` and 18 API routes (3 new auth routes) |
| `npm run test:integration` | **Not run.** It was not approved, and the database layer is unchanged. |

**Browser check.** I ran the API in **fixture mode** with synthetic data and the mock Telegram client, plus the dashboard dev server. Both servers were stopped afterwards.
* The sign-in screen renders.
* A wrong password shows "Email or password is incorrect."
* Signing in with the synthetic fixture admin loads the dashboard. It shows the ADMIN role and 8 synthetic signals.
* `document.cookie` is empty, so the token is not visible to JavaScript, and localStorage and sessionStorage are empty.
* Sign out returns to the sign-in screen with a notice, and `/api/auth/me` then returns 401.

**HTTP probes against the running servers.**

| Request | Result |
|---|---|
| Dashboard disconnect, `Origin: https://evil.example` | 403 |
| Dashboard disconnect, `localhost:8080` with `Sec-Fetch-Site: same-site` | 403 |
| Dashboard connection, no cookie | 401 |
| API direct, anonymous | 401 |
| API direct, text/plain POST | 415 |

**Your real `.env`.**
* Under the new rules, the real `.env` is **rejected for one reason only: `AUTH_SECRET`**. I printed only the issue path, no values.
* This is intended: postgres mode will not start until you add a private secret (see §3).

---

## 3. Action required from you before postgres mode will start

1. Add a private `AUTH_SECRET` to `.env`. This command generates and appends it locally without showing it:
   ```powershell
   node -e "require('fs').appendFileSync('.env', '\nAUTH_SECRET=' + require('crypto').randomBytes(48).toString('hex') + '\n')"
   ```
2. Start the API (`npm run dev:api`) and the dashboard (`npm run dev --workspace @pipsync/dashboard`). Sign in with the ADMIN user seeded by migration 003.
3. **Before connecting a real Telegram account**, change that seeded password. Its development value is public in the repository. There is no UI for this yet; the endpoint is `POST /api/auth/change-password`.

---

## 4. Behaviour and compatibility notes

* **Breaking for anyone relying on anonymous access.**
  * Scripts that call the API without a token now get 401.
  * Browser pages on other origins now get 403.
  * To demo without auth: fixture mode with `AUTH_ENFORCED=false` only.
* **`AUTH_SECRET` rotation.** Changing it invalidates all existing sessions.
* **Production cookies.** The cookie is `Secure` only when `NODE_ENV=production`, so production must be served over HTTPS.

---

## 5. Remaining findings (not changed; need decisions)

* **S3:** Migration 003 re-seeds `Password123!` every time it is re-applied.
* **S4:** The role comes from the token and is not re-checked against membership.
* **S5:** Raw error messages are returned to clients.
* **S6:** A concurrency race in the attempt cap.
* **D1:** Postgres `ingest()` is not workspace-scoped.
* **D5:** Disconnect leaves discovered channels and enabled sources in place.
* **D7:** Discovery returns only the first 100 dialogs.
* **Dashboard 2FA reload bug and ineffective "Cancel".** Audit §9.2.
* **No password-change UI.** There is no workspace/user management UI either.
* **ADR / doc drift.** Audit §2.3.
