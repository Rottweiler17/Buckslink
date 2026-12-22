-- Migration 008: two missing integrity rules (audit items D2 and D4). Changes no data. Re-runnable.
--
-- Fails without changing anything if existing rows break a rule. Check first; both must return 0:
--   SELECT count(*) FROM telegram_sources WHERE workspace_id IS NULL;
--   SELECT count(*) FROM (SELECT 1 FROM signal_revisions GROUP BY signal_id, revision_number HAVING count(*) > 1) d;
--
-- Rollback:
--   ALTER TABLE signal_revisions DROP CONSTRAINT IF EXISTS uq_signal_revision_number;
--   ALTER TABLE telegram_sources ALTER COLUMN workspace_id DROP NOT NULL;

-- 1. D2: every source belongs to a workspace. A NULL also escaped UNIQUE (workspace_id, telegram_chat_id).
ALTER TABLE telegram_sources ALTER COLUMN workspace_id SET NOT NULL;

-- 2. D4: a signal cannot have two revisions with the same number.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'signal_revisions'::regclass AND conname = 'uq_signal_revision_number'
  ) THEN
    ALTER TABLE signal_revisions ADD CONSTRAINT uq_signal_revision_number UNIQUE (signal_id, revision_number);
  END IF;
END$$;
