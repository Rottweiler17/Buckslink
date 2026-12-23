# ADR-003: Telegram ingestion worker (Milestone 5B)

**Status:** **Accepted by the owner on 2026-12-17**, together with the signed-off [terms review](../milestone-5b-telegram-terms-review.md) and [retention policy](../milestone-5b-data-retention-policy.md).

**Owner-confirmed parameters:**
* gap catch-up is bounded at **24 hours / 500 messages per chat**;
* ingestion uses the owner's **main account, listen only** (terms review §8 Q3);
* migration 006 (`telegram_ingest_state`) and the `SOURCE_DELETED` status migration are **approved in principle**. Their SQL is reviewed when implementation starts.
**Depends on:** [ADR-002](ADR-002-telegram-client-in-node-api.md) (GramJS in Node), [data-retention policy](../milestone-5b-data-retention-policy.md).

## Context

5B adds continuous, passive reception of new and edited messages from **allowlisted** chats.

ADR-002 says this must not run inside the request-serving API. A long-lived MTProto connection needs reconnect handling, update-gap recovery, checkpoints and flood control. It also keeps the decrypted session in memory for hours, not milliseconds.

The ingestion path already exists and is tested:
* `ObservatoryRepository.ingest(event, workspaceId)` validates against the allowlist, deduplicates, stores revisions and resolves signals in one transaction;
* it is workspace-scoped (D1 was fixed on 2026-12-17);
* its input is the normalized `TelegramMessageEvent` contract.

## Decision

### 1. A separate worker process

* **Entry point:** `services/telegram-listener/src/worker.ts`, started with `npm run dev:listener`. It is **not** imported by the API.
* **One worker per host.** It serves every workspace whose `telegram_connections.status = 'CONNECTED'`, with one GramJS client per connection.
* **Single owner per connection.** A PostgreSQL advisory lock keyed on the connection ID ensures only one worker holds a given account, even if two are started by mistake.

### 2. Session access

* The worker decrypts `session_encrypted` with the same `TELEGRAM_SESSION_ENCRYPTION_KEY` (single host, same `.env`).
* The API and the worker trust each other through the database only. There is no RPC between them.
* *Rejected for now:* a narrower per-worker key grant. It is unjustified on a single host; revisit for multi-host.

### 3. What the worker listens to

**Accepted events:**
* GramJS `NewMessage` and `EditedMessage`;
* delete updates for channels and groups.

**Filtering.** The chat ID is checked against the in-memory allowlist, which the worker loads from `telegram_sources WHERE enabled`. Non-allowlisted updates are **dropped before any storage or logging**; only counters are kept.

**Pipeline.**
1. A pure normalizer turns the event into a `TelegramMessageEvent`: text or caption, IDs, reply-to, timestamps, and media *kind* only (never the media bytes).
2. `repository.ingest(event, workspaceId)` stores it.

**Deletions** follow the retention policy: an immediate content purge plus a tombstone, and `SOURCE_DELETED` when the deleted message was a signal root.

**Retention job.** The worker also runs the daily 90-day retention job (retention policy §4).

### 4. Forbidden operations (terms review C3 and C6), enforced by a test

The worker must **never** call:
* `messages.readHistory`, `channels.readHistory` or `markAsRead`;
* `account.updateStatus`;
* `messages.setTyping`;
* any send, forward, join, leave or react method;
* `getMessages` or `iterMessages` for backfill. The only exception is bounded gap recovery (§5).

**Enforcement.** A unit test scans `worker.ts` and the normalizer source and fails if any forbidden identifier appears.

### 5. Gap recovery and checkpoints

* **First allowlisting** of a chat collects from that moment only. There is **no historical backfill**, per terms review C4.
* **After downtime,** GramJS/MTProto update-state recovery (`pts`) fetches missed updates. This is bounded: at most **24 hours** or **500 messages per chat**, whichever comes first. Anything older is skipped and recorded as a gap event visible in the dashboard.
* **Checkpoints.** Migration 006 was applied on 2026-12-18. It creates three objects:
  * `telegram_ingest_state`: one row per allowlisted **source** (and so per workspace and chat), holding the last message ID and time and the channel `pts`;
  * `telegram_ingest_gaps`: the gap log;
  * `ingest_*` and `update_*` columns on `telegram_connections`: worker heartbeat and status, plus the account-level update state.

  *(This deviates from the original single-table sketch, because gap events and account-wide state do not fit a per-chat row.)*

### 6. Reliability

