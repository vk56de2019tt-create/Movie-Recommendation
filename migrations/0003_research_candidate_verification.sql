-- Persist structured catalog and hard-constraint verification state for Deep Research candidates.
ALTER TABLE research_candidates ADD COLUMN catalog_verified INTEGER;
ALTER TABLE research_candidates ADD COLUMN constraints_verified INTEGER;
ALTER TABLE research_candidates ADD COLUMN verification_status TEXT;
ALTER TABLE research_candidates ADD COLUMN unverified_constraints_json TEXT;
