# Completion Report — Telegram Login: 2FA-After-Reload and Cancel Fixes

**Date:** 2026-12-17
**Branch:** `development` (uncommitted; awaiting owner review)
**Approved scope:** The two dashboard bugs from audit §9.2 ([`handoff-audit-report-2026-12-16.md`](handoff-audit-report-2026-12-16.md)), fixed before the real-account test.
**Out of scope, untouched:** message ingestion, MT5, AI, database schema, migrations, dependencies.

---

## 1. Bug 1: the 2FA step could not be completed after a page reload

**Cause.**
* The API required `code` on every sign-in call (`signInInput`).
* At the 2FA stage the dashboard re-sent the code it had kept in memory. After a reload that value was empty, so validation failed and the user had to restart the whole login.

**Latent security issue found along the way.**
* The API passed any supplied `password` straight to the adapter.
* The real GramJS adapter skips code verification entirely when a password is present (`telegram-client-adapter.ts`, `signIn`).
* So the code step's behaviour depended on client input rather than server state.

**Fix: the API routes sign-in by server-side flow stage** (`services/api/src/server.ts`, sign-in route):

| Stage | Required field | Sent to the adapter | Ignored |
|---|---|---|---|
| `PENDING_AUTH` | `code` (else `400 CODE_REQUIRED`) | code only | any `password` |
| `REQUIRES_2FA` | `password` (else `400 PASSWORD_REQUIRED`) | password only | any `code` |

* A missing field is a client error, not a guess, so it does **not** consume one of the 5 verification attempts.
* Sign-in is now refused unless the status is `PENDING_AUTH` or `REQUIRES_2FA`. Before, it checked only for flow data.
* Dashboard (`apps/dashboard/app/page.tsx`): sends `{ password }` at the 2FA stage and `{ code }` otherwise. The stage comes from the server, so it survives a reload. The typed code is cleared once the 2FA step is reached.
* `MockTelegramClientAdapter`: when a password is given, it now checks only the password. This mirrors the real adapter, so tests reflect real behaviour.

## 2. Bug 2: "Cancel" did not cancel

**Cause.**
* The button only changed the dashboard's local state.
* The server row stayed `PENDING_AUTH` or `REQUIRES_2FA`, with its encrypted flow data, until it expired after 10 minutes.
* The next data refresh brought the step back.

**Fix: new `POST /api/telegram/auth/cancel`** (ADMIN only), with a dashboard proxy route `app/api/telegram/auth/cancel/route.ts`:

| Situation | Result |
|---|---|
| Pending, 2FA or error state, no session | The row is deleted, wiping the encrypted flow state. Returns `200 DISCONNECTED`. |
| Nothing pending | Returns `200` (harmless). |
| A **connected** account | Refused with `409 NOT_PENDING`. Cancel can never drop a live session; that remains the job of Disconnect. |

* Cancelling does **not** reset the send-code rate limit (3 per hour).
* Both dashboard Cancel buttons now call the endpoint, clear the typed code and password, and show "Telegram login cancelled."

## 3. Small related UI improvements

* **Remaining attempts.** A wrong code or password now shows the count, for example "(4 attempts remaining)". The API already returned it, but the dashboard did not display it.
* **Resync on dead flows.** When a flow is invalidated (`FLOW_INVALIDATED`), expired (`FLOW_EXPIRED`) or gone (`NO_PENDING_AUTH`), the dashboard reloads its state from the server instead of leaving a stale form on screen.

## 4. Verification (actual results)

| Check | Result |
|---|---|
| `npm test` | **77/77 pass**: 72 earlier plus 5 new in `tests/telegram-login-flow.test.ts`. No existing test changed. |
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0 |
| `npm run build` | exit 0. 21 entries, including `/api/telegram/auth/cancel` |
| `npm run test:integration` | Not run. The database layer is unchanged, and running it was not approved. |

**New regression tests.** They would fail on the old code.
1. At the 2FA stage, the password alone connects. A missing password is rejected without consuming an attempt.
2. At the code stage, a password alone gives `CODE_REQUIRED`. A **wrong code plus the correct 2FA password still fails** (`INVALID_CREDENTIALS`), so the code step cannot be bypassed.
3. Cancel requires ADMIN (a VIEWER gets 403). After cancelling, the connection reads `DISCONNECTED` and the old code gets `NO_PENDING_AUTH`.
4. Cancel works at the 2FA stage, and returns `409` for a connected account, which stays connected.
5. Cancel does not reset the send-code rate limit.

**Browser check.** Fixture mode, mock Telegram client, synthetic data. The servers were stopped afterwards.
* **Bug 1.** Started a login with the mock 2FA number and entered the code, which led to the 2FA form. **Reloaded the page**, and the Telegram tab still showed the 2FA form, loaded from the server. Submitted the password only, and the account showed **CONNECTED** with the channels synced.
* **Bug 2.** Started a new login and clicked **Cancel**. The dashboard showed "Telegram login cancelled." and the phone form. After **Refresh**, it stayed on the phone form, and `/api/telegram/connection` reported `DISCONNECTED`.

## 5. Still open (not changed)

* **Send-code while connected.** Sending a code while already connected would overwrite the stored session in `upsertConnection` without logging it out. The UI hides the form while connected, but the API does not refuse it.
* **Earlier findings.** S3–S6, D1, D5 and D7 from the audit, plus the other items in [`auth-hardening-and-login-completion-report.md`](auth-hardening-and-login-completion-report.md) §5.
