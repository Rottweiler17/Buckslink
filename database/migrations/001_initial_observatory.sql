CREATE TABLE telegram_sources (
  id UUID PRIMARY KEY,
  telegram_chat_id BIGINT NOT NULL UNIQUE,
  display_title TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  configuration JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE telegram_messages (
  id UUID PRIMARY KEY,
  source_id UUID NOT NULL REFERENCES telegram_sources(id),
  telegram_message_id BIGINT NOT NULL,
  reply_to_telegram_message_id BIGINT,
  content TEXT,
  message_at TIMESTAMPTZ NOT NULL,
  edited_at TIMESTAMPTZ,
  media_metadata JSONB,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_event_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (source_id, telegram_message_id)
);
CREATE INDEX telegram_messages_source_message_at_idx ON telegram_messages(source_id, message_at DESC);

CREATE TABLE message_revisions (
  id UUID PRIMARY KEY,
  message_id UUID NOT NULL REFERENCES telegram_messages(id),
  revision_number INTEGER NOT NULL CHECK (revision_number > 0),
  content_snapshot TEXT,
  edited_at TIMESTAMPTZ,
  event_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (message_id, revision_number)
);

CREATE TYPE signal_direction AS ENUM ('BUY', 'SELL');
CREATE TYPE signal_status AS ENUM ('OBSERVED', 'AMBIGUOUS', 'UNCLASSIFIED');
CREATE TABLE signals (
  id UUID PRIMARY KEY,
  source_id UUID NOT NULL REFERENCES telegram_sources(id),
  root_message_id UUID NOT NULL REFERENCES telegram_messages(id),
  instrument TEXT,
  direction signal_direction,
  entry_specification JSONB,
  stop_loss NUMERIC(20, 8),
  take_profit_levels JSONB NOT NULL DEFAULT '[]'::jsonb,
  lifecycle_status signal_status NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE signal_revisions (
  id UUID PRIMARY KEY,
  signal_id UUID NOT NULL REFERENCES signals(id),
  source_message_id UUID NOT NULL REFERENCES telegram_messages(id),
  structured_interpretation JSONB NOT NULL,
  uncertainty JSONB NOT NULL DEFAULT '{}'::jsonb,
  explanation TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