* Reconnect uses exponential backoff from 1 s up to 5 min, with jitter.
* `FLOOD_WAIT` is always honoured.
* If the session is revoked (`AUTH_KEY_UNREGISTERED` and similar), the worker sets the connection to `ERROR` and stops that client. It never retries the login.
* Allowlist changes are picked up by a poll every 30 s (no pub/sub, consistent with ADR-001's "no Redis").
* Disconnect or disabling a source stops ingestion for that chat within one poll interval.
* **Kill switch.** `TELEGRAM_INGESTION_ENABLED=false` (the default) makes the worker exit immediately. **Ingestion is opt-in.**

### 7. Observability

* Structured logs contain counts, workspace ID, chat ID and error codes only. **No message text, phone numbers or session data.**
* The dashboard shows per-chat last-received time and gap events, taken from `telegram_ingest_state`.
* `/health` gains a real `telegram` field, derived from the heartbeat. This replaces today's static `not-connected`.

## Consequences

* New process to run, plus one migration (006, `telegram_ingest_state`) that needs approval.
* The API stays short-lived and request-scoped for Telegram. Only the worker holds long-lived sessions.
* Real messages start flowing into `telegram_messages`, so the retention policy becomes binding from the first message.
* **Testing.**
  * The normalizer and allowlist filter are pure functions with unit tests on synthetic fixtures.
  * The worker loop is tested with a mock client.
  * The first live run is a manual owner test, as in 5A.

## Alternatives considered

| Alternative | Why rejected |
|---|---|
| Run inside the API | The API would hold sessions long-term, and API restarts would drop updates (ADR-002) |
| Polling `getHistory` per chat | More API calls (flood and monitoring risk), and closer to "scraping" |
| A Python/Telethon worker | A second runtime, against ADR-002. The adapter boundary keeps it possible later. |


## Implementation status (2026-12-18, step 3)

**Implemented:**
* `services/telegram-listener/src/worker.ts` (entry point and kill switch);
* `ingest-worker.ts` (orchestration);
* `telegram-update-source.ts` (GramJS listen-only source and pure mappers);
* the repository methods for targets, the advisory lock, status and heartbeat, checkpoints and gaps.

**Differences from the text above:**
* A fatal session error sets `telegram_connections.ingest_status = 'ERROR'` and `ingest_error_code`. It does **not** change the connection's own `status`, so the API's login and disconnect flows are unaffected. Reconnecting the account (a new `session_encrypted`) restarts the worker.
* The reconcile tick is **10 s** rather than 30 s, so a retry waits at most about 10 s past its backoff.
* **Bounded gap catch-up (§5)** is implemented (step 3b, 2026-12-18); see the step 3b section below. `WORKER_STOPPED` gaps are now recorded only when no update position has been saved yet (a worker that ran before step 3b).
* **Deletions** are applied immediately (step 4, done 2026-12-18): content purge, tombstone and `SOURCE_DELETED`. The 90-day retention job runs at start-up and every 24 h.
* A storage failure while saving a message is counted and logged by error code; that message is not retried.

**Known operational consideration:** the API (short-lived discovery calls) and the worker (long-lived connection) use the same Telegram authorization concurrently from the same host. MTProto permits this. `AUTH_KEY_DUPLICATED` is treated as fatal if Telegram ever rejects it.

## Live test (2026-12-21, step 6)

The owner ran the live test on their real account, and all checks passed, including recovery after downtime and crash detection. Two display defects found during it (the chat label on live messages, and wording in PostgreSQL mode) were fixed the same day. See [milestone-5b-closeout-report.md](../milestone-5b-closeout-report.md).

## Implementation status (2026-12-18, step 5: observability)

**Implemented (§7):**
* `packages/contracts/src/telegram-ingestion.ts` defines `deriveIngestionState`. It turns the connection status, `ingest_status` and the heartbeat age into one of: `not-connected`, `not-listening`, `starting`, `listening`, `catching-up`, `backoff`, `error`, `stale`. A heartbeat older than **60 s** (six missed ticks) counts as stale.
* `/health` returns the most severe state across all accounts as one word, or `unknown` when storage is down. This replaces the static `not-connected`.
* `GET /api/telegram/ingestion` (VIEWER, workspace-scoped) returns the state, worker status, heartbeat and error code, plus per-chat last received and newest message times (from `telegram_ingest_state`) and the gaps that ended in the last 7 days (at most 20).
* On the dashboard, the Telegram Listener card shows the live state. A new Message Ingestion panel sits on the Telegram tab.

**Also changed:** the Telegram-API transparency notice (ToS 2.2) said BucksLink "does not read or store your messages", which is no longer true once ingestion is on. It now explains what is stored and for how long. **Wording approved by the owner on 2026-12-18.**

## Implementation status (2026-12-18, step 3b: bounded gap recovery)

**Implemented:** `ingest-catchup.ts` (pure bound and sequence tracking), recovery calls in `telegram-update-source.ts`, worker wiring in `ingest-worker.ts`, and repository methods for the saved position (no schema change; migration 006 columns).

**How it works:**
* GramJS 2.26.22 has no working catch-up (`catchUp()` is an empty TODO), so BucksLink calls the MTProto recovery methods itself, only from the update source:
  * `updates.getState`: the current position, on first start or when a position is lost;
  * `updates.getDifference`: missed account updates, at most 10 slices, with `pts_total_limit` 5000;
  * `updates.getChannelDifference`: missed updates of one **allowlisted** channel, only when Telegram reports it as too far behind (`updateChannelTooLong`) or a live hole was seen; at most 5 pages of 100. A channel without a saved position is read from up to 400 updates before its current one, keeping only messages posted after listening stopped (or after it was enabled); see [new-channel-recovery-report.md](../new-channel-recovery-report.md).
* Live updates are received as raw updates (one `Raw` handler instead of three message events) because only those carry `pts` / `pts_count`.
* The worker holds live updates while recovering, applies the 24 h / 500-per-chat bound (earliest first, contiguous from the stop point), records the rest as gaps, then processes the held updates in order.
* The saved position only advances after the updates before it were processed, and never past a hole.
* A test asserts that the recovery calls appear only in the update source and always carry the caps; dialog, participant and full-channel calls are added to the banned list.

**Differences from the text above:**
* **Downtime over 24 hours:** nothing is fetched; the whole period is recorded as a `CATCHUP_TIME_LIMIT` gap per enabled chat. Recovery reads forward from the stop point, so it would only return messages older than the bound. *(Owner to confirm.)*
* **The 500 cap keeps the earliest 500** after the stop point (contiguous history), not the latest. When a channel hits the cap, its saved position is cleared and re-adopted from the next live update, so later checks do not page past the cap.
* Basic-group recovery shares the account sequence, so a "too long" answer there records `UPDATE_STATE_LOST` for every enabled chat.
* Channels that Telegram does not flag are assumed to be covered by the account difference (MTProto behaviour). This is checked in the step 6 live test.
