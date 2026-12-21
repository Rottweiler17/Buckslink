# Milestone 5B step 5: ingestion status in /health and the dashboard (completion report, 2026-12-18)

**Status: implemented and verified.** Checks used unit tests, PostgreSQL tests and the dashboard in fixture mode. No real Telegram connection was made, and the kill switch is still off. Nothing is committed (branch `development`).

## What it does
The worker already wrote `ingest_status` and a heartbeat every ~10 s (step 3). Step 5 turns that into something you can see.

| State | Meaning |
|---|---|
| `not-connected` | No CONNECTED Telegram account |
| `not-listening` | Connected, but the worker has never run, was stopped, or ingestion is off |
| `starting` / `catching-up` | Connecting / recovering missed messages (step 3b) |
| `listening` | Receiving messages from allowlisted chats |
| `backoff` | Temporary Telegram or network problem; retrying |
| `error` | Session unusable (e.g. revoked): disconnect and reconnect |
| `stale` | Worker status says running, but there has been no heartbeat for **60 s**: it crashed or hung |

**Public `/health`.** The `telegram` field now carries the real state. With several accounts it reports the most severe. It is `unknown` when storage is down.
* It returns a single word only: no IDs, counts or error codes, since this endpoint is unauthenticated.
* The HTTP status still depends on storage only.

**New `GET /api/telegram/ingestion`** (VIEWER, caller's workspace only) returns:
* the state, worker status, last heartbeat, and Telegram error code (e.g. `FLOOD_WAIT_30`);
* whether `TELEGRAM_INGESTION_ENABLED` is set for the API;
* each allowlisted chat with its last-received time and newest message time;
* gaps that ended in the last 7 days (at most 20, newest first), with reason and skipped count.

It never includes message text, the phone number or session data. A test asserts this.

**Dashboard.**
* The "Telegram Listener" card used to show a hard-coded "NOT CONNECTED". It now shows the live state, a description and the heartbeat age.
* A new **Message Ingestion** panel on the Telegram tab shows the state, the heartbeat, the error code, a "switched off in settings" hint, a per-chat activity table, and the gaps of the last 7 days with readable reasons.

## Transparency notice corrected (wording approved by the owner, 2026-12-18)
The Telegram-tab notice (Telegram API ToS 2.2, added in A1) said BucksLink *"does not read or store your messages"*. That stops being true once ingestion is switched on. It now says:
* **Messages:** only when ingestion is on, BucksLink stores the text and captions of new messages in chats you allowlist, without sender details or media files. Messages from other chats are discarded unread. Text is kept for 90 days and erased as soon as it is deleted in Telegram.
* **Not done:** BucksLink does not send anything, join or leave chats, read your chat history, or change your read or online status.

The owner approved this wording on 2026-12-18, before the step 6 live test (the point at which the old statement would have become false).

## Files
**New**
* `packages/contracts/src/telegram-ingestion.ts`: the states, `deriveIngestionState`, `worstIngestionState`, `INGEST_HEARTBEAT_STALE_MS`, and the response types. Exported from the contracts index.
* `apps/dashboard/app/api/telegram/ingestion/route.ts`: same-origin proxy.
* `tests/ingestion-status.test.ts`: 5 tests covering derivation, aggregation, `/health`, the endpoint (scoping, no content, 7-day window) and the no-connection case.
* This report.

**Changed**
* `services/telegram-listener/src/repository.ts`, `fixture-repository.ts`, `postgres-repository.ts`: `getIngestionOverview` and `listIngestionHealth`. These are read-only queries; no schema change.
* `services/api/src/server.ts`: real `/health` value and the new endpoint.
* `apps/dashboard/app/page.tsx`, `styles.css`: the live card, the ingestion panel and the corrected notice.
* Tests:
  * `tests/dashboard.test.ts`, `tests/api.test.ts`: `/health` with storage down now expects `telegram: 'unknown'` instead of `'not-connected'`, since the state cannot be known without storage. This is a small change to the field's values; the field and its type are unchanged.
  * `tests/integration/postgres-repository.test.ts`: new overview and health test.
  * `package.json`: registers the new test file.
* Docs: `runbooks.md` (new "Checking that it is listening" section), `decisions/ADR-003-telegram-ingestion-worker.md` (step 5 status), `feature-matrix.md`.

## Verification
* `npm test`: **140/140** (5 new; 2 expectations updated for `unknown`).
* `npm run test:integration`: **22/22** in a throwaway schema in `buckslink`.
* Typecheck and lint: clean. Build: OK (new route `/api/telegram/ingestion`).

**Browser checks** (fixture mode, synthetic admin, mock Telegram account; my servers were stopped afterwards):
* Before connecting: the card reads NOT CONNECTED and `/health` returns `telegram: "not-connected"`.
* After connecting the mock account: the card and panel read NOT LISTENING, with the "switched off in settings" hint, the allowlisted chat listed, and "None recorded" for gaps.
* The corrected notice renders.
* No new console errors appeared. The only ones were from the page load before sign-in: the expected 401 session check, and an error from an injected script.

**Not checkable offline:** the `listening`, `catching-up` and `stale` states with a real worker. These are covered by unit tests now, and in practice by the step 6 live test.

## Remaining 5B step
**Step 6 is your live test** with `TELEGRAM_INGESTION_ENABLED=true`:
1. Start `npm run dev:listener` and see LISTENING.
2. Post in an allowlisted chat; the message should appear.
3. Edit and delete it.
4. Stop the worker for a few minutes while the chat posts, then restart; recovery and any gaps should show.
5. Optionally kill the worker hard and watch the state turn to NO HEARTBEAT after about a minute.
