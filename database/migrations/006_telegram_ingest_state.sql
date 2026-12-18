-- Migration 006: Telegram ingestion state (Milestone 5B, ADR-003).
-- Additive only: two new tables and nullable columns. No existing data is modified.
-- Re-runnable (IF NOT EXISTS). Requires PostgreSQL 13+ (gen_random_uuid).
--
-- Rollback (only while the tables are unused; it drops ingestion progress):
--   DROP TABLE IF EXISTS telegram_ingest_gaps;
--   DROP TABLE IF EXISTS telegram_ingest_state;
--   ALTER TABLE telegram_connections
--     DROP COLUMN IF EXISTS ingest_status, DROP COLUMN IF EXISTS ingest_heartbeat_at,
--     DROP COLUMN IF EXISTS ingest_error_code, DROP COLUMN IF EXISTS update_pts,
--     DROP COLUMN IF EXISTS update_qts, DROP COLUMN IF EXISTS update_date, DROP COLUMN IF EXISTS update_seq;

-- 1. Per-chat checkpoint: where ingestion stopped for each allowlisted source.
--    Keyed by source, so it is workspace-scoped through telegram_sources.
--    Holds no message content (retention policy §2).
CREATE TABLE IF NOT EXISTS telegram_ingest_state (
  source_id UUID PRIMARY KEY REFERENCES telegram_sources(id) ON DELETE CASCADE,
  last_message_id BIGINT,              -- highest Telegram message id stored for this chat
  last_message_at TIMESTAMPTZ,         -- Telegram timestamp of that message
  last_received_at TIMESTAMPTZ,        -- when BucksLink last received any update for this chat
  channel_pts INTEGER,                 -- channel/supergroup update sequence, used for bounded gap recovery
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_ingest_state_ids CHECK (last_message_id IS NULL OR last_message_id > 0),
  CONSTRAINT chk_ingest_state_pts CHECK (channel_pts IS NULL OR channel_pts >= 0)
);

-- 2. Gap log: missed periods the worker could not (or was not allowed to) recover.
--    ADR-003 §5 caps catch-up at 24 hours / 500 messages per chat. Anything beyond that is recorded
--    here and shown in the dashboard. Rows older than 90 days are pruned (retention policy §4).
CREATE TABLE IF NOT EXISTS telegram_ingest_gaps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id UUID NOT NULL REFERENCES telegram_sources(id) ON DELETE CASCADE,
  gap_from TIMESTAMPTZ NOT NULL,
  gap_to TIMESTAMPTZ NOT NULL,
  skipped_messages INTEGER,            -- NULL when Telegram does not report how many were skipped
  reason VARCHAR(32) NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_ingest_gap_range CHECK (gap_to >= gap_from),
  CONSTRAINT chk_ingest_gap_skipped CHECK (skipped_messages IS NULL OR skipped_messages >= 0),
  CONSTRAINT chk_ingest_gap_reason CHECK (reason IN ('CATCHUP_TIME_LIMIT', 'CATCHUP_COUNT_LIMIT', 'UPDATE_STATE_LOST', 'WORKER_STOPPED'))
);
CREATE INDEX IF NOT EXISTS idx_ingest_gaps_source_detected ON telegram_ingest_gaps(source_id, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_ingest_gaps_detected ON telegram_ingest_gaps(detected_at);

-- 3. Per-account worker status and MTProto account-level update state on the existing connection row.
--    Deleted with the connection on disconnect (already transactional). All columns are nullable,
--    so existing rows stay valid.
ALTER TABLE telegram_connections
  ADD COLUMN IF NOT EXISTS ingest_status VARCHAR(16),          -- NULL means the worker never ran for this connection
  ADD COLUMN IF NOT EXISTS ingest_heartbeat_at TIMESTAMPTZ,    -- drives the real "telegram" field in /health
  ADD COLUMN IF NOT EXISTS ingest_error_code VARCHAR(64),      -- Telegram error code only, never message text
  ADD COLUMN IF NOT EXISTS update_pts INTEGER,                 -- account-level update state (updates.getDifference)
  ADD COLUMN IF NOT EXISTS update_qts INTEGER,
  ADD COLUMN IF NOT EXISTS update_date TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS update_seq INTEGER;

ALTER TABLE telegram_connections DROP CONSTRAINT IF EXISTS chk_telegram_ingest_status;
ALTER TABLE telegram_connections ADD CONSTRAINT chk_telegram_ingest_status
  CHECK (ingest_status IS NULL OR ingest_status IN ('STARTING', 'RUNNING', 'CATCHING_UP', 'BACKOFF', 'STOPPED', 'ERROR'));
