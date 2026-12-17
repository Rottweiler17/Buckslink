# Completion Report — Milestone 5A Defect Fixes

**Date:** 2026-12-17
**Branch:** `development` (uncommitted; awaiting owner review)
**Approved scope:** The four open 5A defects listed after the login-flow fixes:
1. Send-code while connected overwrote the stored session.
2. Disconnect left the channel directory and allowlisted sources behind.
3. The full phone number was shown to VIEWER-role users.
4. Discovery stopped silently at 100 chats.

**Not changed:** database schema and migrations, dependencies, message ingestion, MT5, AI.

---

## 1. Fixes

### Defect 1: send-code over a connected account (audit finding, login-flow report §5)

**Problem.**
* `POST /api/telegram/auth/send-code` upserted a fresh `PENDING_AUTH` row.
* That replaced `session_encrypted` with NULL without logging the old Telegram session out.
* The result was a live but orphaned Telegram authorization.

**Fix** (`services/api/src/server.ts`, send-code route).
* If the workspace connection is `CONNECTED` or still holds a session, the route returns **`409 ALREADY_CONNECTED`** ("Disconnect it before connecting another").
* The check runs **before** the rate-limit attempt is recorded, so a refused request does not use up one of the 3 hourly code requests.

### Defect 2: disconnect left data behind (audit D5)

**Problem.** Disconnect deleted only the connection row. The discovered channels stayed listed and selectable, and their sources stayed `enabled = true`, so they still counted as allowlisted with no account behind them.

**Fix.** A new repository method, `disconnectTelegram(workspaceId)`, is implemented for Postgres and fixture mode and used by the disconnect route. In **one transaction** in Postgres it:
1. disables (`enabled = false`) only those workspace sources whose chat appears in this account's discovered directory;
2. deletes the workspace's discovered-channel directory;
3. deletes the connection row.

**Design decisions** (please confirm):
* Sources are **disabled, not deleted**. `telegram_messages` and `signals` reference `telegram_sources` by foreign key, so deleting them would either fail or destroy history.
* Sources that were **not** discovered through this account, such as one added by hand via `PUT /api/sources`, are left untouched.
* Reconnecting and syncing again shows the channels as not selected. Re-allowlisting is an explicit choice.

The response now includes `channelsRemoved` and `sourcesDisabled`. The dashboard clears its directory and shows, for example, "Channel directory cleared; 1 allowlisted source disabled."

### Defect 3: phone number exposed to non-admins (audit §4.3)

**Fix.** `GET /api/telegram/connection` returns the full number only to **ADMIN**, who entered it. VIEWER and OPERATOR receive a masked number keeping only the last 4 digits (for example `+*******0100`), plus `phoneNumberMasked: true`. A new helper, `maskPhoneNumber`, does the masking.

**Still open.** The number is still stored in plaintext in `telegram_connections.phone_number`. Encrypting it at rest would need a schema or data change, so that is left for your decision.

### Defect 4: discovery capped at 100 chats (audit D7)

**Fix** (`GramJsTelegramClientAdapter.getDialogs`).
* Discovery now scans up to **`MAX_DISCOVERY_DIALOGS = 1000`** dialogs. GramJS fetches them in pages of 100.
* It reports `truncated` and `totalDialogs`, the total from Telegram's response, instead of dropping chats silently.
* The adapter interface now returns `{ dialogs, truncated, totalDialogs? }`. The sync response adds `truncated` and `totalDialogs`.
* When a scan is truncated, the dashboard shows a warning that some channels may be missing.

**Why a cap remains.** An unbounded scan of a very large account risks Telegram flood limits. GramJS waits out short flood waits automatically, and longer ones surface as the existing 429 message.

**Not done.** Removing channels the account has *left* since the last sync. Pruning would also need a rule for sources that are still enabled, so it is left for a decision.

## 2. Files changed

