# Milestone 5B: close-out report (2026-12-21)

**Status: complete.** The owner reported all 7 checks of the live test (step 6) as passing on 2026-12-21. A read-only database check confirmed them, after the owner re-ran the edit and delete checks in their own allowlisted test channel the same evening; see "Database corroboration".

## Step 6 live test (owner-run, real account)
Guide: [milestone-5b-step6-live-test-guide.md](milestone-5b-step6-live-test-guide.md)

| # | Check | Result |
|---|---|---|
| 0–1 | Preparation; ingestion switched on in `.env` by the owner | Pass |
| 2–3 | Processes started, account connected, chats allowlisted; panel shows LISTENING | Pass |
| 4 | Live messages: new, edit, non-signal, non-allowlisted ignored, deletion purges text and marks SOURCE DELETED | Pass |
| 5 | Recovery after downtime (step 3b) | Pass |
| 6 | Crash detection: NO HEARTBEAT shown after a hard kill. The screenshot shows "Last heartbeat 5 min ago" | Pass |
| 7 | Finish | Pass |

**What the screenshots showed** (no message content is reproduced here):
* PostgreSQL mode.
* 17 stored messages and 4 signals from allowlisted chats.
* Live signals parsed by `deterministic-v1`, with evidence spans.
* Entry type shown as UNKNOWN, with the existing warning "Entry price is present, but wording does not establish MARKET, LIMIT, or STOP". This is the parser's existing, expected behaviour for "SELL X @ price" wording.

**This confirms the open point from step 3b:** missed channel messages were recovered after downtime, consistent with Telegram including them in the account difference.

## Database corroboration (read-only, counts only, 2026-12-21)
Method: read-only transactions on `buckslink`, reporting counts only. Parser results were counted by running BucksLink's own deterministic parser in a local script that printed counts only, with no message text.

| Check | Database evidence | Verdict |
|---|---|---|
| Listening, new messages | 9 messages received on 2026-12-21, all in **one** allowlisted chat; 2 new signals (OBSERVED) | Confirmed |
| Worker state saved | Connection `CONNECTED`, a saved update position, and channel `pts` for that chat | Confirmed |
| Crash detection | `ingest_status` = RUNNING with the last heartbeat at 17:15, matching the NO HEARTBEAT screenshot after a hard kill | Confirmed |
| **Edit** | First check: 0 edited messages. Re-run (18:34): 2 messages with `edited_at` in the owner's test channel | **Confirmed on re-run** |
| **Delete** | First check: none. Re-run: 2 messages with `deleted_at_source` and content purged, 4 revisions purged, 2 signals in `SOURCE_DELETED` | **Confirmed on re-run** |
| Recovery after downtime | No gap records. Recovered messages cannot be told apart from live ones in the database | Not contradicted; not provable from the data |
| Non-allowlisted chats ignored | Messages exist for one chat only | Consistent |

**Correction:** the first check wrongly attributed the 9 messages to a real signal channel; they were in the owner's own **Buckslink** test channel. The edit and delete checks were re-run there and confirmed. Messages are also flowing from one real signal channel (2 so far), as expected.

## Defects found in the live test, fixed the same day
1. **Wrong chat label on live messages.**
   * Every message showed "Source Telegram Chat: #10001", the synthetic fixture chat. The dashboard fell back to that value because live messages deliberately carry minimal metadata (`{origin: 'telegram'}`), with no chat ID in it.
   * **Fix:** `listMessages` now returns `sourceTelegramChatId` and `sourceTitle` from the message's source, in both the fixture and PostgreSQL repositories. The dashboard shows "Title (chat ID)" and no longer falls back to `10001`. The known-sources tracker uses the same fields.
   * A new unit test and an integration assertion cover this.
2. **Stale wording.** The signal counter said "From allowlisted synthetic sources" in PostgreSQL mode. It now says "From your allowlisted Telegram chats" there, and keeps the old wording in fixture mode.

**Files:** `repository.ts`, `postgres-repository.ts`, `fixture-repository.ts`, `apps/dashboard/app/page.tsx`, `tests/ingestion-status.test.ts`, `tests/integration/postgres-repository.test.ts`.

**Verification:**
* `npm test`: 141/141.
* `npm run test:integration`: 22/22 (throwaway schema).
* Typecheck (root and dashboard) and lint: clean.
* `npm run build` could not run, because the owner's running dashboard dev server holds `apps/dashboard/.next` (EPERM). The process was left untouched, as agreed. Re-run the build once that server is stopped.

## Milestone 5B summary
| Step | Delivered | Report |
|---|---|---|
| Prep | Terms review (C1–C8), retention policy, ADR-003, migrations 006/007 | [signoff](milestone-5b-signoff-report.md), [migrations](migrations-006-007-completion-report.md) |
| 2 | Pure normalizer and allowlist | [step 2](milestone-5b-step2-normalizer-report.md) |
| 3 | Listen-only worker, lock, backoff, heartbeat, kill switch | [step 3](milestone-5b-step3-worker-report.md) |
| 3b | Bounded gap recovery (24 h / 500 per chat) | [step 3b](milestone-5b-step3b-catchup-report.md) |
| 4 | Deletion purge, SOURCE_DELETED, 90-day retention job | [step 4](milestone-5b-step4-retention-report.md) |
| 5 | Real status in `/health` and the dashboard; transparency notice updated (approved) | [step 5](milestone-5b-step5-status-report.md) |
| 6 | Owner live test: all checks passed | this report |

## Still open (owner decisions; carried over, not started)
* Phone number at rest.
* Pruning channels the account has left.
* The discovery cap of 1000.
* Remaining audit item D3. (D2 and D4 were fixed by migration 008 on 2026-12-22. D6: a [migration runner](results-r-and-migration-runner-report.md) exists; `buckslink` was recorded on 2026-12-22.)
* Dependency upgrades: postcss via Next 16, zod v4, semver.
* A user-facing privacy notice before anyone other than the owner connects an account (compliance §6.3 item 4).
* **Template default:** the owner changed `.env.example` to `TELEGRAM_INGESTION_ENABLED=true` and chose to keep it that way (2026-12-21). The code default is still `false`, so ingestion stays off when the variable is missing. A new setup copied from the template, however, will listen as soon as an account is connected and the worker runs.
* **Operational:** `TELEGRAM_INGESTION_ENABLED` is now `true` in the owner's `.env`. Leave the worker running only while it should listen. Retention runs at worker start-up and every 24 h.

No next milestone is proposed here. The roadmap is the owner's decision.
