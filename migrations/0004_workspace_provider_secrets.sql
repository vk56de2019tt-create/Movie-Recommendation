CREATE TABLE IF NOT EXISTS workspace_provider_secrets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  iv TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  last_four TEXT NOT NULL,
  last_tested_at TEXT,
  last_test_status TEXT,
  last_test_detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_workspace_secrets_workspace ON workspace_provider_secrets(workspace_id);
