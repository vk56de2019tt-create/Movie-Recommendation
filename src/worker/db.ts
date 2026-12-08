import type {D1Database, KVNamespace} from '@cloudflare/workers-types';
import {DEFAULT_CATEGORIES} from '../shared/categories';
import type {WorkerEnv} from './env';
import {normalizeSignalValue} from './libraryRoutes';

const schemaReadyDbs = new WeakSet<object>();
const researchMetadataReadyDbs = new WeakSet<object>();
const workspaceSecretsTableReadyDbs = new WeakSet<object>();
const tasteFeedbackSchemaReadyDbs = new WeakSet<object>();

const RESEARCH_METADATA_COLUMNS: Array<{name: string; definition: string}> = [
  {name: 'genres_json', definition: 'TEXT'},
  {name: 'moods_json', definition: 'TEXT'},
  {name: 'themes_json', definition: 'TEXT'},
  {name: 'format', definition: 'TEXT'},
  {name: 'catalog_verified', definition: 'INTEGER'},
  {name: 'constraints_verified', definition: 'INTEGER'},
  {name: 'verification_status', definition: 'TEXT'},
  {name: 'unverified_constraints_json', definition: 'TEXT'},
];

const BOOTSTRAP_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS user (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    emailVerified INTEGER NOT NULL DEFAULT 0,
    image TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY,
    expiresAt TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    ipAddress TEXT,
    userAgent TEXT,
    userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS account (
    id TEXT PRIMARY KEY,
    accountId TEXT NOT NULL,
    providerId TEXT NOT NULL,
    userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    accessToken TEXT,
    refreshToken TEXT,
    idToken TEXT,
    accessTokenExpiresAt TEXT,
    refreshTokenExpiresAt TEXT,
    scope TEXT,
    password TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS verification (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL,
    value TEXT NOT NULL,
    expiresAt TEXT NOT NULL,
    createdAt TEXT,
    updatedAt TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    user_id TEXT REFERENCES user(id) ON DELETE SET NULL,
    label TEXT NOT NULL DEFAULT 'Screening Room',
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS category_definitions (
    slug TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    description TEXT NOT NULL,
    media_family TEXT NOT NULL DEFAULT 'watchable',
    is_custom INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 100,
    enabled INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS library_items (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    item_key TEXT NOT NULL,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    year INTEGER,
    runtime_minutes INTEGER,
    country TEXT,
    language TEXT,
    creators TEXT,
    summary TEXT,
    source_url TEXT,
    source_name TEXT,
    poster_url TEXT,
    metadata_json TEXT,
    in_watchlist INTEGER NOT NULL DEFAULT 0,
    watched INTEGER NOT NULL DEFAULT 0,
    watched_at TEXT,
    is_favorite INTEGER NOT NULL DEFAULT 0,
    sentiment TEXT,
    rating INTEGER,
    notes TEXT,
    is_hidden INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(workspace_id, item_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_library_workspace ON library_items(workspace_id, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS collections (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS collection_items (
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    library_item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
    added_at TEXT NOT NULL,
    PRIMARY KEY(collection_id, library_item_id)
  )`,
  `CREATE TABLE IF NOT EXISTS taste_signals (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_taste_workspace ON taste_signals(workspace_id, forgotten, weight DESC)`,
  `CREATE TABLE IF NOT EXISTS taste_signal_contributions (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_taste_contrib_lookup ON taste_signal_contributions(workspace_id, dimension, normalized_value, forgotten)`,
  `CREATE INDEX IF NOT EXISTS idx_taste_contrib_item ON taste_signal_contributions(workspace_id, source_item_key)`,
  `CREATE TABLE IF NOT EXISTS exclusions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    normalized_value TEXT NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(workspace_id, kind, normalized_value)
  )`,
  `CREATE TABLE IF NOT EXISTS discovery_runs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    mode TEXT NOT NULL,
    query TEXT,
    category TEXT NOT NULL,
    custom_category_detail TEXT,
    filters_json TEXT,
    overrides_json TEXT,
    summary TEXT,
    results_json TEXT NOT NULL,
    ai_provider_used TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_runs_workspace ON discovery_runs(workspace_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS research_sessions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    current_stage INTEGER NOT NULL DEFAULT 0,
    stage_label TEXT NOT NULL,
    query TEXT NOT NULL,
    category TEXT NOT NULL,
    custom_category_detail TEXT,
    filters_json TEXT,
    overrides_json TEXT,
    interpreted_intent_json TEXT,
    search_plan_json TEXT,
    sources_status_json TEXT,
    final_synthesis_json TEXT,
    error_message TEXT,
    subrequests_used INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_research_workspace ON research_sessions(workspace_id, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS research_steps (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES research_sessions(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    stage_number INTEGER NOT NULL,
    stage_name TEXT NOT NULL,
    status TEXT NOT NULL,
    detail TEXT NOT NULL,
    metrics_json TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS research_candidates (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES research_sessions(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    normalized_key TEXT NOT NULL,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    year INTEGER,
    runtime_minutes INTEGER,
    country TEXT,
    language TEXT,
    creators TEXT,
    description TEXT,
    genres_json TEXT,
    moods_json TEXT,
    themes_json TEXT,
    format TEXT,
    sources_json TEXT NOT NULL,
    investigated INTEGER NOT NULL DEFAULT 0,
    verified INTEGER NOT NULL DEFAULT 0,
    catalog_verified INTEGER,
    constraints_verified INTEGER,
    verification_status TEXT,
    unverified_constraints_json TEXT,
    excluded_reason TEXT,
    match_score REAL NOT NULL DEFAULT 0,
    match_rationale TEXT,
    fit_factors_json TEXT,
    rank_order INTEGER,
    created_at TEXT NOT NULL,
    UNIQUE(session_id, normalized_key)
  )`,
  `CREATE TABLE IF NOT EXISTS workspace_provider_secrets (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_workspace_secrets_workspace ON workspace_provider_secrets(workspace_id)`,
];

async function ensureResearchMetadataColumns(db: D1Database): Promise<void> {
  if (researchMetadataReadyDbs.has(db)) {
    return;
  }
  try {
    const info = await db.prepare('PRAGMA table_info(research_candidates)').all<{name: string}>();
    const existing = new Set((info.results || []).map((column) => column.name));
    for (const column of RESEARCH_METADATA_COLUMNS) {
      if (existing.has(column.name)) {
        continue;
      }
      try {
        await db.prepare(`ALTER TABLE research_candidates ADD COLUMN ${column.name} ${column.definition}`).run();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/duplicate column/i.test(msg)) {
          throw err;
        }
      }
    }
    researchMetadataReadyDbs.add(db);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no such table/i.test(msg)) {
      return;
    }
    throw err;
  }
}

async function ensureWorkspaceSecretsTable(db: D1Database): Promise<void> {
  if (workspaceSecretsTableReadyDbs.has(db)) {
    return;
  }
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS workspace_provider_secrets (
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
      )`,
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_workspace_secrets_workspace ON workspace_provider_secrets(workspace_id)`)
    .run();
  workspaceSecretsTableReadyDbs.add(db);
}

interface RawTasteSignalRow {
  id: string;
  workspace_id: string;
  dimension: string;
  value: string;
  normalized_value?: string | null;
  weight: number;
  source: string;
  source_item_key: string | null;
  forgotten: number;
  updated_at: string;
}

interface RawTasteContributionRow {
  id: string;
  workspace_id: string;
  source_item_key: string;
  dimension: string;
  value: string;
  normalized_value: string;
  contribution_weight: number;
  forgotten: number;
  updated_at: string;
}

function clampWeight(weight: number): number {
  return Math.max(-5.0, Math.min(5.0, Math.round(weight * 100) / 100));
}

function preferCanonicalContribution(
  existing: RawTasteContributionRow | undefined,
  candidate: RawTasteContributionRow,
): RawTasteContributionRow {
  if (!existing) return candidate;
  if (existing.forgotten !== candidate.forgotten) {
    return candidate.forgotten === 0 ? candidate : existing;
  }
  return candidate.updated_at >= existing.updated_at ? candidate : existing;
}

function preferCanonicalSignal(
  existing: RawTasteSignalRow | undefined,
  candidate: RawTasteSignalRow,
): RawTasteSignalRow {
  if (!existing) return candidate;
  if (existing.forgotten !== candidate.forgotten) {
    return candidate.forgotten === 0 ? candidate : existing;
  }
  return candidate.updated_at >= existing.updated_at ? candidate : existing;
}

async function rebuildCanonicalTasteLedger(
  db: D1Database,
  signalRows: RawTasteSignalRow[],
  existingContributions: RawTasteContributionRow[],
): Promise<void> {
  const contribMap = new Map<string, RawTasteContributionRow>();
  for (const row of existingContributions) {
    const norm = normalizeSignalValue(row.normalized_value || row.value);
    if (!norm) continue;
    const itemKey = `${row.workspace_id}::${row.source_item_key}::${row.dimension}::${norm}`;
    contribMap.set(
      itemKey,
      preferCanonicalContribution(contribMap.get(itemKey), {
        ...row,
        value: row.value.trim().slice(0, 80) || norm,
        normalized_value: norm.slice(0, 80),
      }),
    );
  }

  const manualMap = new Map<string, RawTasteSignalRow>();
  const unattributedLearnedBuckets = new Map<string, RawTasteSignalRow[]>();

  for (const row of signalRows) {
    const norm = normalizeSignalValue(row.value);
    if (!norm) continue;
    const trimmedValue = row.value.trim().slice(0, 80) || norm;
    const source = row.source === 'manual' ? 'manual' : 'learned';
    if (source === 'manual') {
      const mKey = `${row.workspace_id}::${row.dimension}::${norm}`;
      manualMap.set(
        mKey,
        preferCanonicalSignal(manualMap.get(mKey), {
          ...row,
          value: trimmedValue,
          normalized_value: norm.slice(0, 80),
          weight: clampWeight(Number(row.weight || 0)),
          source: 'manual',
          source_item_key: null,
        }),
      );
      continue;
    }

    if (row.source_item_key) {
      const cKey = `${row.workspace_id}::${row.source_item_key}::${row.dimension}::${norm}`;
      if (!contribMap.has(cKey)) {
        contribMap.set(cKey, {
          id: `legacy:${row.id}`,
          workspace_id: row.workspace_id,
          source_item_key: row.source_item_key,
          dimension: row.dimension,
          value: trimmedValue,
          normalized_value: norm.slice(0, 80),
          contribution_weight: Number(row.weight || 0),
          forgotten: Number(row.forgotten || 0),
          updated_at: row.updated_at,
        });
      }
    } else {
      const uKey = `${row.workspace_id}::${row.dimension}::${norm}`;
      const bucket = unattributedLearnedBuckets.get(uKey) || [];
      bucket.push({
        ...row,
        value: trimmedValue,
        normalized_value: norm.slice(0, 80),
      });
      unattributedLearnedBuckets.set(uKey, bucket);
    }
  }

  const learnedSignalMap = new Map<string, RawTasteSignalRow>();

  for (const [key, rows] of unattributedLearnedBuckets.entries()) {
    const activeRows = rows.filter((r) => Number(r.forgotten) === 0);
    const ordered = [...(activeRows.length > 0 ? activeRows : rows)].sort((a, b) =>
      b.updated_at.localeCompare(a.updated_at),
    );
    const latest = ordered[0];
    if (!latest) continue;
    const weight =
      activeRows.length > 0
        ? clampWeight(activeRows.reduce((sum, r) => sum + Number(r.weight || 0), 0))
        : clampWeight(Number(latest.weight || 0));
    learnedSignalMap.set(key, {
      id: latest.id,
      workspace_id: latest.workspace_id,
      dimension: latest.dimension,
      value: latest.value,
      normalized_value: latest.normalized_value!,
      weight,
      source: 'learned',
      source_item_key: null,
      forgotten: activeRows.length > 0 ? 0 : 1,
      updated_at: latest.updated_at,
    });
  }

  const contribBuckets = new Map<string, RawTasteContributionRow[]>();
  for (const contrib of contribMap.values()) {
    const key = `${contrib.workspace_id}::${contrib.dimension}::${contrib.normalized_value}`;
    const bucket = contribBuckets.get(key) || [];
    bucket.push(contrib);
    contribBuckets.set(key, bucket);
  }

  for (const [key, contribs] of contribBuckets.entries()) {
    const activeContribs = contribs.filter((c) => Number(c.forgotten) === 0);
    const ordered = [...(activeContribs.length > 0 ? activeContribs : contribs)].sort((a, b) =>
      b.updated_at.localeCompare(a.updated_at),
    );
    const latest = ordered[0];
    if (!latest) continue;

    const existingAgg = signalRows.find(
      (r) =>
        r.source !== 'manual' &&
        r.workspace_id === latest.workspace_id &&
        r.dimension === latest.dimension &&
        normalizeSignalValue(r.value) === latest.normalized_value,
    );

    const activeSum = activeContribs.reduce((sum, c) => sum + Number(c.contribution_weight || 0), 0);
    const forgottenAvg =
      contribs.reduce((sum, c) => sum + Number(c.contribution_weight || 0), 0) / Math.max(1, contribs.length);

    learnedSignalMap.set(key, {
      id: existingAgg?.id || `agg:${latest.id}`,
      workspace_id: latest.workspace_id,
      dimension: latest.dimension,
      value: latest.value,
      normalized_value: latest.normalized_value,
      weight: activeContribs.length > 0 ? clampWeight(activeSum) : clampWeight(forgottenAvg),
      source: 'learned',
      source_item_key: latest.source_item_key,
      forgotten: activeContribs.length > 0 ? 0 : 1,
      updated_at: latest.updated_at,
    });
  }

  const canonicalContribs = Array.from(contribMap.values());
  const canonicalSignals = [...manualMap.values(), ...learnedSignalMap.values()];

  await db.batch([
    db.prepare(`DROP TABLE IF EXISTS taste_signal_contributions_repaired`),
    db.prepare(`CREATE TABLE taste_signal_contributions_repaired (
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
    )`),
    db.prepare(`DROP TABLE IF EXISTS taste_signals_v2`),
    db.prepare(`CREATE TABLE taste_signals_v2 (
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
    )`),
  ]);

  const insertStmts = [
    ...canonicalContribs.map((c) =>
      db
        .prepare(
          `INSERT INTO taste_signal_contributions_repaired (
             id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          c.id,
          c.workspace_id,
          c.source_item_key,
          c.dimension,
          c.value,
          c.normalized_value,
          c.contribution_weight,
          c.forgotten,
          c.updated_at,
        ),
    ),
    ...canonicalSignals.map((s) =>
      db
        .prepare(
          `INSERT INTO taste_signals_v2 (
             id, workspace_id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          s.id,
          s.workspace_id,
          s.dimension,
          s.value,
          s.normalized_value!,
          s.weight,
          s.source,
          s.source_item_key,
          s.forgotten,
          s.updated_at,
        ),
    ),
  ];

  for (let i = 0; i < insertStmts.length; i += 50) {
    await db.batch(insertStmts.slice(i, i + 50));
  }

  await db.batch([
    db.prepare(`DROP TABLE IF EXISTS taste_signal_contributions`),
    db.prepare(`ALTER TABLE taste_signal_contributions_repaired RENAME TO taste_signal_contributions`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_taste_contrib_lookup ON taste_signal_contributions(workspace_id, dimension, normalized_value, forgotten)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_taste_contrib_item ON taste_signal_contributions(workspace_id, source_item_key)`),
    db.prepare(`DROP TABLE taste_signals`),
    db.prepare(`ALTER TABLE taste_signals_v2 RENAME TO taste_signals`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_taste_workspace ON taste_signals(workspace_id, forgotten, weight DESC)`),
  ]);
}

async function ensureTasteFeedbackSchema(db: D1Database): Promise<void> {
  if (tasteFeedbackSchemaReadyDbs.has(db)) {
    return;
  }
  const tasteTable = await db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'taste_signals'`)
    .first<{sql?: string}>();
  if (!tasteTable?.sql) {
    tasteFeedbackSchemaReadyDbs.add(db);
    return;
  }

  const ddl = tasteTable.sql.toLowerCase();
  const hasV2Columns = ddl.includes('normalized_value') && ddl.includes('normalized_value, source');

  const contribTable = await db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'taste_signal_contributions'`)
    .first<{sql?: string}>();

  if (!hasV2Columns) {
    const legacyRowsRes = await db
      .prepare(
        `SELECT id, workspace_id, dimension, value, weight, source, source_item_key, forgotten, updated_at
         FROM taste_signals`,
      )
      .all<RawTasteSignalRow>();
    let existingContribs: RawTasteContributionRow[] = [];
    if (contribTable?.sql) {
      const cRes = await db
        .prepare(
          `SELECT id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at
           FROM taste_signal_contributions`,
        )
        .all<RawTasteContributionRow>();
      existingContribs = cRes.results || [];
    }
    await rebuildCanonicalTasteLedger(db, legacyRowsRes.results || [], existingContribs);
    tasteFeedbackSchemaReadyDbs.add(db);
    return;
  }

  if (!contribTable?.sql) {
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS taste_signal_contributions (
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
      )`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_taste_contrib_lookup ON taste_signal_contributions(workspace_id, dimension, normalized_value, forgotten)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_taste_contrib_item ON taste_signal_contributions(workspace_id, source_item_key)`),
    ]);
  }

  const [signalRowsRes, contribRowsRes] = await Promise.all([
    db
      .prepare(
        `SELECT id, workspace_id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at
         FROM taste_signals`,
      )
      .all<RawTasteSignalRow>(),
    db
      .prepare(
        `SELECT id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at
         FROM taste_signal_contributions`,
      )
      .all<RawTasteContributionRow>(),
  ]);

  const signalRows = signalRowsRes.results || [];
  const contribRows = contribRowsRes.results || [];
  const contribSet = new Set(
    contribRows.map((c) => `${c.workspace_id}::${c.source_item_key}::${c.dimension}::${normalizeSignalValue(c.normalized_value || c.value)}`),
  );

  const needsCanonicalRepair =
    contribRows.some((c) => c.normalized_value !== normalizeSignalValue(c.value) || c.value !== c.value.trim()) ||
    signalRows.some(
      (s) =>
        s.normalized_value !== normalizeSignalValue(s.value) ||
        s.value !== s.value.trim() ||
        (s.source === 'learned' &&
          s.source_item_key !== null &&
          !contribSet.has(`${s.workspace_id}::${s.source_item_key}::${s.dimension}::${normalizeSignalValue(s.value)}`)),
    );

  if (needsCanonicalRepair) {
    await rebuildCanonicalTasteLedger(db, signalRows, contribRows);
  }

  tasteFeedbackSchemaReadyDbs.add(db);
}

export async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaReadyDbs.has(db)) {
    await ensureResearchMetadataColumns(db);
    await ensureWorkspaceSecretsTable(db);
    await ensureTasteFeedbackSchema(db);
    return;
  }
  let hasWorkspaces = false;
  try {
    await db.prepare('SELECT 1 FROM workspaces LIMIT 1').first();
    hasWorkspaces = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such table/i.test(msg)) {
      throw err;
    }
  }

  if (hasWorkspaces) {
    schemaReadyDbs.add(db);
    await ensureResearchMetadataColumns(db);
    await ensureWorkspaceSecretsTable(db);
    await ensureTasteFeedbackSchema(db);
    return;
  }

  await db.batch(BOOTSTRAP_STATEMENTS.map((sql) => db.prepare(sql)));
  researchMetadataReadyDbs.add(db);
  workspaceSecretsTableReadyDbs.add(db);
  tasteFeedbackSchemaReadyDbs.add(db);

  const seedStmts = DEFAULT_CATEGORIES.map((cat) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO category_definitions (slug, label, description, media_family, is_custom, sort_order, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(cat.slug, cat.label, cat.description, cat.mediaFamily, cat.isCustom ? 1 : 0, cat.sortOrder, cat.enabled ? 1 : 0),
  );
  await db.batch(seedStmts);
  schemaReadyDbs.add(db);
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function generateOpaqueToken(byteLength = 32): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  let binary = '';
  for (let i = 0; i < buf.length; i += 1) {
    binary += String.fromCharCode(buf[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) {
    return out;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export const WORKSPACE_COOKIE_NAME = 'reelmark_ws';

export function buildWorkspaceCookie(requestUrl: string, compositeCredential: string): string {
  const isHttps = requestUrl.startsWith('https://');
  const encoded = encodeURIComponent(compositeCredential);
  const base = `${WORKSPACE_COOKIE_NAME}=${encoded}; Path=/; HttpOnly; Max-Age=31536000`;
  if (isHttps) {
    return `${base}; Secure; SameSite=None; Partitioned`;
  }
  return `${base}; SameSite=Lax`;
}

export interface VerifiedWorkspace {
  workspaceId: string;
  label: string;
  userId: string | null;
}

export async function createGuestWorkspace(
  db: D1Database,
  label = 'Screening Room',
): Promise<{workspace: VerifiedWorkspace; credential: string}> {
  const workspaceId = crypto.randomUUID();
  const secret = generateOpaqueToken(32);
  const tokenHash = await sha256Hex(secret);
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO workspaces (id, token_hash, user_id, label, created_at, last_seen_at)
       VALUES (?, ?, NULL, ?, ?, ?)`,
    )
    .bind(workspaceId, tokenHash, label, now, now)
    .run();

  return {
    workspace: {workspaceId, label, userId: null},
    credential: `${workspaceId}.${secret}`,
  };
}

export function extractCredentialFromRequest(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (auth && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token.includes('.')) {
      return token;
    }
  }
  const headerCred = request.headers.get('X-Reelmark-Credential');
  if (headerCred && headerCred.includes('.')) {
    return headerCred.trim();
  }
  const cookies = parseCookies(request.headers.get('Cookie'));
  if (cookies[WORKSPACE_COOKIE_NAME] && cookies[WORKSPACE_COOKIE_NAME].includes('.')) {
    return cookies[WORKSPACE_COOKIE_NAME];
  }
  return null;
}

/**
 * Cryptographically verifies guest workspace ownership against D1 token_hash.
 * Arbitrary workspace IDs without matching secret tokens are always rejected.
 */
export async function verifyWorkspaceCredential(
  db: D1Database,
  credential: string | null,
): Promise<VerifiedWorkspace | null> {
  if (!credential) {
    return null;
  }
  const dotIdx = credential.indexOf('.');
  if (dotIdx <= 0) {
    return null;
  }
  const workspaceId = credential.slice(0, dotIdx).trim();
  const secret = credential.slice(dotIdx + 1).trim();
  if (!workspaceId || secret.length < 24) {
    return null;
  }

  const row = await db
    .prepare(`SELECT id, token_hash, user_id, label FROM workspaces WHERE id = ?`)
    .bind(workspaceId)
    .first<{id: string; token_hash: string; user_id: string | null; label: string}>();

  if (!row) {
    return null;
  }

  const presentedHash = await sha256Hex(secret);
  if (!constantTimeEqual(presentedHash, row.token_hash)) {
    return null;
  }

  // Touch last_seen_at opportunistically
  await db
    .prepare(`UPDATE workspaces SET last_seen_at = ? WHERE id = ?`)
    .bind(new Date().toISOString(), workspaceId)
    .run();

  return {
    workspaceId: row.id,
    label: row.label,
    userId: row.user_id,
  };
}

export async function kvGetJson<T>(kv: KVNamespace | undefined, key: string): Promise<T | null> {
  if (!kv) {
    return null;
  }
  try {
    const raw = await kv.get(key, 'text');
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function kvPutJson(
  kv: KVNamespace | undefined,
  key: string,
  value: unknown,
  expirationTtlSeconds = 1800,
): Promise<void> {
  if (!kv) {
    return;
  }
  try {
    await kv.put(key, JSON.stringify(value), {expirationTtl: Math.max(60, expirationTtlSeconds)});
  } catch {
    // Cache writes are strictly non-fatal
  }
}

export async function checkRateLimit(
  env: WorkerEnv,
  scopeKey: string,
  maxRequests = 30,
  windowSeconds = 60,
): Promise<{allowed: boolean; remaining: number}> {
  if (!env.CACHE_KV) {
    return {allowed: true, remaining: maxRequests};
  }
  const bucket = Math.floor(Date.now() / (windowSeconds * 1000));
  const key = `rl:${scopeKey}:${bucket}`;
  try {
    const currentRaw = await env.CACHE_KV.get(key, 'text');
    const current = currentRaw ? parseInt(currentRaw, 10) || 0 : 0;
    if (current >= maxRequests) {
      return {allowed: false, remaining: 0};
    }
    await env.CACHE_KV.put(key, String(current + 1), {expirationTtl: Math.max(60, windowSeconds * 2)});
    return {allowed: true, remaining: Math.max(0, maxRequests - current - 1)};
  } catch {
    return {allowed: true, remaining: maxRequests};
  }
}
