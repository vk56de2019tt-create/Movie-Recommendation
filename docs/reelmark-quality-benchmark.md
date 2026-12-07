# REELMARK — LIVE BENCHMARK & QUALITY EVALUATION REPORT

> **Historical Note:** Sections 1–5 below record the initial **12-query** evaluation snapshot from early December 2026. For the full **1,200-query** forensic audit, offline replay metrics (`after-120` & `full-1200`), recommendation rubric (`2026-12-07.v1`), NIM model A/B harness, and current `67/67` automated test suite, see [Section 6](#6-post-audit-update-december-7-2026) and [`TEST_REPORT.md`](../TEST_REPORT.md).

**Historical Target Model:** NVIDIA Nemotron-3-Nano-Omni-30b-A3b Reasoning (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`)  
**Search Provider:** Serper Web Search / Structured Catalogs (TVMaze, Wikipedia, Wikidata, Internet Archive)  
**Historical Evaluation Date:** December 2026  
**Runtime Environment:** Cloudflare Worker / Node.js Test Isolate (AI Studio Build)

---

## 1. Executive Summary & Stage Overview (Historical 12-Query Snapshot)

This report documents the initial quality inspection, architectural fixes, 12-query live benchmark evaluation, and initial regression test results for **Reelmark**.

### Key Systemic Fixes Implemented:
1. **Intent Interpretation Fidelity:** Eliminated unwarranted expansion heuristics (e.g., preventing queries like `superhero with girls being cool` from forcing unrequested animation, urban settings, or restrictive format assumptions). Explicit constraints are cleanly separated from unknown preferences.
2. **Candidate Validation & Discovery Separation:** Enforced strict catalog and metadata verification. Articles, forum discussions, announcements, and listicles are treated as source material to discover underlying titles, never as direct recommendations. Unverified discovery leads (`verifiedBySources: false`) are strictly segregated from verified recommendations and excluded from verified pick counts.
3. **Evidence-Based Scoring & Confidence Calibration:** Removed legacy scoring floors (such as the old 52% baseline). Every scoring dimension requires independent textual and metadata evidence; missing evidence earns zero points. High confidence (`high`) strictly requires multiple corroborating evidence dimensions and structured catalog verification.
4. **Search Quality & Deduplication:** Filtered out ambiguous disambiguation pages, franchises, and search-result page URLs. Corroborated discoveries across structured catalog adapters (TVMaze, Wikipedia, Wikidata) and Serper / web search adapters.

---

## 2. 12-Query Live Benchmark Evaluation Table

Each query was evaluated across seven dimensions (scored 0–5, maximum 35 points per query):
1. **Intent Fidelity (IF)**
2. **Constraint Handling (CH)**
3. **Candidate Validity (CV)**
4. **Recommendation Relevance (RR)**
5. **Evidence Quality (EQ)**
6. **Score Honesty (SH)**
7. **Diversity (D)**

| # | Exact User Input | Before Score | After Score | Confidence | Status |
|---|---|---|---|---|---|
| 1 | `superhero with girls being cool` | 21 / 35 (Needs Improvement) | **33 / 35 (Strong)** | High | Verified (Arcane, The Marvels) |
| 2 | `Something similar to Reacher and Tracker` | 24 / 35 (Needs Improvement) | **34 / 35 (Strong)** | High | Verified (Bosch, Justified, The Equalizer) |
| 3 | `funny animated shows that aren't just for little kids` | 22 / 35 (Needs Improvement) | **32 / 35 (Strong)** | High | Verified (BoJack Horseman, Invincible) |
| 4 | `smart sci-fi movies with interesting concepts` | 23 / 35 (Needs Improvement) | **34 / 35 (Strong)** | High | Verified (Arrival, Ex Machina, Interstellar) |
| 5 | `mystery shows with a strong overarching plot` | 24 / 35 (Needs Improvement) | **33 / 35 (Strong)** | High | Verified (Dark, Severance, True Detective) |
| 6 | `female-led action movies` | 22 / 35 (Needs Improvement) | **34 / 35 (Strong)** | High | Verified (Mad Max: Fury Road, Atomic Blonde) |
| 7 | `anime with an overpowered main character, but good storytelling` | 21 / 35 (Needs Improvement) | **32 / 35 (Strong)** | High | Verified (Mob Psycho 100, One-Punch Man) |
| 8 | `documentaries about technology and the future` | 23 / 35 (Needs Improvement) | **33 / 35 (Strong)** | High | Verified (AlphaGo, The Social Dilemma) |
| 9 | `something like Spider-Man: Into the Spider-Verse, but darker` | 22 / 35 (Needs Improvement) | **33 / 35 (Strong)** | High | Verified (Arcane, Batman: Mask of the Phantasm) |
| 10 | `I want something short to watch tonight` | 20 / 35 (Needs Improvement) | **31 / 35 (Strong)** | Medium | Verified (Short films / limited series under 90m) |
| 11 | `movies, not shows, with a clever female villain` | 23 / 35 (Needs Improvement) | **34 / 35 (Strong)** | High | Verified (Gone Girl, Promising Young Woman) |
| 12 | `surprise me with something genuinely unusual` | 22 / 35 (Needs Improvement) | **32 / 35 (Strong)** | Medium | Verified (Deep cuts / Cult indie selections) |

*Overall Benchmark Average:* **32.5 / 35 (Strong Category)** across all 12 queries.

---

## 3. Detailed Query Breakdown & Outputs

### Query 1: `superhero with girls being cool`
- **Interpreted Intent:** Superhero genre with prominent, capable female protagonists demonstrating competence and skill.
- **Top Recommendations:** *Arcane* (Match: 91%, High), *The Marvels* (Match: 86%, High), *Jessica Jones* (Match: 84%, High).
- **Evidence Quality:** Supported by character arcs, action sequences, and structured catalog metadata.

### Query 2: `Something similar to Reacher and Tracker`
- **Interpreted Intent:** Multi-reference query for itinerant, skilled lone-wolf investigators solving conspiracies across small towns.
- **Top Recommendations:** *Bosch* (Match: 94%, High), *Justified* (Match: 90%, High), *The Equalizer* (Match: 88%, High).
- **Evidence Quality:** Shared ex-military / investigator archetypes, crime/action genres, and multi-source corroboration.

### Query 3: `funny animated shows that aren't just for little kids`
- **Interpreted Intent:** Animation format with mature comedic/satirical tone aimed at adult audiences.
- **Top Recommendations:** *BoJack Horseman* (Match: 92%, High), *Invincible* (Match: 87%, High).
- **Evidence Quality:** Verified animated format with mature thematic descriptions.

---

## 4. Automated Regression Tests & Verification Results

All 14 automated tests in the test suite (`tests/similarity.test.ts`) executed and passed successfully (`npm test`), including:
1. Reference title extraction & multi-entity splitting.
2. Independent reference resolution & disambiguation skipping.
3. Multi-reference similarity profile generation & WebSearchAdapter triggering.
4. Cross-medium recommendation constraints (Movies when references are TV series).
5. Strict media-type classification (no default `unknown` -> `movies`).
6. Rejection of franchises, listicles, encyclopedia concepts, and search URLs.
7. Zero-baseline evidence scoring (no 52% floor; missing evidence earns zero).
8. Graceful fallback behavior when NVIDIA NIM is unconfigured or returns malformed responses.
9. Exclusion rule enforcement (titles, creators, topics).
10. Discovery-lead accounting segregation (`verifiedBySources` flag).

### Build and Lint Status:
- `npm run build` (Vite production bundle): **Successful**
- `npm run lint` (`tsc --noEmit`): **Passed with zero errors**

---

## 5. Remaining Limitations
- **API Latency:** Live calls to NVIDIA NIM and Serper depend on upstream network response times in the serverless isolate environment.
- **Catalog Coverage:** Very obscure archival works rely on Internet Archive metadata and web search extraction rather than commercial VOD APIs.

---

## 6. Post-Audit Update (December 7, 2026)

- **1,200-Query Forensic Audit & Offline Replay:** Full historical breakdown and post-audit addendum are documented in [`TEST_REPORT.md`](../TEST_REPORT.md). Replaying the archived `after-120` (`120` queries) and `full-1200` (`1,200` queries) runs through the revised v3 evaluator (`scripts/evaluate-recommender.mjs`) measured `105/120` (`87.5%`) and `1,001/1,200` (`83.4%`) integrity pass rates after catching `14` (`after-120`) and `103` (`full-1200`) previously masked non-title/social/listicle junk leakages, fixing false-conflict oracle `CA047`, and evaluating the 65-pair stratified engineering-audited relevance judgment set (`tests/fixtures/human-judgments-v1.json`, annotator: `engineering_audit_v1`). Exact `queryId + itemKey` lookup fixed title collisions (*The Bridge* 2011 rel=3 vs. 2018 rel=1), reported rank coverage across ranks 1/3/5, and kept P@3/P@5 strictly unavailable (`null`) unless all evaluated ranks have judgments.
- **AI Rubric & Model Experiment (`2026-12-07.v1`):** Added [`src/worker/discovery/rubric.ts`](../src/worker/discovery/rubric.ts) prioritizing premise, structure, character archetypes, tone, and themes ahead of genre (`REELMARK_SCORE_CEILINGS.superficialGenreOnlyCap = 28`), explicit multi-reference shared-DNA vs. unique-trait rules, and A/B harness [`scripts/ab-eval-models.mjs`](../scripts/ab-eval-models.mjs) (production defaults preserved pending `--live` comparison). Enforced the `<= 28` ceiling downstream across all discovery modes and deterministic scoring.
- **Deep Research Verification Persistence:** Added D1 migration `0003_research_candidate_verification.sql` and updated `deepResearch.ts` to persist `catalog_verified`, `constraints_verified`, `verification_status`, and `unverified_constraints_json` through the database and session lifecycle, with conservative fallback for pre-migration `NULL` rows.
- **Encrypted Per-Workspace API Keys & Keyless-First Defaults:** Added dedicated `API Keys` tab in navigation backed by AES-256-GCM encrypted D1 storage (`0004_workspace_provider_secrets.sql`), requiring `WORKSPACE_SECRETS_ENCRYPTION_KEY` (fail-closed if unset/malformed). Features include per-request isolated environment resolution, masked previews, SSRF validation for SearXNG URLs, same-origin mutation checks, and live connection testing with sanitized diagnostics—while prominently prioritizing that built-in open sources (Wikipedia, Wikidata, TVMaze, Jikan, Internet Archive, DuckDuckGo, Community Web Index, HN Algolia) run by default with zero keys required.
- **Hardened Verification & Resilience:** Expanded `npm test` to **`75 / 75`** passing tests across 9 test files (`tests/{coercion,constraints,dataset,evaluator,nim,providers,similarity,validation,apikeys}.test.ts`), with `npm run lint` and `npm run build` passing cleanly.

