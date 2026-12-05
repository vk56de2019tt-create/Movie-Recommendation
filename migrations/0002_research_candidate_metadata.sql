-- Persist the inferred discovery metadata for Deep Research candidates.
-- Older databases created before this migration are upgraded in place by
-- ensureSchema(), which adds any missing column before the table is read.
ALTER TABLE research_candidates ADD COLUMN genres_json TEXT;
ALTER TABLE research_candidates ADD COLUMN moods_json TEXT;
ALTER TABLE research_candidates ADD COLUMN themes_json TEXT;
ALTER TABLE research_candidates ADD COLUMN format TEXT;
