# Runbooks

## Local fixture demonstration

Run the commands in the README with `PIPSYNC_MODE=fixture` (the default). The API loads sanitized messages from `tests/fixtures/telegram-events.json` into the same in-memory repository it serves, so check `http://127.0.0.1:3001/api/messages?limit=50`. Fixture replay never authenticates with Telegram and does not survive an API restart by design.

## Database migration

After provisioning PostgreSQL, set `PIPSYNC_MODE=postgres` and `DATABASE_URL` in `.env`. The API loads `.env` locally.

Apply **all eight** migrations **in order** with a PostgreSQL client. 

**Or use the runner:** `npm run db:status` shows the state, and `npm run db:migrate` applies pending migrations. A database migrated by hand needs `npm run db:record` once first. See [results-r-and-migration-runner-report.md](results-r-and-migration-runner-report.md). By hand:

```powershell
psql $env:DATABASE_URL -f database/migrations/001_initial_observatory.sql
psql $env:DATABASE_URL -f database/migrations/002_signal_context_and_revisions.sql
psql $env:DATABASE_URL -f database/migrations/003_workspaces_and_rbac.sql
psql $env:DATABASE_URL -f database/migrations/004_telegram_connections_and_channels.sql
psql $env:DATABASE_URL -f database/migrations/005_telegram_connection_attempt_count.sql
psql $env:DATABASE_URL -f database/migrations/006_telegram_ingest_state.sql
psql $env:DATABASE_URL -f database/migrations/007_retention_and_source_deleted.sql
psql $env:DATABASE_URL -f database/migrations/008_source_workspace_and_revision_unique.sql
```

**Applied to `buckslink`:** 001–008 (006 and 007 on 2026-12-18, 008 on 2026-12-22).

**Run 007 on its own.** It adds the `SOURCE_DELETED` enum value. That value cannot be removed later, and it can only be used after the migration commits.

Cautions:
* **001 is not re-runnable.** It uses plain `CREATE TABLE` and `CREATE TYPE`. Apply it only to an empty database.
* **002–008 are written to be idempotent** (`IF NOT EXISTS` and `ON CONFLICT`).
* **Re-applying 003 resets the seeded users' passwords** to the public development password.
* `004` needs PostgreSQL 13 or later (`gen_random_uuid()`).

**Checking the applied state.** Because there is no ledger, inspect the schema itself:
* 13 tables should exist in `public` (11 after 005);
* `telegram_connections.attempt_count` exists only once 005 is applied;
* `telegram_ingest_state` exists only once 006 is applied;
* `signal_status` includes `SOURCE_DELETED` only once 007 is applied.

Start the API only after the migration succeeds. `GET /health` reports `storage: ready` only when its configured PostgreSQL repository can run a health query. Database failures yield a generic API error and must be investigated through protected service logs, never by exposing connection strings to clients.

## PostgreSQL integration test procedure

`npm run test:integration` uses `PIPSYNC_TEST_DATABASE_URL`, falling back to `DATABASE_URL`.
* It creates a random `pipsync_it_<uuid>` schema and applies migrations 001–007 in it, then runs 006 and 007 a second time to prove they are idempotent.
* It runs 18 tests: allowlisting, dedup, edits, rollback, concurrency, restart recovery, signal lifecycle, auth sessions, Telegram connection constraints, the attempt cap, cross-workspace sources, disconnect cleanup, workspace-scoped ingest (D1), and the 006/007 objects.
* It drops the schema in teardown. It never modifies `public`.

Prefer a separate disposable database. Never point it at production.

**Last run:** 18/18 on 2026-12-18 against `buckslink`, with owner approval.

**Leftover check** (should return no rows):

```sql
SELECT nspname FROM pg_namespace WHERE nspname LIKE 'pipsync_it_%';
```

## Telegram account connection (Milestone 5A)

**Prerequisites in `.env`** (never commit it):
* `PIPSYNC_MODE=postgres` and `DATABASE_URL`;
* a private `AUTH_SECRET`;
* your own `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` from my.telegram.org;
* `TELEGRAM_SESSION_ENCRYPTION_KEY`: 64 hex characters, unique, never the example key. Generate one with:

  ```powershell
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```

  Changing this key makes stored sessions undecryptable. Disconnect first, then reconnect after changing it.

**Connect** (dashboard, ADMIN only):
1. Open **Telegram Discovery** and enter your phone number in E.164 format.
2. Enter the code that Telegram sends to your app.
3. If your account has two-step verification, enter the 2FA password.
4. Channels sync automatically.

**Limits.**
* 3 code requests per hour per workspace and per IP.
* 5 wrong codes or passwords invalidate the flow.
* A flow expires after 10 minutes.
* One sync per minute.
* A new login is refused while an account is connected (`409 ALREADY_CONNECTED`); disconnect first.

**Cancel** a pending login with the Cancel button. It wipes the encrypted flow state on the server.

**Disconnect** with the Disconnect Account button. It:
1. logs the session out at Telegram (best effort);
2. deletes the connection and the discovered directory;
3. disables (does not delete) the sources that came from it.

Afterwards, check **Telegram → Settings → Devices** to confirm the session is gone.

**If a session may have been exposed:** terminate it in Telegram's device list, then disconnect in BucksLink.

**Never** put codes, 2FA passwords, session strings or the API hash in source code, logs, tickets or chat.

## Dashboard sign-in (added 2026-12-17)

The dashboard requires a workspace sign-in. The API enforces authentication by default.

