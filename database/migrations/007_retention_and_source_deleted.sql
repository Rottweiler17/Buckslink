-- Migration 007: retention markers and the SOURCE_DELETED signal status (Milestone 5B, retention policy).
-- Additive only. Re-runnable (IF NOT EXISTS).
--
-- IMPORTANT:
-- * ALTER TYPE ... ADD VALUE cannot be undone with a simple statement (PostgreSQL cannot drop an enum
--   value). Rolling it back requires recreating the type. Treat the new status as permanent.
-- * The new enum value is usable only after this migration's transaction commits. Apply 007 on its own,
--   not in a transaction together with statements that use 'SOURCE_DELETED'.
--
-- Rollback for the other objects:
--   DROP INDEX IF EXISTS idx_telegram_messages_received_at;
--   DROP INDEX IF EXISTS idx_signals_updated_at;
--   ALTER TABLE telegram_messages DROP COLUMN IF EXISTS deleted_at_source, DROP COLUMN IF EXISTS content_purged_at;
--   ALTER TABLE message_revisions DROP COLUMN IF EXISTS content_purged_at;

-- 1. New lifecycle status for a signal whose root message was deleted in Telegram (retention policy R4).
ALTER TYPE signal_status ADD VALUE IF NOT EXISTS 'SOURCE_DELETED';

-- 2. Markers that let the dashboard say "deleted at source" or "content expired" instead of showing
--    blank text, and that let the retention job skip rows it has already purged.
ALTER TABLE telegram_messages
  ADD COLUMN IF NOT EXISTS deleted_at_source TIMESTAMPTZ,      -- set when Telegram reports the message deleted
  ADD COLUMN IF NOT EXISTS content_purged_at TIMESTAMPTZ;      -- set when text/caption/metadata were erased

ALTER TABLE message_revisions
  ADD COLUMN IF NOT EXISTS content_purged_at TIMESTAMPTZ;

-- 3. Indexes for the daily 90-day retention job (retention policy §4). The existing indexes lead with
--    source_id, so they don't serve a global "older than N days" scan.
CREATE INDEX IF NOT EXISTS idx_telegram_messages_received_at ON telegram_messages(received_at);
CREATE INDEX IF NOT EXISTS idx_signals_updated_at ON signals(updated_at);
