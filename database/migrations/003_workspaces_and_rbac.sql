-- Migration 003: Secure Workspace Identity, Tenancy, RBAC, and Sessions
-- Preserves all existing data and establishes multi-tenant isolation

CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  CREATE TYPE workspace_role AS ENUM ('VIEWER', 'OPERATOR', 'ADMIN');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END$$;

CREATE TABLE IF NOT EXISTS workspace_members (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role workspace_role NOT NULL DEFAULT 'VIEWER',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON workspace_members(user_id);
CREATE INDEX IF NOT EXISTS workspace_members_workspace_idx ON workspace_members(workspace_id);

CREATE TABLE IF NOT EXISTS user_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  role workspace_role NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_sessions_token_hash_idx ON user_sessions(token_hash);
CREATE INDEX IF NOT EXISTS user_sessions_user_workspace_idx ON user_sessions(user_id, workspace_id);

-- Add multi-tenant workspace reference to telegram_sources without breaking existing rows
ALTER TABLE telegram_sources
  ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id);

CREATE INDEX IF NOT EXISTS telegram_sources_workspace_idx ON telegram_sources(workspace_id);

-- Seed Default Workspace (id: 00000000-0000-0000-0000-000000000001)
INSERT INTO workspaces (id, slug, name)
VALUES ('00000000-0000-0000-0000-000000000001', 'default', 'Default Primary Workspace')
ON CONFLICT (id) DO NOTHING;

-- Seed Default Users with salted scrypt hashes (default password: 'Password123!')
-- scrypt format: scrypt$<salt_hex>$<hash_hex>
INSERT INTO users (id, email, password_hash, full_name, is_active)
VALUES
  ('00000000-0000-0000-0000-000000000010', 'admin@buckslink.local', 'scrypt$73616c74797365637265743132333435$e4fdec61e34d3acf09de5f838a41462093f1cf6449819565811b49c99ec7388566c718edcd55dac06dc75350b2892626d31e61bd28859c79bfd30a6d5e8e4667', 'System Administrator', TRUE),
  ('00000000-0000-0000-0000-000000000011', 'operator@buckslink.local', 'scrypt$73616c74797365637265743132333435$e4fdec61e34d3acf09de5f838a41462093f1cf6449819565811b49c99ec7388566c718edcd55dac06dc75350b2892626d31e61bd28859c79bfd30a6d5e8e4667', 'Platform Operator', TRUE),
  ('00000000-0000-0000-0000-000000000012', 'viewer@buckslink.local', 'scrypt$73616c74797365637265743132333435$e4fdec61e34d3acf09de5f838a41462093f1cf6449819565811b49c99ec7388566c718edcd55dac06dc75350b2892626d31e61bd28859c79bfd30a6d5e8e4667', 'Audit Viewer', TRUE)
ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash;

-- Seed Workspace Memberships
INSERT INTO workspace_members (id, workspace_id, user_id, role)
VALUES
  ('00000000-0000-0000-0000-000000000020', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000010', 'ADMIN'),
  ('00000000-0000-0000-0000-000000000021', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000011', 'OPERATOR'),
  ('00000000-0000-0000-0000-000000000022', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000012', 'VIEWER')
ON CONFLICT (workspace_id, user_id) DO NOTHING;

-- Link existing telegram_sources to the default workspace
UPDATE telegram_sources
SET workspace_id = '00000000-0000-0000-0000-000000000001'
WHERE workspace_id IS NULL;
