-- Migration 002: Signal Lifecycle, Context Threading & Revisions
-- Extends signals and signal_revisions for Milestone 2 without deleting or altering existing data

ALTER TYPE signal_status ADD VALUE IF NOT EXISTS 'ACTIVE';
ALTER TYPE signal_status ADD VALUE IF NOT EXISTS 'MODIFIED';
ALTER TYPE signal_status ADD VALUE IF NOT EXISTS 'CLOSED';
ALTER TYPE signal_status ADD VALUE IF NOT EXISTS 'CANCELLED';

ALTER TABLE signals
  ADD COLUMN IF NOT EXISTS last_action_type TEXT NOT NULL DEFAULT 'ENTRY',
  ADD COLUMN IF NOT EXISTS related_message_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS signals_source_updated_idx ON signals(source_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS signals_root_message_idx ON signals(root_message_id);

ALTER TABLE signal_revisions
  ADD COLUMN IF NOT EXISTS revision_number INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS action_type TEXT NOT NULL DEFAULT 'ENTRY';

CREATE INDEX IF NOT EXISTS signal_revisions_signal_rev_idx ON signal_revisions(signal_id, revision_number DESC);
