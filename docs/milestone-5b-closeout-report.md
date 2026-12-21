# Milestone 5B: close-out report (2026-12-21)

**Status: complete.** The owner's live test (step 6) passed all 7 checks on 2026-12-21. This rests on the owner's report and dashboard screenshots. A read-only database check is offered but has not been run yet (see "Database corroboration").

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
* Remaining audit items D2, D3, D4 and D6.
* Dependency upgrades: postcss via Next 16, zod v4, semver.
* A user-facing privacy notice before anyone other than the owner connects an account (compliance §6.3 item 4).
* **Template default:** the owner changed `.env.example` to `TELEGRAM_INGESTION_ENABLED=true` and chose to keep it that way (2026-12-21). The code default is still `false`, so ingestion stays off when the variable is missing. A new setup copied from the template, however, will listen as soon as an account is connected and the worker runs.
* **Operational:** `TELEGRAM_INGESTION_ENABLED` is now `true` in the owner's `.env`. Leave the worker running only while it should listen. Retention runs at worker start-up and every 24 h.

No next milestone is proposed here. The roadmap is the owner's decision.
