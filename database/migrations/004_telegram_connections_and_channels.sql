-- Migration 004: Telegram connections, session state, discovered channels, and workspace isolation for sources.
-- Safe, reversible migration for BucksLink Milestone 5A.

-- 1. telegram_connections
CREATE TABLE IF NOT EXISTS telegram_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  telegram_user_id BIGINT,
  phone_number VARCHAR(32) NOT NULL,
  first_name VARCHAR(128),
  username VARCHAR(128),
  session_encrypted TEXT,
  status VARCHAR(32) NOT NULL DEFAULT 'PENDING_AUTH',
  error_message TEXT,
  flow_state_encrypted TEXT,
  flow_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_telegram_connection_workspace UNIQUE (workspace_id),
  CONSTRAINT chk_telegram_connection_status CHECK (status IN ('PENDING_AUTH', 'REQUIRES_2FA', 'CONNECTED', 'DISCONNECTED', 'ERROR')),
  CONSTRAINT chk_connected_requires_session CHECK (status != 'CONNECTED' OR session_encrypted IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_telegram_connections_workspace ON telegram_connections(workspace_id);

-- 2. telegram_discovered_channels
CREATE TABLE IF NOT EXISTS telegram_discovered_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  telegram_chat_id BIGINT NOT NULL,
  title VARCHAR(255) NOT NULL,
  chat_type VARCHAR(32) NOT NULL,
  username VARCHAR(128),
  is_creator BOOLEAN NOT NULL DEFAULT FALSE,
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  can_send_messages BOOLEAN NOT NULL DEFAULT FALSE,
  participants_count INT,
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_workspace_discovered_channel UNIQUE (workspace_id, telegram_chat_id),
  CONSTRAINT chk_channel_chat_type CHECK (chat_type IN ('channel', 'supergroup', 'group'))
);

CREATE INDEX IF NOT EXISTS idx_discovered_channels_workspace ON telegram_discovered_channels(workspace_id);

-- 3. telegram_sources uniqueness constraint update
-- Ensure workspace-scoped uniqueness so different workspaces can monitor the same channel without collision
ALTER TABLE telegram_sources DROP CONSTRAINT IF EXISTS telegram_sources_telegram_chat_id_key;
ALTER TABLE telegram_sources DROP CONSTRAINT IF EXISTS uq_workspace_telegram_source;
ALTER TABLE telegram_sources ADD CONSTRAINT uq_workspace_telegram_source UNIQUE (workspace_id, telegram_chat_id);
