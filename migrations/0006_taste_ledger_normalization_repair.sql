-- Forward migration: normalize internal whitespace in taste ledger keys consistently
-- with runtime normalizeSignalValue() and preserve/aggregate all active contributions.

-- 1. Repair taste_signal_contributions canonical keys without dropping distinct item contributions
CREATE TABLE IF NOT EXISTS taste_signal_contributions_repaired (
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

INSERT OR REPLACE INTO taste_signal_contributions_repaired (
  id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at
)
SELECT
  id,
  workspace_id,
  source_item_key,
  dimension,
  TRIM(value),
  LOWER(TRIM(
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
      COALESCE(NULLIF(normalized_value, ''), value),
      CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '),
      '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' ')
  )),
  contribution_weight,
  forgotten,
  updated_at
FROM taste_signal_contributions
WHERE TRIM(COALESCE(NULLIF(normalized_value, ''), value)) != ''
ORDER BY forgotten DESC, updated_at ASC;

-- Also recover any learned taste_signals row with source_item_key that may not yet have a ledger row
INSERT OR IGNORE INTO taste_signal_contributions_repaired (
  id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at
)
SELECT
  'legacy:' || id,
  workspace_id,
  source_item_key,
  dimension,
  TRIM(value),
  LOWER(TRIM(
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
      value,
      CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '),
      '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' ')
  )),
  weight,
  forgotten,
  updated_at
FROM taste_signals
WHERE source = 'learned'
  AND source_item_key IS NOT NULL
  AND TRIM(value) != '';

DROP TABLE taste_signal_contributions;
ALTER TABLE taste_signal_contributions_repaired RENAME TO taste_signal_contributions;

CREATE INDEX IF NOT EXISTS idx_taste_contrib_lookup
  ON taste_signal_contributions(workspace_id, dimension, normalized_value, forgotten);

CREATE INDEX IF NOT EXISTS idx_taste_contrib_item
  ON taste_signal_contributions(workspace_id, source_item_key);

-- 2. Rebuild taste_signals with canonical normalized_value, isolated manual rules,
-- and learned aggregates computed from active ledger contributions.
CREATE TABLE IF NOT EXISTS taste_signals_repaired (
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

-- Preserve manual signals cleanly (prefer active and newest when normalized values collide)
INSERT OR REPLACE INTO taste_signals_repaired (
  id, workspace_id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at
)
SELECT
  id,
  workspace_id,
  dimension,
  TRIM(value),
  LOWER(TRIM(
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
      value,
      CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '),
      '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' ')
  )),
  MAX(-5.0, MIN(5.0, ROUND(weight, 2))),
  'manual',
  NULL,
  forgotten,
  updated_at
FROM taste_signals
WHERE source = 'manual'
  AND TRIM(value) != ''
ORDER BY forgotten DESC, updated_at ASC;

-- Preserve any unattributed historical learned signals (source_item_key IS NULL)
INSERT OR IGNORE INTO taste_signals_repaired (
  id, workspace_id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at
)
SELECT
  MIN(id),
  workspace_id,
  dimension,
  TRIM(value),
  LOWER(TRIM(
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
      value,
      CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '),
      '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' ')
  )),
  MAX(-5.0, MIN(5.0, ROUND(SUM(CASE WHEN forgotten = 0 THEN weight ELSE 0 END), 2))),
  'learned',
  NULL,
  MIN(forgotten),
  MAX(updated_at)
FROM taste_signals
WHERE source = 'learned'
  AND source_item_key IS NULL
  AND TRIM(value) != ''
GROUP BY
  workspace_id,
  dimension,
  LOWER(TRIM(
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
      value,
      CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '),
      '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' ')
  ));

-- Re-aggregate forgotten-only ledger keys first (overwritten below if any active contribution exists)
INSERT OR REPLACE INTO taste_signals_repaired (
  id, workspace_id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at
)
SELECT
  'agg:' || MIN(id),
  workspace_id,
  dimension,
  MAX(value),
  normalized_value,
  MAX(-5.0, MIN(5.0, ROUND(AVG(contribution_weight), 2))),
  'learned',
  MAX(source_item_key),
  1,
  MAX(updated_at)
FROM taste_signal_contributions
WHERE forgotten = 1
GROUP BY workspace_id, dimension, normalized_value;

-- Re-aggregate all active per-item contributions into learned taste_signals
INSERT OR REPLACE INTO taste_signals_repaired (
  id, workspace_id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at
)
SELECT
  COALESCE(
    (
      SELECT ts.id FROM taste_signals ts
      WHERE ts.workspace_id = c.workspace_id
        AND ts.dimension = c.dimension
        AND LOWER(TRIM(
          REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
            ts.value,
            CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '),
            '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' '), '  ', ' ')
        )) = c.normalized_value
        AND ts.source = 'learned'
      ORDER BY ts.updated_at DESC
      LIMIT 1
    ),
    'agg:' || MIN(c.id)
  ),
  c.workspace_id,
  c.dimension,
  (
    SELECT c2.value FROM taste_signal_contributions c2
    WHERE c2.workspace_id = c.workspace_id
      AND c2.dimension = c.dimension
      AND c2.normalized_value = c.normalized_value
      AND c2.forgotten = 0
    ORDER BY c2.updated_at DESC
    LIMIT 1
  ),
  c.normalized_value,
  MAX(-5.0, MIN(5.0, ROUND(SUM(c.contribution_weight), 2))),
  'learned',
  (
    SELECT c2.source_item_key FROM taste_signal_contributions c2
    WHERE c2.workspace_id = c.workspace_id
      AND c2.dimension = c.dimension
      AND c2.normalized_value = c.normalized_value
      AND c2.forgotten = 0
    ORDER BY c2.updated_at DESC
    LIMIT 1
  ),
  0,
  MAX(c.updated_at)
FROM taste_signal_contributions c
WHERE c.forgotten = 0
GROUP BY c.workspace_id, c.dimension, c.normalized_value;

DROP TABLE taste_signals;
ALTER TABLE taste_signals_repaired RENAME TO taste_signals;

CREATE INDEX IF NOT EXISTS idx_taste_workspace ON taste_signals(workspace_id, forgotten, weight DESC);
