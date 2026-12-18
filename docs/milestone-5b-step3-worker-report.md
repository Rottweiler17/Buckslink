# Completion Report — 5B Step 3: Ingestion Worker

**Date:** 2026-12-18
**Approval:** The owner said to start step 3.
**Scope:**
* Worker process, listen-only Telegram update source, and the repository methods it needs.
* **Tested only with a mock update source.** No real Telegram connection was made.
* **No schema change.** The new methods use the tables from migrations 006/007, already applied.

## What was built

| File | Purpose |
|---|---|
| `services/telegram-listener/src/telegram-update-source.ts` | `GramJsUpdateSource`: connect, one `getMe()` (Telegram starts pushing updates only after a request), then `NewMessage` / `EditedMessage` / `DeletedMessage` handlers. Library logging is set to warnings and above. Also pure mappers `mapGramJsMessage` and `mapGramJsDeletion`, which copy no sender fields and detect media kind; a link preview is not treated as media. |
| `services/telegram-listener/src/ingest-worker.ts` | `IngestionWorker` reconciles each tick, with one ingestor per CONNECTED workspace. Advisory lock; allowlist refresh; sequential update processing (an edit never precedes its original); normalize, then `repository.ingest`, then checkpoint; heartbeat; fatal-vs-transient error handling; exponential backoff with jitter (1 s to 5 min) and `FLOOD_WAIT` honoured; downtime gap recording; graceful stop. Logs carry no content. |
| `services/telegram-listener/src/worker.ts` | Entry point (`npm run dev:listener`). The **kill switch** `TELEGRAM_INGESTION_ENABLED` defaults to false. It requires postgres mode and API credentials, uses a 10 s tick, and shuts down cleanly on SIGINT/SIGTERM. |
| `services/telegram-listener/src/repository.ts` and the Postgres and fixture adapters | Implement: `listIngestTargets`, `tryAcquireIngestLock` (PostgreSQL `pg_try_advisory_lock` on a dedicated connection), `setIngestStatus`, `recordIngestCheckpoint` (never moves backwards), `recordIngestGap`, and `listIngestCheckpoints` (diagnostic). `getConnection` now returns the ingest status, heartbeat and error code. `disconnectTelegram` also deletes checkpoints; gap rows are kept for 90 days. |
| `services/api/src/config.ts`, `server.ts` | Strict boolean `TELEGRAM_INGESTION_ENABLED`, default false |
| `package.json` | `dev:listener` script; new test file registered |

## Compliance controls verified by tests

| Condition | How |
|---|---|
| **C2: allowlist only** | Non-allowlisted and disabled chats are dropped, and their text is never stored (asserted). Allowlist changes take effect on the next tick. |
| **C3 / C6 / C4: listen only, no history** | A **guard test** scans the four ingestion files, with comments stripped, for read-receipt, status, typing, send, forward, react, join, leave, delete, history and `catchUp` APIs. A sanity check confirmed it blocks `markAsRead`, `ReadHistory`, `UpdateStatus`, `sendMessage` and `getMessages`, and allows `getMe` and `addEventHandler`. |
| **C4: no backfill** | A first run records no gap and fetches nothing |
| **C7: flood safety** | `FLOOD_WAIT_120` waits the full 120 s; exponential backoff is tested |
| **R3, ADR §7: no personal data in logs** | A test injects a unique marker in message text and asserts it never appears in any log entry |
| **Single owner** | A second worker cannot take a workspace that is already locked, and never opens a Telegram connection |

## Verification

| Check | Result |
|---|---|
| `npm test` | **116/116 pass** (101 earlier plus 15 new in `tests/ingest-worker.test.ts`) |
| `npm run test:integration` | **19/19 pass** in a throwaway schema in `buckslink`, with a new test for targets, the lock across two database sessions, status, the monotonic checkpoint, gaps, and disconnect cleanup. 0 leftover schemas. |
| Typecheck, lint | Clean |
| Kill switch with the real `.env` | `npm run dev:listener` logged `ingest.disabled` and exited, **without contacting Telegram** |

## Deferred, by design

* **Step 3b: bounded gap catch-up** (24 h / 500 messages per chat, using the stored update state). Until then, downtime is recorded honestly as `WORKER_STOPPED` gaps.
* **Step 4: applying deletions** (`SOURCE_DELETED`, content purge) and the 90-day retention job. Deletions are counted for now.
* **Step 5:** real Telegram status in `/health` and the dashboard, from `ingest_status` and the heartbeat.
* **Step 6:** the owner's live test with `TELEGRAM_INGESTION_ENABLED=true`.

## Known limitations

* If PostgreSQL fails while a message is being stored, that message is counted as a failure and **not retried**. Catch-up (3b) will cover such gaps.
* The API and the worker share the account's authorization concurrently from the same host. MTProto allows this; `AUTH_KEY_DUPLICATED` is treated as fatal if it ever occurs.
