# Completion Report — Hardening: D1, S4, S5, S6

**Date:** 2026-12-17
**Branch:** `development` (uncommitted)
**Approved scope:** Fix audit findings D1, S4, S5 and S6 before 5B planning. No schema change, no migration, no new dependency, no dashboard change.

---

## D1: PostgreSQL `ingest()` is now workspace-scoped (5B prerequisite)

**Problem.**
* `ingest()` looked up the source with `WHERE telegram_chat_id = $1` and ignored its `workspaceId` argument.
* Since migration 004, several workspaces can allowlist the same chat. The lookup then returned more than one row, and the `rowCount !== 1` check **silently dropped the message for every workspace**.

**Fix.** `ingest(event, workspaceId = DEFAULT_WORKSPACE_ID)` now selects `WHERE workspace_id = $1 AND telegram_chat_id = $2 FOR UPDATE` (`postgres-repository.ts`). This matches the fixture repository, which was already scoped.

**Test.** New Postgres integration test: two workspaces allowlist the same chat.
* Ingesting into A stores only in A, and ingesting into B stores separately in B.
* Each workspace gets its own signal.
* Disabling the source in B refuses B's messages, while A still accepts them.

## S4: role and membership are re-checked on every request

**Problem.** The role came from the signed token, which lives 24 hours. Demoting, removing or deactivating a member had no effect until the token expired.

**Fix.**
* New repository method `getWorkspaceRole(workspaceId, userId)`, implemented in Postgres and fixture mode. It returns the member's current role only if the user is **active**.
* `authenticateAndAuthorize` calls it after the session check.
  * If the user is not a member or is inactive, the response is `401 MEMBERSHIP_REVOKED`.
  * Otherwise the **database role** is used for the RBAC check and returned to the route.
* Cost: one indexed query per authenticated request.

**Tests.**
* Demoting an ADMIN to VIEWER makes the same token get `403` (`currentRole: VIEWER`) on an ADMIN route straight away, and its phone number becomes masked.
* A token for a user who is not a member gets `401 MEMBERSHIP_REVOKED`.

**Test-helper change.** Three existing test files created sessions for users who were never workspace members, which a real login cannot produce. Their helpers now add the membership first (`addWorkspaceMember`), with a distinct synthetic user per role. No assertions changed.

## S5: no raw internal error text reaches clients (or logs)

**Problem.** The send-code, sign-in, sync and select routes returned `error.message` verbatim: GramJS and library errors, decrypt and JSON errors, and internal "not found" text.

**Fix.** New module `services/api/src/telegram-errors.ts`.
* `toClientTelegramError` maps Telegram RPC codes to a stable `code`, a safe message and an HTTP status:
  * `PHONE_NUMBER_INVALID`, `PHONE_CODE_INVALID`, `PHONE_CODE_EXPIRED`, `PASSWORD_HASH_INVALID`, `AUTH_KEY_UNREGISTERED`, `SESSION_REVOKED`, `API_ID_INVALID`, and others;
  * `FLOOD_WAIT_n` and the adapter's own rate-limit message map to 429, with the wait time in seconds.
* **Anything unknown** gets `502 TELEGRAM_ERROR` with a generic message.
* `reportTelegramFailure` logs **only** the context and the Telegram error code (or error class), never message text.

**Route changes.**

| Route | Behaviour now |
|---|---|
| Sign-in | Credential errors keep `INVALID_CREDENTIALS` and `attemptsRemaining`. Internal failures (storage, decryption, state) return `500 SIGN_IN_FAILED` with a safe message and are logged through `reportStorageFailure`. |
| Channel select | Non-numeric `telegramChatId` is rejected by validation (400). An unknown channel returns `404 CHANNEL_NOT_FOUND`. Storage errors return 503. |
| Malformed bodies | 413 or 400 responses are kept on send-code, sign-in and select. |

**Tests.**
* An injected error containing a secret marker is absent from **both** the HTTP response and the captured `console.error` output.
* Mapped codes are checked for send-code, sign-in, sync and select.
* The mapper is unit-tested on GramJS-shaped errors.

## S6: sign-in attempts are serialized per workspace

**Problem.** The 5-attempt cap was checked **before** the Telegram call and incremented after it, so N concurrent requests could all pass the check.

**Fix.**
* A per-workspace in-flight guard on `POST /api/telegram/auth/sign-in`. A second request while one is being processed gets `409 SIGN_IN_IN_PROGRESS`.
* The guard is released in `finally`.

**Scope note.** This is an in-process guard, which closes the race for the supported **single-instance** deployment. It has the same limitation as the in-memory rate limiter. Running several API instances would need a database-level reservation instead; that is not needed now.

**Test.** While one wrong-code attempt is held inside the adapter, 5 concurrent attempts all get 409. Exactly **1** attempt is counted, and the next request after release proceeds normally.

---

## Verification (actual results)

| Check | Result |
|---|---|
| `npm test` | **89/89 pass** (82 earlier plus 7 new in `tests/hardening-s4-s5-s6.test.ts`) |
| `npm run test:integration` | **17/17 pass** against `buckslink` in a throwaway schema (new D1 test). 0 leftover `pipsync_it_%` schemas afterwards. |
| Typecheck, lint | Clean |
| `npm run build` | **Not re-run successfully.** The build failed with `EPERM` on `apps/dashboard/.next/trace` because the owner's own dashboard dev server is running and locks `.next`. This change touched **no dashboard files**, so the build output is unaffected. |

**Running servers.** The owner's API (port 3001) and dashboard (port 3000) were left running. **Restart the API** to pick up these changes, because `npm run dev:api` does not hot-reload.

## Files

| Change | Files |
|---|---|
| New | `services/api/src/telegram-errors.ts`, `tests/hardening-s4-s5-s6.test.ts` |
| Modified (code) | `services/api/src/server.ts`, `services/telegram-listener/src/{postgres-repository,fixture-repository,repository}.ts` |
| Modified (tests) | `tests/integration/postgres-repository.test.ts`, test helpers in `tests/{telegram-discovery,telegram-login-flow,telegram-5a-defects}.test.ts` |
| Modified (config) | `package.json` (test registration) |

## Remaining audit items (unchanged)

* **D2:** `telegram_sources.workspace_id` is nullable.
* **D3:** `user_sessions.token_hash` stores the session ID, not a hash.
* **D4:** `signal_revisions` has no unique constraint on revision number.
* **D6:** there is no migration runner or ledger.
* **No UI** for changing passwords or managing users.
* **Owner decisions:** phone number at rest, pruning channels the account has left, the discovery cap.