| File | Change |
|---|---|
| `services/api/src/server.ts` | `maskPhoneNumber`; masked connection response; 409 guard on send-code; transactional disconnect; truncation fields in the sync response |
| `services/telegram-listener/src/telegram-client-adapter.ts` | `MAX_DISCOVERY_DIALOGS`; `DialogDiscoveryResult`; truncation detection; mock `mockTruncated` |
| `services/telegram-listener/src/repository.ts` | `disconnectTelegram` contract |
| `services/telegram-listener/src/postgres-repository.ts` | Transactional `disconnectTelegram` |
| `services/telegram-listener/src/fixture-repository.ts` | Fixture-mode `disconnectTelegram` |
| `packages/contracts/src/telegram-discovery.ts` | `phoneNumberMasked`; `truncated` and `totalDialogs`; disconnect counts |
| `apps/dashboard/app/page.tsx` | Disconnect clears the directory and shows counts; sync shows the truncation warning |
| `tests/telegram-5a-defects.test.ts` | **New**: 5 regression tests |
| `tests/telegram-discovery.test.ts` | **Changed 2 assertions** (see below) |
| `tests/integration/postgres-repository.test.ts` | **New** Postgres test for `disconnectTelegram`, isolated in its own workspace; also asserts another workspace's directory is untouched |
| `package.json` | Registers the new test file |

**Existing test changes.** Both encoded the defective behaviour, so they had to change. They were not edited just to make failures pass.
1. Step 4 of the end-to-end discovery test asserted that a **VIEWER** receives the full phone number. It now asserts the masked value.
2. Step 11 started a new 2FA login while workspace A was still connected, which is exactly defect 1. It now disconnects first, then runs the same 2FA flow.

## 3. Verification

| Check | Result |
|---|---|
| `npm test` | **82/82 pass** (77 earlier plus 5 new) |
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0 |
| `npm run build` | exit 0 (21 entries) |
| `npm run test:integration` | **16/16 pass** against `buckslink` (owner-approved, 2026-12-17), in a random throwaway schema with all 5 migrations, dropped in teardown. See §3a. |

**Browser check.** Fixture mode, mock Telegram client, synthetic data. The servers were stopped afterwards. All calls went through the dashboard's own proxy routes with the session cookie.

| Defect | What I did | Result |
|---|---|---|
| 1 | Connected, then requested a new code | `409 ALREADY_CONNECTED` |
| 2 | Clicked **Disconnect Account** in the UI (the confirm dialog was auto-accepted for the test) | "Telegram account disconnected. Channel directory cleared; 1 allowlisted source disabled." Then the directory held 0 channels and source `10001` was `enabled: false`. |
| 3 | Viewed the connection as ADMIN, then signed in as VIEWER | The API gave ADMIN `+12025550100` and VIEWER `+*******0100`. The dashboard as VIEWER showed `+*******0100`. |
| 4 | Synced the mock account (3 chats, under the cap) | `truncated: false`. The truncated path is covered by a unit test. |

## 3a. PostgreSQL integration run (2026-12-17)

| Run | Result | Notes |
|---|---|---|
| 1 | 15/16 | The new `disconnectTelegram` test expected 2 removed channels and got 4. **Test-isolation bug, not a code bug:** the suite shares one schema, and test 13 had already written 2 channels to the `default` workspace. Disconnect correctly removed all 4. |
| 2 | **16/16 pass** | The test now creates its own workspace and also asserts that the `default` workspace's directory is untouched (workspace isolation). |

**Cleanup check** (read-only query):
* Neither of today's temporary schemas remains.
* `public` still has its 11 tables; nothing in `public` was modified.
* One **older** leftover schema exists: `pipsync_it_447f09e7…`, with 5 tables and no rows. That is the migration-001-only shape, so it is from an earlier Milestone 1-era run, not from today.
* **Dropped on 2026-12-17 at the owner's request** (`DROP SCHEMA … CASCADE`). Afterwards: 0 `pipsync_it_%` schemas remain, and `public` still has 11 tables.

## 4. What remains before Milestone 5A can be closed

1. **Your setup steps:** add `AUTH_SECRET` to `.env` and change the seeded admin password.
2. ~~Integration tests~~ Done: 16/16 pass.
3. **Real-account test:** a guided manual test against a real Telegram account, run by you.
4. **Doc updates:** ADR-002 recording that the Telegram client moved into the Node API with GramJS, plus updates to `architecture.md`, `feature-matrix.md`, `runbooks.md` and `compliance.md`.
5. **Decisions** (not defects):
   * encrypt the phone number at rest;
   * prune channels the account has left;
   * whether 1000 is the right discovery cap.