- **Fixture mode:** sign in with a seeded synthetic account from `services/telegram-listener/src/fixture-repository.ts` (for example the `admin@buckslink.local` ADMIN account).
- **Postgres mode:** the API refuses to start until `.env` contains a private `AUTH_SECRET` of 32+ characters. Generate it locally without displaying it:

  ```powershell
  node -e "require('fs').appendFileSync('.env', '\nAUTH_SECRET=' + require('crypto').randomBytes(48).toString('hex') + '\n')"
  ```

  Sign in with a user seeded by migration 003. The seeded development password is public, so change it via `POST /api/auth/change-password` before connecting a real Telegram account. Re-applying migration 003 resets the seeded passwords.
- Changing `AUTH_SECRET` invalidates all existing sessions.
- Sign out with the header button. It revokes the session server-side and clears the `buckslink_session` cookie.

## Telegram ingestion worker (Milestone 5B; not yet enabled)

**What it is.** A separate process from the API (ADR-003):

```powershell
npm run dev:listener
```

**Off by default.** Unless `.env` has `TELEGRAM_INGESTION_ENABLED=true`, the worker logs `ingest.disabled` and exits without contacting Telegram. **Do not enable it before the 5B step 6 live test.**

**When enabled, it:**
- requires postgres mode and your own `TELEGRAM_API_ID` / `TELEGRAM_API_HASH`;
- every 10 seconds, picks up each CONNECTED workspace and takes a PostgreSQL advisory lock, so only one worker listens per account;
- listens passively and stores messages from **allowlisted, enabled** chats only;
- writes a per-chat checkpoint and a heartbeat (`telegram_connections.ingest_status` / `ingest_heartbeat_at`);
- never marks messages read, never changes online or typing status, and never sends anything. A test enforces this.

**Stopping and errors.**
- Stop it with Ctrl+C. It finishes queued updates, marks `STOPPED` and releases the lock.
- Disconnecting the account in the dashboard stops listening within one tick.
- Connection problems back off from 1 s up to 5 min, and `FLOOD_WAIT` is always honoured. The worker reconnects and recovers missed messages by itself; no restart is needed. The log shows `ingest.backoff` with a code (`ENETUNREACH`: no network; `CONNECTION_LOST`: Telegram stopped answering), then `ingest.connected`. See [listener-connection-recovery-report.md](listener-connection-recovery-report.md).
- A revoked session (`AUTH_KEY_UNREGISTERED` and similar) sets status `ERROR` with no retries. Reconnect the account in the dashboard; the worker restarts with the new session.

**Logs.** JSON lines with the event name, workspace ID, counts and error codes. They never contain message text.

**Checking that it is listening (step 5).**
- `GET /health` (public) now has a real `telegram` value: `not-connected`, `not-listening` (connected but the worker is off or stopped), `starting`, `listening`, `catching-up`, `backoff`, `error` (session unusable: reconnect), `stale` (no heartbeat for 60 s: the worker crashed or hung), or `unknown` (storage down). With several accounts it shows the most severe one. No IDs, counts or error codes are exposed there.
- Signed in, the dashboard's **Telegram Listener** card and the **Message Ingestion** panel on the Telegram tab show the same state. The panel also shows the last heartbeat, the error code, each allowlisted chat's last activity, and the gaps of the last 7 days. The data comes from `GET /api/telegram/ingestion` (VIEWER).

**Missed messages after downtime (step 3b).** The worker saves its Telegram update position (`telegram_connections.update_*`, plus `telegram_ingest_state.channel_pts` per channel). On restart or reconnect:
- **First start of an account:** it saves the current position and fetches nothing (no history backfill).
- **Down for up to 24 hours:** it asks Telegram for the missed updates and keeps at most **24 hours** and **500 messages per chat** from your allowlisted chats. Anything beyond that is recorded in `telegram_ingest_gaps` (`CATCHUP_TIME_LIMIT` or `CATCHUP_COUNT_LIMIT`, with the count skipped).
- **Down for more than 24 hours:** it fetches nothing and records the whole period as a `CATCHUP_TIME_LIMIT` gap for each enabled chat.
- **Position unrecoverable** (Telegram answers "too long"): `UPDATE_STATE_LOST` gap, then it resumes from now.
- **While running:** if a live update is missed, it runs the same bounded recovery at most once a minute.
- Status reads `CATCHING_UP` during recovery. Log events: `ingest.catchup_initialised`, `ingest.catchup_completed` (counts only), `ingest.catchup_skipped_too_old`.

**Deletions** in allowlisted chats are applied immediately (step 4; see the retention job below).

## Price feed check (Tiingo)

Put the key in `.env` as `TIINGO_API_KEY`, then run `npm run prices:check` (about 50 seconds; market hours only). It reports price age and problems, and saves nothing.

Also set `PRICE_FEED_ENABLED=true` and restart the API to use **Signal Results** and **Check limit / market** in the dashboard. Both are worked out on demand and never saved: see [signal-results-report.md](signal-results-report.md). The listener does not use prices.

## Retention job (90 days)

The ingestion worker runs it automatically at start-up and then every 24 hours. To run it by hand (postgres mode):

```powershell
npm run retention:run -- --dry-run
```
```powershell
npm run retention:run
```

**What it does** (retention policy §4):
- deletes signals not updated for 90 days, with their revisions;
- deletes messages older than 90 days that no remaining signal uses;
- erases the text of older messages that a live signal still uses, leaving a tombstone;
- prunes gap records older than 90 days.

It prints counts only. **The dry run** executes the same statements in a transaction and rolls back, so it changes nothing.

**Note:** this also applies to the synthetic fixture rows already in `buckslink` (received around 2026-10-22). They become eligible around 2027-01-20.

**Telegram deletions** are applied by the worker as they arrive:
- the text is erased immediately;
- signals that started from a deleted message get status `SOURCE_DELETED`.
