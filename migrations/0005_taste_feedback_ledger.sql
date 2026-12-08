-- Reversible per-item taste learning ledger + normalized manual/learned separation

CREATE TABLE IF NOT EXISTS taste_signals_v2 (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  dimension TEXT NOT NULL,
  value TEXT NOT NULL,
  normalized_value TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  source TEXT NOT NULL DEFAULT 'learned',
  source_item_key TEXT,
  forgotten INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, dimension, normalized_value, source)
);

INSERT OR IGNORE INTO taste_signals_v2 (
  id, workspace_id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at
)
SELECT
  id,
  workspace_id,
  dimension,
  value,
  LOWER(TRIM(value)),
  weight,
  source,
  source_item_key,
  forgotten,
  updated_at
FROM taste_signals
ORDER BY ABS(weight) DESC, updated_at DESC;

DROP TABLE taste_signals;
ALTER TABLE taste_signals_v2 RENAME TO taste_signals;

CREATE INDEX IF NOT EXISTS idx_taste_workspace ON taste_signals(workspace_id, forgotten, weight DESC);

CREATE TABLE IF NOT EXISTS taste_signal_contributions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_item_key TEXT NOT NULL,
  dimension TEXT NOT NULL,
  value TEXT NOT NULL,
  normalized_value TEXT NOT NULL,
  contribution_weight REAL NOT NULL,
  forgotten INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, source_item_key, dimension, normalized_value)
);

CREATE INDEX IF NOT EXISTS idx_taste_contrib_lookup
  ON taste_signal_contributions(workspace_id, dimension, normalized_value, forgotten);

CREATE INDEX IF NOT EXISTS idx_taste_contrib_item
  ON taste_signal_contributions(workspace_id, source_item_key);

INSERT OR IGNORE INTO taste_signal_contributions (
  id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at
)
SELECT
  'legacy:' || id,
  workspace_id,
  source_item_key,
  dimension,
  value,
  normalized_value,
  weight,
  forgotten,
  updated_at
FROM taste_signals
WHERE source = 'learned' AND source_item_key IS NOT NULL;
