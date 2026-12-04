-- Reelmark Cloudflare D1 Authoritative Schema
-- Covers guest workspaces, Better Auth Stage 2 tables, personal library,
-- taste profile + exclusions, discovery history, and resumable Deep Research state.

CREATE TABLE IF NOT EXISTS user (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  emailVerified INTEGER NOT NULL DEFAULT 0,
  image TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  expiresAt TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  ipAddress TEXT,
  userAgent TEXT,
  userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS account (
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
);

CREATE TABLE IF NOT EXISTS verification (
  id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  expiresAt TEXT NOT NULL,
  createdAt TEXT,
  updatedAt TEXT
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  user_id TEXT REFERENCES user(id) ON DELETE SET NULL,
  label TEXT NOT NULL DEFAULT 'Screening Room',
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS category_definitions (
  slug TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  description TEXT NOT NULL,
  media_family TEXT NOT NULL DEFAULT 'watchable',
  is_custom INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS library_items (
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
);

CREATE INDEX IF NOT EXISTS idx_library_workspace ON library_items(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collection_items (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  library_item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL,
  PRIMARY KEY(collection_id, library_item_id)
);

CREATE TABLE IF NOT EXISTS taste_signals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  dimension TEXT NOT NULL,
  value TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  source TEXT NOT NULL DEFAULT 'learned',
  source_item_key TEXT,
  forgotten INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, dimension, value)
);

CREATE INDEX IF NOT EXISTS idx_taste_workspace ON taste_signals(workspace_id, forgotten, weight DESC);

CREATE TABLE IF NOT EXISTS exclusions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  normalized_value TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(workspace_id, kind, normalized_value)
);

CREATE TABLE IF NOT EXISTS discovery_runs (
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
);

CREATE INDEX IF NOT EXISTS idx_runs_workspace ON discovery_runs(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS research_sessions (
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
);

CREATE INDEX IF NOT EXISTS idx_research_workspace ON research_sessions(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS research_steps (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES research_sessions(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  stage_number INTEGER NOT NULL,
  stage_name TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL,
  metrics_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS research_candidates (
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
  sources_json TEXT NOT NULL,
  investigated INTEGER NOT NULL DEFAULT 0,
  verified INTEGER NOT NULL DEFAULT 0,
  excluded_reason TEXT,
  match_score REAL NOT NULL DEFAULT 0,
  match_rationale TEXT,
  fit_factors_json TEXT,
  rank_order INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(session_id, normalized_key)
);
