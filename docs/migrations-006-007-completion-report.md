# Completion Report — Migrations 006 & 007 (5B step 1)

**Date:** 2026-12-18
**Approval:** The owner approved the SQL and said to "test then apply".
**Scope:**
* Schema only, and additive only. No existing data, column or constraint was changed.
* **No application code was changed.** Nothing writes to the new objects yet; that comes in 5B steps 3–4.

## What was added

| Migration | Objects |
|---|---|
| `006_telegram_ingest_state.sql` | Table `telegram_ingest_state` (per-source checkpoint, no content); table `telegram_ingest_gaps` (gap log); nullable columns on `telegram_connections`: `ingest_status`, `ingest_heartbeat_at`, `ingest_error_code`, `update_pts`, `update_qts`, `update_date`, `update_seq`, with check `chk_telegram_ingest_status`; 2 gap-log indexes |
| `007_retention_and_source_deleted.sql` | Enum value `signal_status.SOURCE_DELETED` (**permanent**); columns `telegram_messages.deleted_at_source` and `content_purged_at`, and `message_revisions.content_purged_at`; indexes `idx_telegram_messages_received_at` and `idx_signals_updated_at` |

## Process and evidence

1. **Throwaway-schema test.** 006 and 007 were added to the integration suite, which applies 001–007 and then **runs 006 and 007 a second time** (idempotency). A new test exercises:
   * checkpoint uniqueness and checks;
   * the gap-log checks;
   * the worker-status constraint;
   * that existing repository code is unaffected;
   * that `SOURCE_DELETED` is usable;
   * the retention markers and all 4 new indexes.

   **Result: 18/18 pass.** No leftover schemas.
2. **Pre-apply check on `buckslink`** (read-only):
   * 11 tables;
   * none of the new objects;
   * 7 `signal_status` values;
   * the throwaway run left `public` untouched.
3. **Backup.** A schema-only `pg_dump` of `public` (structure only, no data, so no password hashes or sessions) was saved locally to `buckslink-schema-before-006.sql` in the session scratchpad.
4. **Apply.** 006 and then 007, each as one atomic statement batch, with 007 on its own. Both reported `APPLIED`.
5. **Post-apply verification** (read-only):
   * 13 tables;
   * every new column, constraint and index is present;
   * `signal_status` now ends with `SOURCE_DELETED`;
   * **row counts are unchanged** (5 sources, 8 messages, 2 signals, 0 connections, 3 users);
   * the schema diff against the backup shows **only additions**.
6. **App compatibility.** A read-only repository smoke test against the migrated `buckslink` passed: health, signals, messages, sources, connection, channels. `npm test` passed 89/89.

## Rollback

* **006** and the non-enum parts of **007**: the rollback SQL is in each file's header comment. It is safe while the new objects are unused.
* **`SOURCE_DELETED`**: cannot be removed simply. Recreating the type would be required.

## Docs updated

| File | Change |
|---|---|
| `docs/runbooks.md` | Migrations 001–007, the 007 caution, the 13-table check, and the integration suite at 18 tests |
| `docs/postgresql-local-setup-guide.md` | Seven migrations; 13 tables |
| `docs/data-model.md` | 13 tables, with the new objects and columns |
| `docs/decisions/ADR-003-telegram-ingestion-worker.md` | The actual objects, plus a note on the deviation from the single-table sketch |
| `tests/integration/postgres-repository.test.ts` | Applies 006 and 007 twice; new migration test |

## Follow-ups (planned in later 5B steps, not done here)

* Add `SOURCE_DELETED` to the TypeScript `SignalLifecycleStatus` type, the API `status` filter and the dashboard.
* `disconnectTelegram`: also clear the `telegram_ingest_state` rows for the disconnected account's sources.
* Retention job and delete handler (step 4); worker heartbeat and real `/health` (steps 3 and 5).
