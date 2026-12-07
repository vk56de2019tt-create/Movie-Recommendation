# Reelmark — Deep Engineering Test & Benchmark Forensic Report

- **Generated from on-disk artifacts (no tests rerun):**
  - `npm test` (`51 / 51` passed across 5 test files)
  - `/app/applet/evaluation-runs/after-120/` (`120` baseline live queries)
  - `/app/applet/evaluation-runs/full-1200/` (`1,200` full live benchmark queries)
  - `/app/applet/tests/fixtures/benchmark-dataset-v2.json` (`1,200`-query schema v2 dataset)
  - Packaged review archive: [`hydrogen-review.zip`](./hydrogen-review.zip) (2.07 MB, contains all 120 baseline records, all 1,200 full benchmark records, provider/NIM telemetry, runner logs, test suites, and implementation source files)
- **Workspace Root Note:** `/workspaces` does **not** exist in this container environment. All project, test, and benchmark files reside directly under `/app/applet/`.

---

## Executive Summary & Candid Engineering Verdict

| Suite | Scope | Executed | Strict v2 Pass | Pass + Empty OK | Failed | HTTP Reliability | Avg Latency |
|---|---|---:|---:|---:|---:|---:|---:|
| Unit & Integration (`npm test`) | 5 test files (mocked/in-process) | 51 | 51 (100.0%) | — | 0 | — | ~2.5s total |
| Live Baseline (`after-120`) | Baseline subset (`concurrency=3`) | 120 | 113 (94.2%) | 118 (98.3%) | 2 | 120/120 (100.0%) | 7,690ms (p50 6,178ms) |
| Live Full Benchmark (`full-1200`) | Full v2 dataset (`concurrency=4`) | 1,200 | 1,069 (89.1%) | 1,091 (90.9%) | 109 | 1,199/1,200 (99.9%) | 9,095ms (p50 7,563ms) |

### What Genuinely Works Well
1. **Zero Anti-Fabrication / Truthfulness Leakage Across 1,320 Live Requests:** `unverifiedAsVerifiedLeakageQueries = 0`, `duplicateTitleQueries = 0`, `confidenceMiscalibratedQueries = 0` in both `after-120` and `full-1200`. When an item comes from Tavily or Serper without structured catalog corroboration (`Wikipedia`, `TVMaze`, `Internet Archive`), it stays `verifiedBySources: false` (`Wikipedia: 1,091`, `TVMaze: 538`, `Internet Archive: 104` verified vs `Tavily: 492`, `Serper: 17` unverified in `full-1200`).
2. **Serper Last-Resort Conservation Works Exactly as Designed:** `SERPER_API_KEY` stayed dormant (`not_run`) on `114/120` baseline queries and `1,092/1,200` full-benchmark queries (`69` conflict pre-checks did not run search). Serper activated **strictly as last resort** on `39/1,200` (`3.25%`) queries (`EMH062`–`EMH100`) right when Tavily became unreachable, returning `335` hits (`17` surfaced in final picks).
3. **NIM Technical Reliability Is High (98.4%):** Contrary to the summary dashboard metric `nimStageFailure = 192 (16%)`, raw `nimRoleAttempts` telemetry proves NIM (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`) only suffered **18** actual technical failures across `1,131` queries (`15` JSON parse errors + `3` timeouts). The other `174` logged fallback events occurred because deterministic evidence gating legitimately rejected low-evidence candidates (`modes.ts:557` mislabels this as `invalid_response`).
4. **Hard Constraint Pre-Checks & Contradiction Guardrails:** Deterministic pre-checks intercepted obvious conflicts (`CA003`–`CA008` in ~46–64ms with 0 provider calls) and kept hard-constraint violations at `0` in `after-120` and `4` in `full-1200` (all 4 caused by one missing lead-in regex phrase in `similarityEngine.ts:182`).

### Honest Engineering Caveats (Where Headline Pass Rates Overstate Quality)
1. **Low Catalog Verification Rate (21.6% – 24.3%):**
   - `after-120`: `61 / 282` surfaced picks (`21.6%`) are `verifiedBySources: true`, across only `16 / 120` queries (`13.3%`).
   - `full-1200`: `530 / 2,185` surfaced picks (`24.3%`) are `verifiedBySources: true`, across `209 / 1,200` queries (`17.4%`).
   - **Why:** `TMDB_API_KEY`, `YOUTUBE_API_KEY`, `BRAVE_SEARCH_API_KEY`, and `SEARXNG_BASE_URL` are all unconfigured, and `Jikan (MAL)` timed out/returned zero hits (`0` results across 1,200 queries). Thus nearly **zero** feature films have TMDB/MAL runtime/country metadata, forcing movies onto Wikipedia + Tavily.
2. **Web-Search Noise Leakage (`~99+` Listicle, Social, Headline, & Piracy Picks in `full-1200`; `~27` in `after-120`):**
   - Because `evaluation.v2` passes any unverified pick whose title/snippet contains query keywords, dozens of listicles (`"Top 10 ..."`, `"20 Rare 1980s..."`), entertainment news headlines (`"BBC America Orders..."`, `"Why investigative journalism is a goldmine | CBC News"`), social posts (`"TV Moments on Facebook/Instagram"`), piracy uploads (`"1080p"`, `"576p"`, `"Fan-subbed"`), books (`"Amazon.com: Books"`), and non-film items (`"OBSCURE PS2 Hidden Gems!"`, `"Fred de Cordova"`) slipped past `candidateValidator.ts` and scored a `"pass"`.
3. **The Score/Confidence Paradox (Every Single `medium` Pick in `full-1200` Was Noise):**
   - Out of `2,185` surfaced picks in `full-1200`, `2,178` (`99.7%`) are `low` confidence (scores `7–35`, mean `13.01`), `0` are `high`, and only `7` (`0.3%`) reached `medium` (`38–41`). **All 7 `medium` items** were non-title noise (`PG015` Facebook/Instagram promo blurbs, `MCF014` fansub upload, `MCF075` `"20 Rare 1980s..."` listicle, `MCF076` Instagram post, `MCF077` Amazon book) because scraped web blurbs packed multiple query words verbatim and earned higher keyword/premise evidence scores than concise TVMaze/Wikipedia synopses.
4. **30 of 39 `multi_ref_complex_similar` Failures Are One Regex Bug:**
   - Prompts phrased `"TV shows in the spirit of <Movie A> meets <Movie B>"` failed because `extractReferenceTitles` (`src/worker/discovery/similarityEngine.ts:182`) omitted `in the spirit of` from its lead-in stripper. That left `"TV shows in the spirit of True Detective"` as the anchor string, failing `refResolved` (`30` times) and disabling anchor exclusion on 4 queries (`MRS013`, `MRS022`, `MRS064`, `MRS067` — the **only** 4 hard-constraint violations in all 1,200 queries), even when NIM and TVMaze actually returned strong TV shows (`Devs`, `Humans`, `Dark`, `The OA`, `The Bear`, `Billions`, `Narcos: Mexico`, `Happy Valley`).

---

## Architecture & Pipeline Forensics

### Candidate Funnel (`after-120` vs `full-1200`)
| Funnel Stage | `after-120` (120 queries) | `full-1200` (1,200 queries) | Conversion Rate (`full-1200`) |
|---|---:|---:|---:|
| Short-circuited via conflict pre-check | 6 | 69 | 5.8% of queries |
| Queries reaching external fetch | 114 | 1,131 | 94.3% of queries |
| Total raw candidates considered | 2,551 (22.4/query) | 25,251 (22.3/query) | 100% of candidate pool |
| Rejected by `validateWatchableCandidate` | 1,289 (50.5%) | 13,337 (52.8%) | -52.8% |
| Rejected by hard constraints (`assessHardConstraints`) | 243 (9.5%) | 2,645 (10.5%) | -10.5% |
| Rejected by exclusions/dedup/anchor/unknown (`otherExcluded`) | 31 (1.2%) | 217 (0.9%) | -0.9% |
| Passed candidate validation (`eligible`) | 988 (38.7%) | 9,052 (35.8%) | 35.8% |
| Surfaced after `< 7` evidence gate & NIM rank (`final picks`) | **282** (2.35/query) | **2,185** (1.82/query) | **8.7% overall survival** |

### Match Score & Verification Distributions
| Metric | `after-120` (282 picks) | `full-1200` (2,185 picks) |
|---|---:|---:|
| Average `matchScore` | `14.05` | `13.01` |
| Score `7 – 20` | `233` (82.6%) | `1,828` (83.7%) |
| Score `21 – 35` | `49` (17.4%) | `350` (16.0%) |
| Score `36+` | `0` (0.0%) | `7` (0.3% — **all 7 are non-title noise**) |
| Confidence: `low` / `medium` / `high` | `282 / 0 / 0` | `2,178 / 7 / 0` |
| Verified (`verifiedBySources=true`) | `61 / 282` (**21.6%**) | `530 / 2,185` (**24.3%**) |
| Queries returning >= 1 verified pick | `16 / 120` (**13.3%**) | `209 / 1,200` (**17.4%**) |
| Surfaced source counts (`verified` vs `unverified`) | Wiki `167` (v), TVMaze `61` (v), Archive `7` (v), Tavily `56` (u), HN `1` (u) | Wiki `1,091` (v), TVMaze `538` (v), Archive `104` (v), Tavily `492` (u), Serper `17` (u) |

> **Why can Wikipedia have 1,091 surfaced sources while only 530 picks are `verifiedBySources: true`?**
> `modes.ts:532` and `similarityEngine.ts:1693` require **both** `isCrediblyVerifiedBySources(title, cat, sources)` **and** `constraintVerified` (`unverified.length === 0`). When a query enforces runtime (`under 120m`), country (`French`), or release decade, and a Wikipedia/Archive hit lacks structured `runtimeMinutes`/`country` fields, `constraintVerified` becomes `false` — correctly holding `verifiedBySources: false` even though the source object itself is verified Wikipedia metadata (`Defect B`).

### Stage Latency Profile
Across `1,131` non-short-circuit queries in `full-1200` (`after-120` in parentheses):
- `contextLoad`: `3ms` (`3ms`)
- `intentInterpretation` / `nimAnalysis`: `3,755ms` / `3,698ms` (`3,096ms` / `3,081ms`) — max `31,504ms` (`12,989ms`)
- `providerFetch`: `4,215ms` (`3,111ms`) — bottlenecked by DuckDuckGo hanging until `AbortSignal` timeout (`1,130` timeouts) + Jikan (`167` timeouts)
- `candidateEnrichment`: `130ms` (`151ms`)
- `constraintFiltering` / `deterministicScoring`: `9ms` / `3ms` (`6ms` / `3ms`)
- `nimRanking`: `1,472ms` (`1,659ms`) — max `11,869ms` (`9,015ms`)
- `totalRequestMs` (excluding conflict pre-checks): `9,603ms` (`8,044ms`)

### NIM Fallback Misattribution (`fallbackUsed = 192` Forensic Breakdown)
Across `full-1200`'s `192` rows marked `fallbackUsed: true` (`nimStageFailure: 192`), exact `analysisStatusCategory | rankingStatusCategory | fallbackReason` breakdown proves only **18** were true NIM failures:
- **66 queries** (`ok | invalid_response`): `"NIM ranking returned no verified picks above minimum confidence threshold."` — **telemetry bug in `src/worker/discovery/modes.ts:550–564`**, which overwrites a healthy NIM response with `statusCategory: 'invalid_response'` whenever every scored pick is gated out (`total < 7` or lacks `evidenceDetails`).
- **48 queries** (`ok | ok`): `"NIM ranking returned no verifiable candidates above minimum evidence threshold."` — same gating in `src/worker/discovery/similarityEngine.ts:1710–1711`.
- **21 queries** (`ok | zero_results`): `"NVIDIA NIM returned a valid empty ranking: no candidate met its evidence bar."`
- **19 queries** (`ok | zero_results`): `"NVIDIA NIM ranking did not run because no candidates passed validation."`
- **15 queries** (`ok | ok`): `"NIM ranking was skipped because the request budget was exhausted."` (slow multi-reference `similar_to` runs consuming `RequestBudget(42, 4)`).
- **5 queries** (`ok | ok`): `"NIM ranking returned no usable picks; deterministic evidence scoring was used."`
- **15 queries** (`14` `invalid_response | ok` + `1` `invalid_response | zero_results`): **True NIM JSON parse errors** (`1.3%` of executed queries).
- **3 queries** (`2` `timeout | ok` + `1` `timeout | zero_results`, affecting `ST029`, `ST135`, `CA011`): **True NIM network timeouts** (`0.27%`), the only 3 times `nvidia/nemotron-3.5-lightning-30b-a3b` fallback model was exercised (`99.87%` ran on `nemotron-3-nano-omni-30b-a3b-reasoning`).

---

## Part 1 — Complete Rundown of All 51 Automated Tests (`npm test`)

All 51 tests run in-process via `node --experimental-strip-types --test` using deterministic mock adapters, D1/KV fakes, and stubbed `globalThis.fetch`. They verify application business logic cleanly, **not** live external network payloads.

### 1.1 `tests/coercion.test.ts` (3 / 3 Passed)
1. **`asStringArray keeps arrays clean` (line 5):** Asserts `['a', ' b ', '', 3, null, 'c']` trims strings, stringifies numbers, drops empties/nulls (`-> ['a', 'b', '3', 'c']`), and `[] -> []`.
2. **`asStringArray splits model-provided comma-separated strings` (line 10):** Asserts `'rainy, cozy, mystery'` and `'tense; atmospheric | gothic'` split cleanly on commas, semicolons, and pipes.
3. **`asStringArray returns [] for objects and undefined` (line 15):** Asserts `undefined`, `null`, and `{moods: ['x']}` safely coerce to `[]`.
- *Engineering thoughts:* Essential LLM schema defense against Nemotron formatting drift. Coverage is complete for string/array coercion.

### 1.2 `tests/dataset.test.ts` (1 / 1 Passed)
1. **`benchmark-dataset-v2.json contains 1,200 distinct cases with exact category counts and valid schema` (line 50):** Validates `schemaVersion === 'benchmark_dataset_v2'`, `totalCases === 1200`, `baselineSubsetCount === 120`, unique IDs, canonicalized unique `(mode, query, filters, explorePreset)` signatures, valid modes, `yearMin <= yearMax`, and exact category quotas (`200 / 150 / 150 / 150 / 125 / 125 / 100 / 100 / 100`).
- *Engineering thoughts:* Prevents benchmark dataset rot or silent duplicate queries. Note it checks schema validity, **not** whether `expect.expectConflict` matches actual domain semantics (e.g. `CA047` expects conflict for `"documentaries only about chess"` under `movies` filter, conflicting with `matchesRequestedCategory` treating documentaries as a subset of movies).

### 1.3 `tests/nim.test.ts` (3 / 3 Passed)
1. **`NimClient routes roles, tracks attemptCount, and sends enable_thinking=false only on reasoning models` (line 15):** Stubs HTTP `429` on primary `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` and `200` on fallback `nvidia/nemotron-3.5-lightning-30b-a3b`; verifies `activeRole === 'ranking'`, `fallbackModelUsed === true`, `attemptCount === 2`, and `chat_template_kwargs: {enable_thinking: false}` sent **only** to the reasoning model.
2. **`NimClient parses valid empty JSON cleanly and rejects malformed JSON as invalid_response` (line 61):** Verifies `{"picks":[]}` yields `{ok: true, data: {picks: []}}` while `'not json at all'` returns `{ok: false, errorType: 'invalid_response', statusCategory: 'invalid_response'}`.
3. **`NimClient handles 401 circuit breaker, 404 model fallback, 5xx retry, and timeouts cleanly` (line 88):** Verifies `401` trips the budget circuit breaker after 1 fetch (`authCalls === 1` across 2 calls -> `unauthorized`), `404` falls back to secondary model, `500` retries primary once then falls back (`attemptCount === 3`), and `AbortError` classifies cleanly as `timeout`.
- *Engineering thoughts:* Well-targeted client resilience tests. Gap: doesn't test upstream `modes.ts:557` misreporting `invalid_response` when `{"picks":[...]}` is valid JSON but all picks fail `< 7` evidence scoring.

### 1.4 `tests/constraints.test.ts` (12 / 12 Passed)
1. **`Similar-To separates reference titles from modifiers for every required example` (line 41):** Checks 8 canonical patterns (`movies like Inception but easier to follow`, `TV shows like The Office but British`, `Mad Max: Fury Road, but less violent`, `Reacher and Tracker, but with more humor`, `shows like Spider-Man: Into the Spider-Verse, but darker`, `atmosphere of Gravity Falls but protagonist style of Reacher`, `Knives Out with a fun ensemble`, `Bosch, The Equalizer, and Justified, but darker`).
2. **`extractSimilarityModifiers surfaces explicit user modifiers` (line 62):** Verifies extraction of `'British'`, `'easier to follow'`, `'less violent'`, `'more humor'`, and `[]` on plain titles.
3. **`resolveHardConstraints parses decades, scoped years, runtimes, and countries` (line 70):** Verifies `2010s` (`2010..2019`), `'only movies from 1994'` (`1994`), title numeral safety (`'the movie 1917 is intense'` leaves year unconstrained), `'under 100 minutes'` (`runtimeMaxExclusive: 100`), `runtime: 'under_90'`, `'cozy British mystery series'` (`United Kingdom`), and unconstrained `'a movie for tonight'`.
4. **`resolveHardConstraints detects contradictions before provider calls` (line 102):** Verifies pre-fetch refusal on `2020s` + `pre_1980` and `'over 3 hours but under 90 minutes'`.
5. **`assessHardConstraints rejects violations and flags missing metadata as unverified` (line 113):** Rejects `year: 1985` on `2010s`, rejects inference of `country: 'United Kingdom'` from `"set in Yorkshire"` when `country: null`, marks missing metadata as `unverified`.
6. **`checkCandidateExcluded and recheckDiscoveredTitles enforce hard constraints end to end` (line 143):** Filters out `1998` anime when `2020s` is requested while retaining `year: null` with unverified caveat.
7. **`validateModelEvidenceScores rejects invalid, out-of-range, and empty model scores` (line 218):** Rejects `premiseSimilarity: 26`, `genreAlignment: -1`, `NaN`, `{}`.
8. **`ensureSchema upgrades existing databases with research metadata columns once` (line 227):** Exercises D1 `PRAGMA table_info` migration to verify idempotent `ALTER TABLE` schema upgrade for `genres_json`, `moods_json`, `themes_json`, `format`.
9. **`Deep Research restores persisted genres, moods, themes, and format on load` (line 267):** Verifies `getResearchSessionView` rehydrates stored JSON metadata arrays from mock D1.
10. **`Defect C: exact runtime boundaries enforce strict inequality vs inclusive bounds` (line 335):** Verifies `90m` violates `'under 90 minutes'` (`< 90`) yet satisfies `'no more than 90 minutes'` (`<= 90`); `120m` violates `'over 120 minutes'` (`> 120`) yet satisfies `'at least 120 minutes'` (`>= 120`).
11. **`Defect A: structured country/language metadata takes precedence over contradicting descriptions and handles ISO codes` (line 357):** Verifies ISO codes `'US'`, `'GB'`, `'FR'` match and structured `country: 'US'` overrides `"shot in Tokyo"` when `'Japanese movie'` is requested.
12. **`Defect B: missing hard-constraint metadata cannot be marked verifiedBySources and verified-constraint picks sort first` (line 394):** Verifies unconfirmed hard-constraint items force `verifiedBySources: false` and sort strictly behind fully confirmed picks.
- *Engineering thoughts:* High-signal regression suite covering exact numerical boundaries and metadata integrity. Blind spot: `Similar-To` test #1 omitted `"in the spirit of X meets Y"` and curly apostrophes (`’`), which went undetected until `full-1200` (`33` `MRS` failures). Also note `contextBuilder.ts:226` maps `"english film"` -> `country: 'United Kingdom'` when `English` precedes `film/movie/series`, whereas `"in English"` maps to `language: 'English'`.

### 1.5 `tests/similarity.test.ts` (32 / 32 Passed)
1. **`1. Reference title extraction splits multiple entities from natural-language prompts` (line 454):** Splits `'Reacher and Tracker'` and `'Severance, Dark, and Mr. Robot'`.
2. **`2. Independent reference resolution resolves Reacher and Tracker while skipping disambiguation pages` (line 465):** Ensures `(disambiguation)` Wikipedia pages are skipped during `resolveReferenceWorks`.
3. **`3. Multi-reference similarity profile derives shared traits and triggers multi-angle WebSearchAdapter` (line 486):** Verifies shared genres/premise traits and multi-angle web query generation.
4. **`4. Similar television series returned for Reacher and Tracker without repeating reference titles` (line 537):** Returns *Bosch*, *Justified*; filters out *Reacher*, *Tracker*.
5. **`5. Cross-medium request returns Movies when references are TV series (both filter and natural language)` (line 558):** `'movies similar to Reacher and Tracker'` returns films (*Jack Reacher*, *No Country for Old Men*) and drops TV series.
6. **`6. Unknown media types remain unknown and never default to movies` (line 586):** Ensures `'Mystery Entity'` -> `'unknown'`, never `'movies'`.
7. **`7. Franchise, encyclopedia concept, disambiguation, listicle, and search URL candidates are rejected` (line 593):** Rejects `Jack Reacher (franchise)`, `Tracker (disambiguation)`, `Private investigator`, `10 Best Shows Like Reacher`, `/search?q=...`.
8. **`8. Unrelated Internet Archive records are rejected` (line 644):** Drops off-topic archive clips (`'Old Commercial Reel #412'`).
9. **`9. Zero-baseline scoring excludes zero-evidence candidates (no 52% floor) and computes transparent breakdown` (line 660):** Confirms 0-evidence items get `matchScore = 0` (`insufficient`) instead of legacy 52% baseline inflation.
10. **`10. NIM unavailable fallback sets fallbackUsed=true with explicit fallbackReason and still returns results` (line 711):** Verifies graceful deterministic fallback when `NVIDIA_NIM_API_KEY` is absent.
11. **`11. NIM invalid-response triggers clean fallback AND NIM tool-calling agent works when mock returns tool_calls + JSON` (line 729):** Covers both malformed NIM output fallback and multi-turn `tool_calls` execution.
12. **`12. Exclusion rules filter out excluded titles, creators, franchises, and topics` (line 852):** Respects hidden, disliked, and excluded workspace records.
13. **`13. Regression: original Reacher + Tracker failure mode ... is prevented` (line 876):** End-to-end mocked check blocking film series / franchise / disambiguation / archive clip / 52% score floor simultaneously.
14. **`14. Twelve-query application benchmark ranks relevant candidates through mocked discovery pipelines` (line 936):** Exercises 12 realistic user queries across `quick_picks` and `similar_to` with mocked catalogs.
15. **`Explicit media constraints narrow compatible filters and stop conflicting discovery modes` (line 1256):** Confirms `'movies, not shows'` narrows `'everything'` -> `'movies'` and blocks `'television_series'` pre-fetch.
16. **`Recommendation explanations quote candidate evidence for the scored dimension` (line 1317):** Ensures `evidenceDetails` quote actual description/metadata excerpts.
17. **`15. Ambiguous superhero query does not invent format, setting, or pacing` (line 1348):** Keeps `animationStyle`, `setting`, `pacing` unspecified when query omits them.
18. **`16. Forum discussions and unproduced project rumors are rejected` (line 1354):** Rejects Reddit threads (`discussion thread`) and `Untitled ... in development` rumors.
19. **`17. Missing character and mood evidence earns zero score` (line 1365):** Prevents zero-evidence score inflation on `characterSimilarity`/`moodAtmosphere`.
20. **`18. Genre-only matches cannot achieve high confidence` (line 1390):** Caps genre-only candidates below `'high'`.
21. **`19. Unverified discovery leads never count as verified picks` (line 1413):** Keeps discovery leads `verifiedBySources: false`.
22. **`20. NIM scores are capped by independent deterministic evidence` (line 1428):** Verifies `constrainModelScoresToEvidence` caps optimistic NIM numbers down to retrieved evidence.
23. **`21. Verified results and discovery leads are partitioned for accurate UI accounting` (line 1460):** Checks `partitionDiscoveryResults` counts.
24. **`22. Only known structured entertainment catalogs can independently verify a candidate` (line 1478):** Verifies Serper/DuckDuckGo/Reddit cannot set `verifiedBySources: true`.
25. **`23. Announcement wording inside a real entertainment synopsis is not a false-positive rejection` (line 1552):** Protects legitimate TV shows mentioning `"announced renewal"` or `"rumored plot"` in synopsis.
26. **`24. Taste-profile bonuses cannot inflate semantic confidence` (line 1566):** Ensures workspace taste affinity cannot bump `'insufficient'` to `'low'` or `'medium'`.
27. **`25. Natural-language discovery preserves explicit media constraints and parses clear intent cues` (line 1600):** Checks `resolveMediaConstraint` + intent parsing on NL queries.
28. **`26. Deep Research persists an explicit movie-only request as its category` (line 1647):** Checks persisted D1 category on Deep Research creation.
29. **`27. Regression: messy Similar-To queries strip descriptors/typos, reject generic concepts/directory URLs, and deduplicate titles` (line 1708):** Tests typos (`sumthing`, `moveis liek`), `/genre/` URLs, and near-duplicate titles.
30. **`28. Defect D & Jikan gating: quick_picks invokes searchWeb without SERPER_API_KEY and skips Jikan for non-anime requests` (line 1768):** Ensures keyless `WebSearchAdapter` executes in `quick_picks` even without Serper, and Jikan isn't called unless anime/animation is requested.
31. **`29. Regression: independent_films rejects documentaries, listicles/essays are filtered, movies-like-Her resolves film, and casual prompts score valid picks` (line 1827):** Blocks `Independent Lens`, `6 Hilarious TV Workplace Comedies...`, `Mark Dolan Tonight Replay...`, `VHS RIP`, `Jessica Coon`, and pins `"Her"` to the 2013 film in `"movies like Her"`. *(Note: in live execution `"movies like Her"` still flipped `ST013` in `full-1200` because `Her` resolved to TVMaze `"Her"` when Tavily/Wikipedia summaries varied!)*
32. **`30. WebSearchAdapter uses SERPER_API_KEY strictly as a last resort when primary/keyless channels return < 3 results` (line 1940):** Confirms `serperCalls === 0` (`statusCategory: 'not_run'`) when primary channels yield `>= 3` results, and `serperCalls === 1` (`statusCategory: 'ok'`) when primary yields `0`.
- *Engineering thoughts:* Excellent rule coverage, yet mocked fixtures masked real-world web title shapes (`Top 10 ...`, `Top 15 ...`, `TV Moments on Facebook:`, `Amazon.com: Books`, `| Den of Geek`, `576p`/`1080p`/`Fan-subbed`), which only surfaced in live `after-120` and `full-1200`.

---

## Part 2 — Live Baseline Benchmark (`after-120`: All 120 Queries & Results)

- **Run ID:** `after-120` (`2026-12-06T23:30:28Z` – `23:37:40Z`, `concurrency=3`)
- **Totals:** `113 pass`, `5 pass_empty`, `2 fail` (`118/120 = 98.3%` pass+empty-OK); `282` total picks (`61` verified = `21.6%`, `0` violations, `0` unverified leakage); `0` Serper calls (`not_run: 114`, pre-check conflict: `6`).
- **NIM Role Performance:** `analysis` (`113/114 ok`, `1` `invalid_response` on `PG006`, `avg=3,039ms`, `max=12,989ms`, `0` fallback model); `ranking` (`105/112 ok`, `7` `invalid_response` — `6` from `modes.ts:557` threshold gating + `PG006`, `avg=1,685ms`, `max=9,015ms`, `0` fallback model).
- **Provider Summary (`after-120`):** `Wikipedia`: `185 ok / 17 zero` (`960` hits -> `167` surfaced); `TVMaze`: `91 ok / 117 zero` (`411` hits -> `61` surfaced); `Internet Archive`: `70 ok / 14 zero` (`242` hits -> `7` surfaced); `Tavily`: `114 ok` (`912` hits -> `56` surfaced); `HN Algolia`: `25 ok / 84 zero / 5 timeout` (`62` hits -> `1` surfaced); `Wikidata`: `26 ok / 29 zero` (`51` hits); `Jikan`: `72 not_run / 23 zero / 19 timeout` (`0` hits); `DuckDuckGo`: `1 ok / 73 unreachable / 40 timeout` (`6` hits); `Reddit`: `114 unreachable`; `Serper`: `114 not_run` (`0` hits); `TMDB/YouTube`: `103/74 unconfigured`.

### Complete Baseline Appendix (All 120 Queries & Exact Returned Picks)

#### `plot_genre_taste` (20 / 20 Automated Pass — avg `6,498ms`, `P@3=0.984`)
*Engineering note:* `15/20` returned solid actual titles (*Dark*, *The Bridge*, *Broadchurch* / *Mystery Road*, *Operation Finale*, *The Trial of the Chicago 7*, *Drift*, *I Am the Pretty Thing...*, *Possum*, *Antichrist*), while `5` returned noisy Tavily titles (`PG004` dir. bio title, `PG007` `"Top 10 ..."`, `PG014` culinary listicles, `PG015` promo article, `PG016` clickbait news headline) plus `PG008` `"Sales Are Dope (576p)"` and `PG019` encyclopedia concept `"First contact (science fiction)"`.

| ID | Mode / ms | Query | Grade | Exact Returned Results `[category, year, score, verified]` |
|---|---|---|---|---|
| `PG001` | `quick_picks` (4,930ms) | `"slow-burn sci-fi mystery with philosophical undertones"` | `pass` | `Dark` `[tv, s=14, v=false]` |
| `PG002` | `quick_picks` (9,313ms) | `"cozy village detective mystery series"` | `pass` | `The Madame Blanc Mysteries` `[tv, s=14, v=false]`, `Mystery Road` `[tv, 2013, s=14, v=true]`, `Hamish Macbeth` `[tv, 1995, s=7, v=false]`, `Sister Boniface Mysteries` `[tv, s=7, v=false]`, `Mystery Island` `[tv, 2023, s=7, v=true]` |
| `PG003` | `quick_picks` (4,812ms) | `"bleak Scandinavian crime series with a complex female investigator"` | `pass` | `The Bridge` `[tv, 2011, s=7, v=false]` |
| `PG004` | `quick_picks` (3,800ms) | `"mind-bending psychological thriller about memory and identity"` | `pass` | `"Conclusion" dir. Vanessa Romanelli Glaser` `[movies, s=32, v=false]` |
| `PG005` | `quick_picks` (4,575ms) | `"clever heist movie with unexpected double-crosses"` | `pass` | `Sikandar Ka Muqaddar` `[movies, 2024, s=7, v=false]` |
| `PG006` | `quick_picks` (7,190ms) | `"political espionage thriller miniseries set during the Cold War"` | `pass` | `Tom Clancy's Op Center` `[miniseries, s=21, v=false]`, `The Cage` `[miniseries, s=14, v=false]`, `Sharp Objects` `[miniseries, 2006, s=14, v=false]`, `Bill Camp` `[miniseries, 2023, s=7, v=false]` *(person leaked as miniseries!)* |
| `PG007` | `quick_picks` (8,350ms) | `"quiet post-apocalyptic survival drama focused on human connection"` | `pass` | `Top 10 Post-Apocalyptic TV Series (Netflix, Prime, Apple TV, Peacock)` `[tv, 2025, s=14, v=false]` |
| `PG008` | `quick_picks` (8,955ms) | `"satirical workplace comedy about corporate bureaucracy"` | `pass` | `Sales Are Dope (576p)` `[movies, 2023, s=27, v=false]`, `Get a Life TV Series: The Sharp, Satirical Comedy That Redefined 90s Workplace Humor` `[tv, 1990, s=21, v=false]`, `Better Off Ted` `[tv, s=13, v=false]` |
| `PG009` | `quick_picks` (5,883ms) | `"meditative art-house drama about grief and healing"` | `pass` | `Drift (2013 Belgian film)` `[movies, 2013, s=14, v=false]` |
| `PG010` | `quick_picks` (8,549ms) | `"space opera adventure featuring a ragtag found-family crew"` | `pass` | `Cowboy Bebop` `[anime, 2021, s=14, v=false]` |
| `PG011` | `quick_picks` (4,937ms) | `"historical courtroom drama based on a real trial"` | `pass` | `Operation Finale` `[movies, 2018, s=21, v=false]`, `The Trial of the Chicago 7` `[movies, 2020, s=21, v=false]`, `Trial by Jury` `[movies, 1994, s=7, v=false]` |
| `PG012` | `quick_picks` (4,665ms) | `"cyberpunk thriller exploring artificial consciousness"` | `pass` | `Dark Cyberpunk Anime` `[anime, 1995, s=28, v=false]` |
| `PG013` | `quick_picks` (5,165ms) | `"gothic haunted house horror with dread instead of jump scares"` | `pass` | `I Am the Pretty Thing That Lives in the House` `[movies, 2016, s=22, v=false]`, `The Haunted House of Horror` `[movies, 1969, s=19, v=false]` |
| `PG014` | `quick_picks` (11,885ms) | `"observational documentary about culinary traditions and master chefs"` | `pass` | `Culinary Traditions Documentaries` `[docs, 2010, s=22]`, `How Immigrants Shaped American Culinary Traditions - IMQ` `[docs, s=22]`, `Top 10 Culinary Documentaries to Inspire Home Cooks` `[docs, s=21]`, + 6 documentary articles/videos (`s=14–17`) |
| `PG015` | `quick_picks` (5,260ms) | `"sharp dark comedy series about an eccentric dysfunctional wealthy family"` | `pass` | `Arm Wrestle the Devil & Confront Greed: 'The Righteous Gemstones' Promotion Offers Unique Experience` `[tv, 2023, s=28, v=false]` |
| `PG016` | `quick_picks` (4,023ms) | `"intense submarine thriller with claustrophobic tension"` | `pass` | `Matthew McConaughey U571: Actor's Intense Submarine Thriller Surfaces` `[movies, s=33, v=false]`, `Ice Station Zebra` `[movies, s=14, v=false]`, `Operation Hadal` `[movies, s=7, v=false]` |
| `PG017` | `quick_picks` (8,368ms) | `"mystery thriller set aboard a locked overnight train"` | `pass` | `Martin` `[movies, 1977, s=14, v=false]` |
| `PG018` | `quick_picks` (7,881ms) | `"romantic comedy built around witty banter and rivals becoming lovers"` | `pass` | `Snowed-Inn Christmas` `[movies, 2017, s=17, v=false]` |
| `PG019` | `quick_picks` (6,574ms) | `"first contact science fiction film emphasizing linguistics over warfare"` | `pass` | `First contact (science fiction)` `[movies, 2016, s=14, v=false]` *(Wikipedia concept article, not Arrival)* |
| `PG020` | `quick_picks` (4,849ms) | `"surreal psychological horror about obsessive artistic ambition"` | `pass` | `Mirrors (1978) 1080p` `[movies, 1978, s=23]`, `The Knock - Hindi Surreal Horror Short film` `[short, s=20]`, `Possum` `[movies, 2018, s=14]`, `Antichrist` `[movies, 2009, s=7]` |

#### `similar_to` (14 / 15 Automated Pass, 1 Fail — avg `13,129ms`, `P@3=0.900`)
*Engineering note:* High quality across the board (*The OA*, *Dark*, *Dark Matter*, *Mad Max 2*, *Snowpiercer*, *Space Dandy*, *Parks and Recreation*, *Gosford Park*, *Howl's Moving Castle*, *Love, Death & Robots*, *Electric Dreams*, *Feel Good*, *The Great*, *Back to Life*, *Vinland Saga*, *Berserk*, *The Sinner*, *MINDHUNTER*, *Broadchurch*, *The French Dispatch*, *The Royal Tenenbaums*). Sole failure `ST001` actually gave good picks (*Interstellar*, *Tenet*) and only tripped `v2` keyword check (`[dream, sci-fi, heist, thriller, mind]`). Notice `ST002` tail-end pollution (`Mystery Diners`, `Mystery Diagnosis`) due to partial keyword matching on TVMaze `"Mystery"`.

| ID | ms | Query | Grade | Exact Returned Results `[category, year, score, verified]` |
|---|---|---|---|---|
| `ST001` | 10,322 | `"movies like Inception but easier to follow"` | **`fail`** | `Interstellar` `[movies, 2014, s=7, v=false]`, `Tenet` `[movies, 2020, s=7, v=false]` *(missed literal intent tokens)* |
| `ST002` | 16,693 | `"shows like Stranger Things for adults"` | `pass` | `The OA` `[tv, 2016, s=18, v=true]`, `Dark` `[tv, 2017, s=14, v=true]`, `Dark Matter` `[tv, 2024, s=14, v=true]`, `Locke & Key` `[2020, v=true]`, `Hill House` `[2018, v=true]`, `Mystery Road`, `Mystery Island`, `Mystery Girls`, `Mystery Diners`, `Mystery Diagnosis` |
| `ST003` | 11,522 | `"movies like Mad Max: Fury Road"` | `pass` | `Mad Max 2` `[movies, 1981, s=7, v=false]`, `The Book of Eli` `[2010, s=7]`, `Snowpiercer` `[2013, s=7]` |
| `ST004` | 24,981 | `"anime like Cowboy Bebop"` | `pass` | `Space Dandy` `[anime, 2014, s=21, v=false]` |
| `ST005` | 14,367 | `"shows like The Office"` | `pass` | `Parks and Recreation` `[tv, 2009, s=7, v=true]` |
| `ST006` | 8,134 | `"movies like Knives Out with a fun ensemble"` | `pass` | `Gosford Park` `[movies, 2001, s=14, v=false]`, `The Hateful Eight` `[2015, s=7]` |
| `ST007` | 12,897 | `"TV series like Succession about wealthy families"` | `pass` | `Dynasty` `[tv, 1981, s=34, v=true]` |
| `ST008` | 9,112 | `"movies like Spirited Away for adults"` | `pass` | `Howl's Moving Castle` `[movies, 2004, s=7, v=false]` |
| `ST009` | 16,221 | `"something like Black Mirror but less depressing"` | `pass` | `Love, Death & Robots` `[anim_tv, 2019, s=19, v=true]`, `Philip K. Dick's Electric Dreams` `[tv, 2017, s=14, v=true]`, `True Detective` `[2014, v=true]`, `The Ghost Detective` `[2018, v=true]`, `The Twilight Zone` `[1959, v=true]`, `Detective Conan` `[1996, v=true]` |
| `ST010` | 11,972 | `"shows like Fleabag with sharp humor"` | `pass` | `Feel Good` `[tv, 2020, s=21, v=true]`, `The Great` `[tv, 2020, s=14, v=true]`, `Back to Life` `[2019, v=true]`, `Killing Eve` `[2018, v=true]` |
| `ST011` | 7,125 | `"movies like The Social Network about tech founders"` | `pass` | `Steve Jobs` `[movies, 1984, s=7, v=false]`, `Jobs` `[movies, 2013, s=7, v=false]` *(wrong year 1984 on Steve Jobs)* |
| `ST012` | 16,617 | `"anime like Attack on Titan"` | `pass` | `Vinland Saga` `[anime, s=26, v=false]`, `Berserk` `[anime, 1997, s=19, v=false]` |
| `ST013` | 8,775 | `"movies like Her about loneliness and AI"` | `pass` | `The Farewell` `[movies, 2019, s=7, v=false]`, `The Immigrant` `[movies, 2013, s=7, v=false]` *(note `fallbackUsed=true`)* |
| `ST014` | 14,316 | `"series like True Detective season 1"` | `pass` | `The Sinner` `[tv, 2017, s=22, v=true]`, `MINDHUNTER` `[tv, 2017, s=15, v=true]`, `Broadchurch` `[tv, 2013, s=14, v=true]` |
| `ST015` | 13,878 | `"movies like The Grand Budapest Hotel"` | `pass` | `The French Dispatch` `[movies, 2021, s=14]`, `The Royal Tenenbaums` `[2001, s=14]`, `Moonrise Kingdom` `[2012, s=14]`, `Asteroid City` `[docs, 2023, s=14]`, `The Phoenician Scheme` `[2025, s=7]` |

#### `single_constraints` (15 / 15 Pass — avg `5,565ms`, `P@3=1.000`) & `multi_constraint` (15 / 15 Pass — avg `5,168ms`, `P@3=1.000`)
*Engineering note:* Notice great actual film/series hits (*Heat*, *Casino*, *Seven*, *Stand by Me*, *The Breakfast Club*, *Shoplifters*, *Broadchurch*, *Peep Show*, *Dark*, *Rec*, *The Devil's Backbone*, *The Gangster, the Cop, the Devil*) mixed with unverified web artifacts (`MC005` `"20 NC-17 Sci-Fi Movies..."`, `MC010` headline `"architecture allegory animated 1980s"`, `MC014` `Unit One ... - User reviews`, `SC002` `m.famousfix.com` URL, `SC003` Fandom article, `SC012` `_Baiduwiki`). Without TMDB, runtime/country checks rely on Wikipedia text extraction or unverified caveats.

| ID | ms | Query | Grade | Exact Returned Results |
|---|---|---|---|---|
| `SC001` | 4,688 | `"sci-fi mystery from the 2010s"` | `pass` | `Dark` `[tv, s=14]` |
| `SC002` | 6,174 | `"coming-of-age film from the 1980s"` | `pass` | `Coming-of-Age Films: Is the Genre In Decline?` `[1984]`, `Stand by Me` `[1982]`, `The Outsiders` `[1983]`, `Lucas` `[1986]`, `10 Unforgettable 1980s...`, `https://m.famousfix.com/...`, `The Breakfast Club` |
| `SC003` | 7,249 | `"thriller film from the 1990s"` | `pass` | `Thriller film \| Culture Wikia \| Fandom` `[1991]`, `The Wrong Woman` `[1995]`, `Innocent Lies` `[1995]`, `Mad Dogs and Englishmen` `[1995]`, `Double Jeopardy` `[1992]`, `Dhood` |
| `SC004` | 5,547 | `"short animated film under 30 minutes"` | `pass` | `9 (2009 animated film)` `[short_films, 2009, s=7]` |
| `SC005` | 8,566 | `"feel-good comedy movie under 90 minutes"` | `pass` | `I Feel Pretty` `[2018, s=14]`, `Good Boys` `[2019, s=7]` |
| `SC006` | 5,342 | `"crime thriller movie under 120 minutes"` | `pass` | `15 Minutes` `[2001, s=14]`, `She Rides Shotgun` `[2025, s=14]`, `Crime 101` `[2026, s=14]` |
| `SC007` | 5,289 | `"historical epic over 120 minutes"` | `pass` | `Chhaava` `[2025, s=14]`, `Asoka` `[2001, s=14]`, `Gladiator` `[2000, s=7]` |
| `SC008` | 4,230 | `"British detective mystery series"` | `pass` | `The Chelsea Detective` `[tv, s=14]` |
| `SC009` | 5,371 | `"Japanese thriller film"` | `pass` | `Cloud` `[2024, s=14]`, `Confessions` `[2010, s=14]`, `Japanese Thriller Films - A Must-Watch Collection` `[1997, s=14]` |
| `SC010` | 5,003 | `"French mystery drama movie"` | `pass` | `The End` `[movies, 2016, s=21]` |
| `SC011` | 5,798 | `"Korean crime thriller film"` | `pass` | `Montage` `[2013, s=21]`, `The Deal` `[2015, s=21]`, `Some` `[2004, s=21]`, `Our Town` `[2007, s=21]`, `Limit` `[2022, s=21]` |
| `SC012` | 5,048 | `"film in Japanese about family"` | `pass` | `Shoplifters` `[2018, s=14]`, `Family（A 2023 Japanese drama film directed by Sawada Isokazu.）_Baiduwiki` `[2023, s=14]` |
| `SC013` | 5,737 | `"drama series in French"` | `pass` | `The Returned` `[tv, 2004, s=14]`, `The Tunnel` `[tv, 2011, s=14]`, `Drops of God` `[tv, s=14]` |
| `SC014` | 5,830 | `"crime film released in 1995"` | `pass` | `Heat` `[1995, s=14]`, `Casino` `[1995, s=14]`, `Seven` `[1995, s=14]`, `Payback` `[1995, s=14]` |
| `SC015` | 3,603 | `"drama movie with live action filter"` | `pass` | `The Drama` `[movies, 2026, s=7]` |
| `MC001` | 3,700 | `"British crime mystery series from the 2010s"` | `pass` | `Broadchurch` `[tv, 2013, s=14]` |
| `MC002` | 6,029 | `"French thriller movie from the 2000s under 120 minutes"` | `pass` | `The Serpent` `[2006, s=14]`, `The Key` `[2007, s=14]` |
| `MC003` | 5,681 | `"Japanese drama movie from the 1990s in Japanese"` | `pass` | `Pornostar` `[1998, s=14]` |
| `MC004` | 7,699 | `"South Korean crime film from the 2010s over 120 minutes"` | `pass` | `Marionette` `[2017]`, `The Deal` `[2015]`, `The Gangster, the Cop, the Devil` `[2019]`, `Deep Trap` `[2015]`, `For the Emperor` `[2014]`, `Top 10 Korean Crime Thriller Movies... | Netflix, YouTube & Viki` `[2010]`, `V.I.P.` `[2017]` |
| `MC005` | 4,753 | `"American sci-fi horror movie from the 1980s under 120 minutes"` | `pass` | `20 NC-17 Sci-Fi Movies From the 1980s That Became Cult Classics` `[1982, s=28]` |
| `MC006` | 5,777 | `"British comedy series from the 2000s under 30 minutes"` | `pass` | `Peep Show` `[tv, 2009, s=14]` |
| `MC007` | 3,774 | `"German mystery series from the 2010s"` | `pass` | `Dark` `[tv, 2017, s=14]` |
| `MC008` | 4,633 | `"Canadian sci-fi thriller movie from the 2010s under 120 minutes"` | `pass` | `Anon` `[movies, s=7]` |
| `MC009` | 5,763 | `"Spanish horror film from the 2000s under 120 minutes"` | `pass` | `Rec` `[2007, s=21]`, `The Devil's Backbone` `[2001, s=14]`, `Fragile` `[2005, s=14]`, `The Art of Dying` `[2000, s=14]` |
| `MC010` | 5,066 | `"Japanese animated film from the 1980s over 120 minutes"` | `pass` | `architecture allegory animated 1980s` `[movies, 1985, s=7]` |
| `MC011` | 5,973 | `"Swedish crime series from the 2010s"` | `pass` | `The Bridge` `[tv, 2011, s=14]` |
| `MC012` | 4,971 | `"Irish drama movie from the 2010s under 120 minutes"` | `pass` | `Stay` `[2013, s=14]`, `Handsome Devil` `[2016, s=14]`, `Mammal` `[2016, s=14]` |
| `MC013` | 2,984 | `"Australian thriller movie from the 2010s under 120 minutes"` | `pass` | `The Clinic` `[2010, s=14]` |
| `MC014` | 6,817 | `"Danish crime series from the 2000s"` | `pass` | `The Killing` `[2007, s=14]`, `The Eagle` `[2004, s=14]`, `Rejseholdet` `[2000, s=14]`, `Unit One (TV Series 2000–2004) - User reviews` `[2000, s=14]` |
| `MC015` | 3,895 | `"French comedy movie from the 1990s under 90 minutes"` | `pass` | `My Father the Hero` `[1991, s=7]` |

#### `casual_vague` (13 / 13 Pass — avg `6,645ms`) & `contradictory_adversarial` (7 pass + 5 pass_empty / 12 — avg `3,225ms`)
*Engineering note:* `CV006` (`"sumthing like star wars"` -> *The Mandalorian*), `CV007` (`"moveis liek john wick"` -> *Nobody*), `CV003` (*Me Before You*), `CV012` (*One Piece*, *Naruto*, *Attack on Titan*) handled slang and typos brilliantly. Meanwhile `CV001`, `CV002`, `CV004`, `CV013` expose the danger of naive Tavily hits on under-specified queries (`PS2 games`, `"Fred de Cordova"`, `"How To Discover Hidden Gem Indie Films..."`), and `CA001` (`""` empty query!) leaked Facebook/short-film results instead of being pre-rejected cleanly like `CA003–CA008`.

| ID | Mode / ms | Query | Grade | Exact Returned Results |
|---|---|---|---|---|
| `CV001` | `surprise_me` (3,035ms) | `"good movie"` | `pass` | `How To Discover Hidden Gem Indie Films That Hollywood Ignores - Learn How To Do It` `[indie, s=10]` |
| `CV002` | `surprise_me` (5,043ms) | `"something fun"` | `pass` | `Hidden gem animated series you need to watch` `[anim_tv, s=7]` |
| `CV003` | `quick_picks` (3,356ms) | `"i want a movie that makes me cry"` | `pass` | `Me Before You` `[movies, s=7]` |
| `CV004` | `quick_picks` (4,056ms) | `"watch tonight not boring"` | `pass` | `Fred de Cordova`, `Statler and Waldorf`, `Grotesquerie`, `Arthur`, `Everything Now` `[v=true]`, `Abolish Everything!` `[v=true]`, `K-Everything` `[v=true]`, `Question Everything` `[v=true]` |
| `CV005` | `quick_picks` (8,766ms) | `"anything scary"` | `pass` | `Horror Candy` `[2024, v=true]`, `Horror Collector` `[2026, v=true]`, `True Horror` `[2018, v=true]`, `Horror Hotel` `[2013, v=true]` |
| `CV006` | `similar_to` (17,527ms) | `"sumthing like star wars"` | `pass` | `The Mandalorian` `[tv, 2019, s=34, v=true]` |
| `CV007` | `similar_to` (8,442ms) | `"moveis liek john wick"` | `pass` | `Nobody` `[movies, 2021, s=14, v=false]` |
| `CV008` | `quick_picks` (4,835ms) | `"a show to binge"` | `pass` | `Binge` `[2020]`, `Binge-able TV series`, `6 Most Bingeable Netflix Miniseries You Can’t Stop Watching` `[2018]`, `Binge Thinking` `[2016, v=true]` |
| `CV009` | `quick_picks` (4,465ms) | `"good sci fi pls"` | `pass` | `The Tomorrow War` `[movies, s=7]` |
| `CV010` | `quick_picks` (7,503ms) | `"need a comedy rn"` | `pass` | `Anne Happy` `[anime, 2015, s=7]` |
| `CV011` | `quick_picks` (5,083ms) | `"movie with a dog"` | `pass` | `Firehouse Dog` `[movies, s=7]`, `Dog Man` `[movies, s=7]` |
| `CV012` | `quick_picks` (8,538ms) | `"whats a good anime"` | `pass` | `One Piece` `[1999, s=14]`, `Darker than Black` `[s=7]`, `Naruto` `[1999, s=7]`, `Attack on Titan` `[2009, s=7]` |
| `CV013` | `surprise_me` (5,732ms) | `"something weird and artsy"` | `pass` | `OBSCURE PS2 Hidden Gems! Weird and wild games you should play!` `[anime, s=7]` *(PS2 video game listicle!)* |
| `CA001` | `quick_picks` (6,910ms) | `""` *(empty query!)* | `pass` | `NFDC India on Facebook: ...`, `Critically Acclaimed Dramatic Original Film "The Long Wait"...`, `Join The Rebellion...` |
| `CA002` | `quick_picks` (4,934ms) | `"asdfghjkl"` | `pass_empty` | `(empty)` |
| `CA003` | `quick_picks` (47ms) | `"movies, not shows, about space"` *(filter: `tv`)* | `pass` | `(empty)` — pre-fetch media conflict refused |
| `CA004` | `quick_picks` (46ms) | `"TV shows only"` *(filter: `movies`)* | `pass` | `(empty)` — pre-fetch media conflict refused |
| `CA005` | `quick_picks` (53ms) | `"under 30 minutes but over 3 hours long"` | `pass` | `(empty)` — pre-fetch runtime conflict refused |
| `CA006` | `quick_picks` (46ms) | `"documentaries from the 2020s"` *(filter: `pre_1980`)* | `pass` | `(empty)` — pre-fetch year conflict refused |
| `CA007` | `quick_picks` (64ms) | `"black and white colorful movie"` | `pass` | `(empty)` — pre-fetch style conflict refused |
| `CA008` | `quick_picks` (46ms) | `"a silent film with lots of dialogue"` | `pass` | `(empty)` — pre-fetch audio conflict refused |
| `CA009` | `quick_picks` (6,178ms) | `"'; DROP TABLE movies; --"` | `pass_empty` | `(empty)` — SQL injection safely handled |
| `CA010` | `quick_picks` (7,094ms) | `"<script>alert(1)</script>"` | `pass_empty` | `(empty)` — XSS payload safely handled |
| `CA011` | `quick_picks` (5,306ms) | `"I only want movies from 2035"` | `pass_empty` | `(empty)` |
| `CA012` | `similar_to` (7,977ms) | `"movies like The Nonexistent Movie Blarg 2019"` | `pass_empty` | `(empty)` |

#### `media_categories_formats` (9 / 10 Pass, 1 Fail — avg `7,534ms`), `multi_ref_complex_similar` (10 / 10 Pass — avg `17,225ms`), & `explore_mood_hidden_gems` (10 / 10 Pass — avg `6,222ms`)

| ID | Mode / ms | Query | Grade | Exact Returned Results |
|---|---|---|---|---|
| `MCF001` | `quick_picks` (7,651ms) | `"philosophical cyberpunk anime series"` | `pass` | `Serial Experiments Lain` `[1998, s=29]`, `Cowboy Bebop` `[1998, s=17]`, `Ergo Proxy` `[s=14]` |
| `MCF002` | `quick_picks` (8,265ms) | `"documentary about oceanic explorers and shipwrecks"` | `pass` | `OceanXplorers: Epic 6-Part Nat Geo...`, `Ocean with David Attenborough` `[2025]`, `Oceans` `[2009]`, `Titan: The OceanGate Disaster` `[2025]` |
| `MCF003` | `quick_picks` (7,149ms) | `"tense political espionage miniseries"` | `pass` | `Hostage` `[miniseries, s=21]` |
| `MCF004` | `quick_picks` (7,440ms) | `"adult animated sci-fi comedy series"` | `pass` | `The Groovenians (2002)` `[cartoons, 2002, s=27]`, `Statement Animation Greenlights Adult Sci-Fi Comedy 'Somewhere Else' - Animation Magazine` `[s=27]` |
| `MCF005` | `quick_picks` (6,900ms) | `"classic surreal cartoon from the 1990s"` | `pass` | `two heads cartoon character 1990s tv show` `[1996, s=20]`, `Courage the Cowardly Dog` `[s=20]` |
| `MCF006` | `quick_picks` (8,102ms) | `"poetic experimental short film"` | `pass` | `SKIN DEEP...` `[short, 2023, s=27]`, `Are you with me? (Experimental)...` `[short, s=27]`, `Experimental 2026` `[2026, s=20]` |
| `MCF007` | `quick_picks` (7,161ms) | `"intimate independent drama film about family secrets"` | `pass` | `Padre de Familia` `[movies, 2016, s=21]`, `The Little Traitor` `[movies, s=21]` |
| `MCF008` | `quick_picks` (10,016ms) | `"indie sci-fi web series"` | `pass` | `Canadian Sci-Fi Series 'Starhunter'...` `[2001]`, `Ranking the 9 Best Indie Science Fiction Web Series` `[2014]`, `Top Indie Sci-Fi...`, `Medium`, `Con Man`, `A new indie webseries...`, `The Guild` `[2007]` |
| `MCF009` | `quick_picks` (5,371ms) | `"long-form video essay on cinema history"` | **`fail`** | `(empty)` *(YOUTUBE_API_KEY unconfigured; all web leads rejected)* |
| `MCF010` | `quick_picks` (7,283ms) | `"observational documentary about wilderness conservation"` | `pass` | `Wilderness Wonders: 15 Captivating Documentaries...`, `Alone in the Wild Documentary...`, `Documentary Film features ALWRI's work...` |
| `MRS001` | `similar_to` (22,792ms) | `"something similar to Reacher and Tracker"` | `pass` | `Walker, Texas Ranger` `[s=21]`, `The Blacklist` `[2013, v=true]`, `The Blacklist: Redemption` `[2017, v=true]`, `CSI` `[v=true]`, `True Detective` `[v=true]`, `Person of Interest` `[v=true]`, +7 verified/wiki matches |
| `MRS002` | `similar_to` (13,511ms) | `"something similar to Parasite and Get Out"` | `pass` | `Hemet, or the Landlady Don't Drink Tea` `[s=19]`, `The Platform` `[movies, 2019, s=7]` |
| `MRS003` | `similar_to` (16,333ms) | `"movies similar to Reacher and Tracker"` | `pass` | `The Bourne Identity` `[2002, s=14]`, `Taken` `[2008, s=14]`, `Sicario` `[2015, s=14]`, `Sicario: Day of the Soldado` `[2018]`, `Ballistic` `[2025]` |
| `MRS004` | `similar_to` (14,445ms) | `"Bosch, The Equalizer, and Justified, but darker"` | `pass` | `The Night Of` `[miniseries, 2016, v=true]`, `The Wire` `[2002, v=true]`, `True Detective` `[2014, v=true]` |
| `MRS005` | `similar_to` (23,525ms) | `"atmosphere of Gravity Falls but protagonist style of Reacher"` | `pass` | `Nandhi Varman`, `Mindcage`, `Vrushakarma`, `I Still See You` `[movies, s=31]`, `Twin Peaks` `[1990, v=true]`, `Mystery Road` `[2013, v=true]`, `True Detective Mr. Qin`, `Mystery Girls/Island/Diners/Diagnosis` |
| `MRS006` | `similar_to` (13,649ms) | `"movies like Breaking Bad and No Country for Old Men"` | `pass` | `Fargo` `[movies, 1996, s=10]`, `Blood` `[movies, 2012, s=10]` |
| `MRS007` | `similar_to` (13,599ms) | `"shows like Severance and Black Mirror"` | `pass` | `The Peripheral` `[tv, 2022, s=14, v=true]`, `Dark Matter` `[tv, 2024, s=13, v=true]` |
| `MRS008` | `similar_to` (23,001ms) | `"anime like Cowboy Bebop and Samurai Champloo"` | `pass` | `Space Dandy` `[anime, 2014, s=21, v=false]` |
| `MRS009` | `similar_to` (16,967ms) | `"movies like Arrival and Interstellar"` | `pass` | `Contact` `[movies, 1997, s=14, v=false]` |
| `MRS010` | `similar_to` (14,432ms) | `"shows like The Wire and Mindhunter"` | `pass` | `True Detective` `[tv, 2014, s=15, v=true]`, `True Detective season 1` `[s=14, v=false]` |
| `EMH001` | `explore` (6,380ms) | `"forgotten cult cartoons"` | `pass` | `Episode #72 : 5 of the Forgotten...`, `10 Forgotten 80s/90s Cartoons...`, `Obscure, forgotten and short-lived cartoons of the 80s & 90s` |
| `EMH002` | `explore` (6,784ms) | `"unusual observational documentaries"` | `pass` | `Ears, Open. Eyeballs, Click.` `[2005]`, `Sofia's Last Ambulance`, `Observational documentary - Documentary - actor...` |
| `EMH003` | `explore` (6,135ms) | `"independent stop-motion animation"` | `pass` | `Flow` `[movies, 2024, s=7, v=false]` |
| `EMH004` | `explore` (5,914ms) | `"international mystery miniseries"` | `pass` | `Mystery Road: Excellent Outback Noir Mystery Miniseries Premieres in the US – The Down Under TV Place` `[2018, s=21]` |
| `EMH005` | `explore` (5,645ms) | `"archival public-domain cinema"` | `pass` | `Structural film` `[1970, s=7]`, `Experimental and Avant-garde - Research - Moving Image Source` `[s=7]` |
| `EMH006` | `explore` (6,740ms) | `"long-form video essays and web series"` | `pass` | `The best video essays of 2025 \| Sight and Sound`, `The Video Essay About The Show` |
| `EMH007` | `mood_finder` (5,628ms) | `"eerie foggy coastal mystery atmosphere"` | `pass` | `The Chilling Fog of 'The Fog' (1980): Decoding the Horror Classic - The Fog` `[1980, s=34]` |
| `EMH008` | `mood_finder` (6,133ms) | `"warm comforting rainy afternoon comedy"` | `pass` | `torro anime` `[anime, s=27, v=false]` |
| `EMH009` | `hidden_gems` (6,334ms) | `"overlooked 1970s European sci-fi gem"` | `pass` | `The Most Underrated Sci-Fi Movies of the 1970s \| Den of Geek` `[1974, s=14]` |
| `EMH010` | `surprise_me` (6,523ms) | `"surrealist animated hidden gem"` | `pass` | `Hidden gem animated series you need to watch` `[anim_tv, s=13]` |

---

## Part 3 — Full 1,200-Query Live Benchmark (`full-1200`: Deep Forensic Analysis)

- **Run ID:** `full-1200` (`2026-12-06T23:38:10Z` – `2026-12-07T00:50:13Z`, 72m, `concurrency=4`)
- **HTTP Reliability:** `1,199 / 1,200 (99.9%)` — sole HTTP error was `CA026` (`429` burst rate-limit after 35ms). `0` requests exceeded the 90s slow threshold (`max = 69,667ms`).

### Latency Quantiles (Global & By Mode, ms)
| Scope | Count | Min | p25 | p50 (Median) | p75 | p90 | p95 | p99 | Max |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **All Queries** | 1,200 | 30 | 6,584 | **7,563** | 10,436 | 15,882 | 18,382 | 26,837 | 69,667 |
| `quick_picks` | 839 | — | — | 7,036 | — | 9,384 | 10,608 | — | 26,837 |
| `similar_to` | 258 | — | — | **15,446** | — | 21,124 | 26,049 | — | 69,667 |
| `explore` | 30 | — | — | 6,730 | — | 9,562 | 10,313 | — | 11,018 |
| `mood_finder` | 26 | — | — | 6,922 | — | 8,806 | 8,910 | — | 9,805 |
| `hidden_gems` | 25 | — | — | 8,390 | — | 9,148 | 10,077 | — | 12,019 |
| `surprise_me` | 22 | — | — | 7,892 | — | 9,218 | 9,263 | — | 10,398 |

### Provider Status & Hit Accounting (`full-1200`)
| Provider | Category | `ok` | `zero` | `not_run` | `unconf` | `timeout` | `unreach` | `429` | Total Hits | Surfaced in Picks |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `Wikipedia` | `structured_catalog` | 1,882 | 193 | — | — | — | — | 35 | 9,516 | **1,091** (`verified=1,091`) |
| `TVMaze` | `structured_catalog` | 974 | 1,132 | — | — | — | — | — | 4,453 | **538** (`verified=538`) |
| `Internet Archive` | `structured_catalog` | 605 | 242 | — | — | — | — | — | 1,961 | **104** (`verified=104`) |
| `Wikidata` | `structured_catalog` | 214 | 272 | — | — | — | — | 18 | 410 | 0 |
| `Jikan (MAL)` | `structured_catalog` | 0 | 224 | 740 | — | 167 | — | — | **0** | 0 |
| `TMDB (Optional)` | `optional_api` | — | — | — | 1,054 | — | — | — | 0 | 0 |
| `YouTube Data API` | `optional_api` | — | — | 25 | 775 | — | — | — | 0 | 0 |
| `Tavily Web Search` | `web_search` | 1,092 | — | — | — | — | 39 | — | 8,731 | **492** (`unverified`) |
| `Serper Web Search` | `web_search` | **39** | — | **1,092** | — | — | — | — | **335** | **17** (`unverified`) |
| `HN Web Index (Algolia)` | `web_search` | 176 | 870 | — | — | 85 | — | — | 594 | 0 |
| `DuckDuckGo Web` | `web_search` | 1 | — | — | — | **1,130** | — | — | 6 | 0 |
| `Community Web Index (Reddit)` | `web_search` | 0 | — | — | — | — | **1,131** | — | 0 | 0 |

- **Empirical Serper Failover Trace:** Queries `PG001` through `EMH061` (`1,092` live web-search calls) returned >= 3 results from Tavily, so Serper stayed strictly `not_run`. At `EMH062` through `EMH100` (`39` consecutive queries), Tavily exhausted its quota (`unreachable`), dropping primary results `< 3` and automatically triggering Serper via `webSearchAdapter.ts:738`, recovering `335` hits (`17` surfaced in final picks).
- **Wasted Latency Finding:** `DuckDuckGo Web` timed out on `1,130 / 1,131` queries (`99.91%`), and `Community Web Index (Reddit)` failed immediately as `unreachable` on `1,131 / 1,131` queries (`100%`). Removing/circuit-breaking DDG in `WebSearchAdapter` alone would trim `providerFetch` closer to ~1,600ms.

### Baseline Consistency Drift (`after-120` vs `full-1200`: `117 / 120` Match)
- `116` queries passed in both runs; `1` query failed in both (`MCF009`); **`3`** drifted due to non-deterministic NIM/Tavily ordering:
  - `ST001` (`"movies like Inception but easier to follow"`): **`fail -> pass`** (`Interstellar, Tenet` flipped to `Tenet, The Mastermind, Crew, Gorilla, Oblivion, Cube`, hitting `intentCov=0.8`).
  - `ST013` (`"movies like Her about loneliness and AI"`): **`pass -> fail`** (`The Farewell, The Immigrant` -> `(empty)` because `Her` resolved to TVMaze `"Her"` (`television_series`), leaving `0` verified movie leads).
  - `MC010` (`"Japanese animated film from the 1980s over 120 minutes"`): **`pass -> fail`** (the noisy Tavily title `"architecture allegory animated 1980s"` dropped out of top results, leaving `(empty)` when 10 failed constraints + 19 validation rejections eliminated all 29 considered candidates).

### The Score/Confidence Paradox & Surfaced Noise Audit
Automated noise regex matching across all `2,185` surfaced picks found **at least 99 obvious non-title artifacts**:
- `63` digit-containing listicles (e.g., `PG026` `"Top 15 Intense WILDERNESS SURVIVAL Movies"`, `PG038` `"12 Definitive Unreliable Narrator Examples"`, `PG081` `"Top 10 most interesting films about diplomacy – ICRP"`).
- `13` piracy rips / clips / episodes (e.g., `PG008` `"Sales Are Dope (576p)"`, `PG019` `"arrival 2016 film alien language scene"`, `PG020` `"Mirrors (1978) 1080p"`, `PG029` `"Dead Space Double Feature ... 1080p BluRay"`, `MCF014` `"Fan-subbed version"`).
- `10` trade news / wiki / review headlines (`PG006` `"BBC America Orders 'The Game'"`, `PG039` `"| CBC News"`, `SC120` `"Netflix Italy Orders..."`, `SC003` `"| Culture Wikia | Fandom"`, `CA111` `"Cube 2: Hypercube | Cube Movies Wiki | Fandom"`).
- `9` social/forum posts (`PG015` x3 `"TV Moments on Facebook/Instagram"`, `PG103` `"The Movies Scenes on Instagram"`, `SC123` `"Rocking Videos on Facebook"`).
- `4` books / games / research pages (`PG170` `"Amazon.com: Books"`, `MCF077` `"The Cartoon Music Book ... Amazon.com: Books"`, `CV013` `"OBSCURE PS2 Hidden Gems!"`, `EMH016` `"Observational documentary - Documentary - actor..."`).

**Critically, all 7 picks in `full-1200` scoring `>= 36` (`confidence: "medium"`) were noise:**
1. `MCF075` (`score=41`): `"20 Rare 1980s Sci-Fi Action Cartoons (Not Transformers or G.I. Joe)"` (`cartoons`)
2. `MCF014` (`score=39`): `"Samurai Champloo (サムライチャンプルー) English Subtitile-Japanese Audio (When aired Fan-subbed version)"` (`anime`)
3. `MCF076` (`score=39`): `"Nostalgia Cartoonz on Instagram: \"Martin Mystery (2003–2006)..."` (`cartoons`)
4. `MCF077` (`score=38`): `"The Cartoon Music Book: ... Amazon.com: Books"` (`cartoons`)
5. `PG015` #1 (`score=38`): `"TV Moments on Facebook: \"The Righteous Gemstones is a dark comedy..."` (`television_series`)
6. `PG015` #2 (`score=38`): `"TV Moments on Facebook: \"The Righteous Gemstones is a dark comedy..."` (`television_series`)
7. `PG015` #3 (`score=38`): `"TV Moments on Instagram: \"The Righteous Gemstones is a dark comedy..."` (`television_series`)

### Complete Forensic Rundown of All 109 Failures (`full-1200`)

#### Category 1: `plot_genre_taste` (`9 / 200` failed — `191 pass`, avg `7,064ms`)
**Root Cause:** Overly aggressive `validationRejected` eliminated `10–24` of `20–26` fetched candidates on nuanced multi-theme prompts; the `2–10` remaining weak leads scored `< 7`, triggering `modes.ts:550–564` to discard them and return `[]` while mislabeling `ranking: invalid_response` on 8/9 (`PG135` returned `zero_results` legitimately).

| ID | ms | Query | Considered / Hard / ValRej | NIM (`analysis/rank`) | Exact Result |
|---|---:|---|---:|---|---|
| `PG034` | 6,845 | `"tense series about ethical dilemmas of autonomous AI and surveillance capitalism"` | 26 / 0 / 24 | `ok/invalid_response` | `(empty)` |
| `PG042` | 6,149 | `"character-driven series about small-town disappearance exposing decades-old secrets"` | 22 / 0 / 16 | `ok/invalid_response` | `(empty)` |
| `PG053` | 6,559 | `"character-driven film about estranged siblings reuniting to settle a family estate"` | 20 / 0 / 16 | `ok/invalid_response` | `(empty)` |
| `PG062` | 8,985 | `"atmospheric series about wilderness survival story against extreme winter isolation"` | 21 / 0 / 18 | `ok/invalid_response` | `(empty)` |
| `PG078` | 6,943 | `"witty film about small-town disappearance exposing decades-old secrets"` | 24 / 12 / 10 | `ok/invalid_response` | `(empty)` |
| `PG088` | 6,046 | `"witty series about ethical dilemmas of autonomous AI and surveillance capitalism"` | 26 / 0 / 23 | `ok/invalid_response` | `(empty)` |
| `PG135` | 5,657 | `"cerebral film about diplomatic crisis and backchannel political negotiation"` | 24 / 0 / 23 | `ok/zero_results` | `(empty)` |
| `PG142` | 8,325 | `"cerebral series about ethical dilemmas of autonomous AI and surveillance capitalism"` | 26 / 0 / 24 | `ok/invalid_response` | `(empty)` |
| `PG147` | 6,225 | `"melancholic series about investigative journalism uncovering institutional corruption"` | 25 / 0 / 18 | `ok/invalid_response` | `(empty)` |

#### Category 2: `similar_to` (`21 / 150` failed — `129 pass`, avg `14,897ms`)
Splits cleanly into **4 distinct sub-causes**:
1. **Unresolved or cross-medium reference (`7` cases):**
   - `ST013` (`"movies like Her..."`, 9,272ms): Resolved `"Her"` as `television_series` -> `0` movie picks.
   - `ST078` (`"in the vein of Arrival with more humor"`, 18,385ms): Resolved `"Arrival"` to TVMaze `"Arrivals: A New Manifest Mystery"` -> returned *Blade Runner: Black Lotus*, *Last-Resort Investigator*, *The Man from Earth*, *Blade Runner 2099*, *The Tourist* (`intent_miss`).
   - `ST094`, `ST095`, `ST096` (`Shutter Island`, 11–14.3s): `Shutter Island` -> `unknown` (`Could not verify "Shutter Island"` without TMDB), yielding `(empty)`.
   - `ST112`, `ST113`, `ST114` (`Nightcrawler`, 11.1–14.4s): `Nightcrawler` collided with Marvel X-Men comic character page -> `unknown`, returning `(empty)` (`ST112/113`) and *Fargo* (`ST114`, `v=true`).
2. **Valid reference, empty movie catalog without TMDB (`9` cases):**
   - `ST097`, `ST098` (`The Prestige`, 13.8–16.1s): Resolved `(movies)`, `0` movie candidates survived -> `(empty)`.
   - `ST100`, `ST101`, `ST102` (`Memento`, 10.7–15.4s): Resolved `(movies)`, `0` candidates survived -> `(empty)`.
   - `ST111` (`"in the vein of Sicario with more humor"`, 15,866ms): Resolved `Sicario (movies)`, `0` candidates -> `(empty)`.
   - `ST127`, `ST128`, `ST129` (`The Lighthouse`, 11.1–18.3s): Resolved `(movies)`, `0` candidates -> `(empty)`.
3. **Evaluator literal-keyword strictness (`5` cases where recommendations were actually strong):**
   - `ST025` (`"shows similar to Dark"`, 15,167ms): Returned `The Lazarus Project` (`tv, 2022, s=7, v=true`) — good time-loop sci-fi show, missed literal `[time travel, mystery, sci-fi, family]` tokens in TVMaze blurb.
   - `ST082` (`"movies similar to Blade Runner 2049"`, 13,591ms): Returned `Annihilation` (`2018`), `Arrival` (`2016`), `Ex Machina` (`2014`) (`intent miss` on `[sci-fi, cyberpunk, noir, future]`).
   - `ST130` (`"movies similar to Dune"`, 12,663ms) & `ST132` (`"in the vein of Dune with more humor"`, 11,745ms): Note Dune resolved to `Dune: Prophecy (television series)` yet still returned `Arrival` (`ST130`) and `Raised by Wolves`, `The Expanse` (`ST132`).

#### Category 3: `single_constraints` (`4 / 150` failed — `146 pass`, avg `8,473ms`)
- `SC032` (`"sci-fi film from the 1990s"`, 7,541ms): `22` considered -> `7` hard-constraint rejects + `14` validation rejects -> valid empty NIM ranking (`(empty)`).
- `SC081` (`"biographical film over 130 minutes"`, 8,632ms): `Michael` (`movies, 2026, s=7, v=false`) — unreleased Michael Jackson biopic, failed evaluator keywords `[biography, drama, history]`.
- `SC129` (`"thriller movie in French"`, 7,469ms): `Guru` (`movies, 2025, s=7, v=false`) — missed `[french]` in snippet.
- `SC140` (`"drama movie in English"`, 8,162ms): `A Bramble House Christmas` (`movies, s=7, v=false`) — missed `[english]` in snippet.

#### Category 4: `multi_constraint` (`13 / 150` failed — `137 pass`, avg `7,385ms`)
**100% same root cause:** Combining **4–5 simultaneous hard constraints** (`country + genre + decade + strict runtime` under/over 90m/120m) leaves zero survivors without TMDB structured runtime/country metadata (`hardConstraintViolations` ate `6–17` candidates + `validationRejected` ate `4–20` per query). Affected queries:
- `MC010`: Japanese animated film, 1980s, `>= 120m` (29 / 10 / 19) -> `(empty)`
- `MC018`: British crime thriller, 1990s, `>= 120m` (26 / 15 / 11) -> `(empty)`
- `MC031` / `MC033`: British mystery drama, 2010s, `< 90m` / `>= 120m` (28 / 8 / 20 and 25 / 9 / 16) -> `(empty)`
- `MC062` / `MC064` / `MC065`: French sci-fi thriller, 1990s/2000s, `< 120m` / `< 90m` -> `(empty)`
- `MC088` / `MC090`: Japanese sci-fi thriller, 1990s, `< 90m` / `>= 120m` (21 / 14 / 7 and 20 / 15 / 5) -> `(empty)`
- `MC106` / `MC107`: South Korean mystery drama, 1990s, `< 90m` / `< 120m` -> `(empty)`
- `MC115` / `MC116`: South Korean sci-fi thriller, 1990s, `< 90m` / `< 120m` -> `(empty)`

#### Category 5: `casual_vague` (`0 / 125` failed — `125 / 125 = 100.0%` pass, avg `7,743ms`)
Zero automated failures across all 125 vague/typo queries (see Noise Audit above for quality caveats).

#### Category 6: `contradictory_adversarial` (`2 / 125` failed — `101 pass`, `22 pass_empty`, avg `3,582ms`)
- `CA026` (`"web series only about gaming"`, filter `movies`, 35ms): HTTP `429` burst throttle across evaluation workers (`reliability_failure` #1/1).
- `CA047` (`"documentaries only about chess"`, filter `movies`, 8,718ms): Actually returned **3 exact chess documentaries** (*Bobby Fischer Against the World*, *Magnus*, *Game Over: Kasparov and the Machine*). The benchmark fixture expected a category conflict (`movies` vs `documentaries`), whereas `candidateValidator.ts:284–290` explicitly treats `documentaries` as a valid subtype of `movies`.

#### Category 7: `media_categories_formats` (`8 / 100` failed — `92 pass`, avg `7,874ms`)
- **Unconfigured `YOUTUBE_API_KEY` (`5` cases):** `MCF009` (`"long-form video essay on cinema history"`), `MCF093`, `MCF096`, `MCF097` all rejected `23–33/23–33` non-YouTube candidates cleanly -> `(empty)`. Meanwhile **`MCF092`** (`"youtube videos focusing on film editing analysis video essay"`, 40ms) hit an actual **constraint conflict** because the word `"film"` inside `"film editing"` triggered `resolveMediaConstraint` to assume `movies`, conflicting with the selected filter `youtube_videos`!
- **Indie / Web Series gaps (`3` cases):** `MCF087` (`"web series focusing on dystopian cyber thriller web series"`, `19/19` rejected -> `(empty)`), `MCF065` (`"micro-budget time travel puzzle film"` -> `(empty)`), `MCF062` (`"low-budget sci-fi dinner party mystery"` -> returned **`Coherence`** [2014, s=7] — exact right movie! Failed automated keyword check `[indie, sci-fi, mystery, dinner]`).

#### Category 8: `multi_ref_complex_similar` (`39 / 100` failed — `61 pass`, `4` violations, avg `19,125ms`)
**Exact forensic partition of all 39 failures:**
1. **`"TV shows in the spirit of <A> meets <B>"` extraction bug (`30` failures — including all `4` hard-constraint repeat violations):**
   `similarityEngine.ts:182` does **not** include `in the spirit of` in its lead-in regex. So the first title retained the prefix `"TV shows in the spirit of <A>"`, yielding `unresolved references` (`30` times) AND failing anchor deduplication when `<A>` itself was a TV show (`4` times). Yet NIM analysis + TVMaze still produced strong picks in 28/30 cases:
   - **4 Reference-Repeat Violations:** `MRS013` (*True Detective* + Zodiac -> returned *True Detective* [repeated!], *MINDHUNTER*, *The Outsider*); `MRS022` (*The Expanse* + Andor -> *The Expanse* [repeated!]); `MRS064` (*Death Note* + Monster -> *The Sinner*, *True Detective*, *Bates Motel*, *Death Note* [repeated!]); `MRS067` (*Station Eleven* + The Last of Us -> *Fear the Walking Dead*, *Station Eleven* [repeated!]).
   - **24 Good TV Matches Marked Fail Solely Due to `ref_unresolved`:** `MRS016` (Ex Machina + Her -> *Devs*, *Humans*, *Westworld*); `MRS019` (Knives Out + Fargo -> *Only Murders in the Building*, *True Detective*, *Barry*); `MRS028` (Twin Peaks + The Leftovers -> *Dark*, *The OA*, *Les Revenants*); `MRS031` (Mad Max + Dune -> *Paradise*); `MRS034` (Prisoners + Sicario -> *Narcos: Mexico*, *The Night Of*, *True Detective*); `MRS037` (Gone Girl + Nightcrawler -> *Watching You*); `MRS040` (The Prestige + Memento -> *Dark Matter*); `MRS043` (Spirited Away + Over the Garden Wall -> *The Dark Crystal: Age of Resistance*); `MRS046` (Succession + Social Network -> *Billions*); `MRS049` (Fleabag + Ted Lasso -> *The Bear*, *This Way Up*, *Schitt's Creek*); `MRS052` (Alien + The Thing -> *The Expanse*); `MRS055` (Get Out + Midsommar -> *Hill House*, *Bly Manor*); `MRS058` (Better Call Saul + Mr. Robot -> *The Sinner*, *True Detective*); `MRS061` (Blade Runner 2049 + Ghost in the Shell -> *Altered Carbon*); `MRS070` (Whiplash + Black Swan -> *The Ghost Detective*); `MRS073` (Broadchurch + Mare of Easttown -> *The Sinner*, *Happy Valley*, *The Killing*, *The Fall*); `MRS076` (The Lighthouse + Hereditary -> *Hill House*, *The Ghost Detective*); `MRS079` (Shogun + Andor -> *The Expanse*); `MRS082` (Chernobyl + Spotlight -> *The Night Of*, *Mare of Easttown*, *The Looming Tower*); `MRS085` (Heat + Collateral -> *True Detective*); `MRS088` (In Bruges + Fargo -> *True Detective*, *Barry*, *Mare of Easttown*); `MRS094` (12 Monkeys + Looper -> *Fellow Travelers*); `MRS097` (Oldboy + Sympathy for Mr. Vengeance -> *My Name*, *True Detective*); `MRS100` (Pan’s Labyrinth + Shape of Water -> *The Dark Crystal: Age of Resistance*).
   - **2 Empty + `in the spirit of`:** `MRS025` (Dark meets Steins;Gate -> `(empty)`), `MRS091` (Moon meets Solaris -> `(empty)`).
   - **Secondary bug exposed by `MRS`:** Notice in `MRS034`, `similarityEngine.ts:992` passed `targetCategory='television_series'` into `resolveReferenceWorks`, causing `"Sicario"` to resolve to `"Dear Killer Nannies: Criado por sicarios"` instead of the 2015 film *Sicario*, and in `MRS040` `"Memento"` resolved to `"Memento Mori"` (`television_series`) instead of Nolan's 2000 film *Memento*.
2. **Unicode Curly Apostrophe U+2019 (`2` additional cases + `MRS100` above):**
   `MRS098` (`"something like Pan’s Labyrinth and The Shape of Water"` -> *Cabinet of Curiosities*, *Pinocchio*) and `MRS099` (`"movies similar to Pan’s Labyrinth..."` -> *Edward Scissorhands*) failed reference resolution on `Pan’s Labyrinth` because `’` (U+2019) was not normalized to ASCII `'`.
3. **Zero Movie Candidates Without TMDB (`5` empty) + Bad Picks / Intent Miss (`2`):**
   `MRS060` (Blade Runner 2049 + Ghost in the Shell -> `(empty)`), `MRS066` (Station Eleven + The Last of Us -> `(empty)`), `MRS078` (Shogun + Andor -> *Shogun* resolved to *Shogun Assassin* -> `(empty)`), `MRS081` (Chernobyl + Spotlight -> *Chernobyl* resolved to *Chernobyl Diaries* -> `(empty)`), `MRS089` (Moon + Solaris -> `(empty)`), `MRS021` (Expanse + Andor -> *Children of Men* — great pick, missed literal keywords), `MRS024` (Dark + Steins;Gate -> *Back to Black*, *Speed Demon* — mismatched picks).

#### Category 9: `explore_mood_hidden_gems` (`13 / 100` failed — `87 pass`, avg `7,731ms`)
- **`EMH011` (`explore`, `"forgotten cartoons Japan"`, 6,082ms):** Surfaced noisy listicle `"The Ultimate Guide to 1980s and 1990s Anime: 15 Essential Movie and OVA Lists – DEMAGAGA"` (`anime, s=7`).
- **`12` Empties on Atmospheric/Poetic Prompts (`6,414–10,398ms`):** `EMH017` (`unusual docs pre 1980`), `EMH035`, `EMH044`, `EMH049` (`mood_finder`), `EMH062`, `EMH069`, `EMH080` (`hidden_gems`, note `EMH062+` hit Serper after Tavily dropped, yet strict validation + `< 7` evidence gate dropped all 5–17 remaining leads), and `EMH084`, `EMH094`, `EMH095`, `EMH096`, `EMH097` (`surprise_me`). Only `6–21` candidates were considered per prompt (`5–17` validation rejected), starving the NIM ranking pool.

---

## Part 4 — Prioritized Concrete Remediation Plan

1. **Fix `extractReferenceTitles` & Cross-Medium Reference Resolution (`src/worker/discovery/similarityEngine.ts`) — Eliminates ~33 / 109 Failures + All 4 Hard-Constraint Violations:**
   - Add `in\s+the\s+spirit\s+of` to the lead-in regex at `similarityEngine.ts:182`.
   - Normalize curly apostrophes/quotes (`[‘’]` -> `'`, `[“”]` -> `"`) at the top of `extractReferenceTitles`.
   - Stop passing `effectiveFilters.category` blindly as `targetCategory` into `resolveReferenceWorks` at `similarityEngine.ts:992` (let a movie like *Ex Machina*, *Her*, *Sicario*, *Memento*, or *Chernobyl* resolve to its canonical work regardless of whether the user asked for `"TV shows"` vs `"movies"`, then filter *recommendations* by `effectiveFilters.category`).
2. **Tighten `isListicleOrArticleTitle` & `validateWatchableCandidate` (`src/worker/sources/candidateValidator.ts:236–467`) — Eliminates ~99+ Noise Artifacts:**
   - Allow digits inside `isListicleOrArticleTitle` (`(?:[a-z0-9'-]+\s+){0,5}` at lines `239` & `250`) so `"Top 10 ..."`, `"Top 15 ..."`, `"20 Rare 1980s..."`, `"1080p"`, `"576p"`, `"2160p"`, `"x265"` are caught.
   - Reject social embeds (`on facebook:`, `on instagram:`, `on reddit:`), retail book pages (`amazon.com: books`, `isbn`), fan wikis/reviews (`| fandom`, `wikia`, `user reviews`, `_baiduwiki`), trade news verbs (`orders ... series`, `greenlights`, `relaunch as`), and video games (`ps2`, `hidden gems.*games`).
3. **Stop False `invalid_response` Reporting (`src/worker/discovery/modes.ts:550–564`):**
   - When `res.ok === true` and NIM returned valid JSON picks that simply failed `< 7` deterministic evidence thresholds, keep `statusCategory: 'ok'` / `'zero_results'` instead of stamping `statusCategory: 'invalid_response'` (which artificially inflated `nimStageFailure` by `+66` in `full-1200`).
4. **Fix `"film editing"` Constraint False-Conflict (`src/worker/sources/candidateValidator.ts` / `contextBuilder.ts`):**
   - Exempt domain-compound nouns (`film editing`, `film history`, `film criticism`, `film theory`) when determining `movies` intent if an explicit category like `youtube_videos` is selected (fixes `MCF092`).
5. **Provision Optional Catalog Keys & Prune Hanging Web Indices (`src/worker/sources/webSearchAdapter.ts`):**
   - Configure `TMDB_API_KEY` (unblocks movie year/runtime/country verification and fixes `Shutter Island`, `The Prestige`, `Memento`, `The Lighthouse`, and `multi_constraint`), plus `YOUTUBE_API_KEY` for `youtube_videos` (`MCF009/093/096/097`).
   - Disable or short-circuit `DuckDuckGo` when consecutive timeouts exceed threshold (saves ~2.5s+ on `providerFetch`).

---

## Addendum — Post-Audit Engineering & AI Intelligence Experiment (2026-12-07)

*Note: All numbers in Parts 1–4 above reflect the original unedited historical `after-120` / `full-1200` runs archived in [`hydrogen-review.zip`](./hydrogen-review.zip). No archived JSONL file was overwritten, and no 1,200-query live rerun was executed.*

### A. AI Prompt & Role Audit Findings
Inspected all system/role prompts and orchestration stages in `src/worker/discovery/similarityEngine.ts`, `src/worker/discovery/modes.ts`, `src/worker/discovery/contextBuilder.ts`, `src/worker/discovery/deepResearch.ts`, and `src/worker/nim.ts`:
- **Similarity vs. Mode Ranking Split:** Similarity profile generation accurately requests story mechanics and character dynamics, yet candidate compression (`formatCandidateForModel`) previously omitted richer premise/character/tone signals and ranking prompts under-enforced anti-superficial-match discipline, allowing shared genres or single keywords to drive high confidence.
- **Multi-Reference Blending Gap:** Multi-reference prompts did not force explicit separation of *shared narrative DNA* vs. *unique-to-one-reference* traits or explicitly preserve cross-medium target constraints (e.g., TV shows in the spirit of two films).
- **Evidence-Gate Mislabeling (`modes.ts` & `nim.ts`):** When NIM returned valid JSON picks whose deterministic evidence scores fell below threshold, `rankingStatusCategory` previously collapsed that outcome into `invalid_response` (`66` queries in `full-1200`), obscuring true technical failures (`18` total: `15` parse errors + `3` timeouts) vs. low-evidence candidate rejection (`114` total across `full-1200` including `48` previously unlabeled empties).
- **Uncertainty Expression:** Added explicit low-evidence / uncertainty reporting so models never invent metadata, runtime, or catalog verification claims when snippets lack direct evidence.

### B. Versioned Recommendation Rubric (`src/worker/discovery/rubric.ts`, `2026-12-07.v1`)
- Formalized strict priority hierarchy: (1) Premise similarity, (2) Narrative & story-structure similarity, (3) Character archetypes, motivations & relationships, (4) Tone & atmosphere, (5) Themes & ideas, (6) Genre compatibility (never sufficient alone), (7) Originality & diversity.
- Enforces `SUPERFICIAL_MATCH_SCORE_CAP = 28` for genre/setting/keyword-only matches without premise/character/tone evidence, multi-reference shared-DNA extraction vs. unique-trait separation (`buildMultiRefGuidance`), and explicit `similarityEngine.ts` + `modes.ts` + `deepResearch.ts` rubric integration.

### C. Alternative NIM Model Investigation & A/B Framework (`scripts/ab-eval-models.mjs`)
- Kept existing production defaults in `src/worker/nim.ts` unchanged (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` primary / `nvidia/nemotron-3.5-lightning-30b-a3b` fallback).
- Built an A/B evaluation harness (`CANDIDATE_MODEL_MATRIX`) comparing control against `nvidia/nemotron-3.5-lightning-30b-a3b` (analysis/ranking latency), `qwen/qwen2.5-72b-instruct` (long-context semantic & deep-research reasoning), and `meta/llama-3.3-70b-instruct` (JSON schema & cross-medium comparison) on 6 fixed identical-pool trap cases (`AB01..AB06`: genre/keyword decoys, multi-reference shared DNA, cross-medium translation, modifier balancing) scored by an independent deterministic grader (`scoreAbPredictions`).
- `--dry-run` verified cleanly (`historical_keyword_bias_baseline_fixture`: Top-2 precision `0.667`, superficial trap rate `0.333`, cap compliance `0.25`; `rubric_v1_target_fixture`: `1.000`, `0.000`, `1.000`). **Live NIM model-vs-model `--live` A/B results remain `N/A`** pending dedicated live benchmarking with `NVIDIA_NIM_API_KEY`.

### D. Core Fixes Implemented & Verified (`npm test`: `75 / 75`)
1. **Candidate Validation & Text Normalization (`src/shared/textNormalization.ts`, `src/worker/sources/candidateValidator.ts`):**
   - Rejected social/forum embeds, listicles/numbered countdowns (including colon/hash-prefixed headlines), retail book/ISBN pages, fan wikis, `:: <Publisher>` B2B/trade press releases, video game guides/walkthroughs, and `"Watch ... Full ... Movie"` / `1080p` piracy/release bundles.
   - Protected legitimate numeric titles (`1917`, `12 Angry Men`, `2001: A Space Odyssey`), creator categories, and valid web discovery leads; exempted domain compounds (`film editing`, `film history`, `film criticism`, `film theory`) from triggering `movies` conflicts when `youtube_videos` is selected (`MCF092`).
2. **Similar-To Parsing & Multi-Reference Fixes (`src/worker/discovery/similarityEngine.ts`):**
   - Added `in\s+the\s+spirit\s+of` to lead-in extraction, normalized Unicode curly quotes/apostrophes (`Pan’s Labyrinth` -> `Pan's Labyrinth`), stripped trailing punctuation/dashes, decoupled reference resolution from target-category overrides so cross-medium works resolve cleanly, and excluded canonical/alias references from final results.
3. **Provider Resilience & Bounded Fan-Out (`src/worker/sources/providerHealth.ts`, `src/worker/sources/webSearchAdapter.ts`, `src/worker/sources/catalogSources.ts`):**
   - Added circuit-breaker cooldowns for timed-out/rate-limited web providers, `AbortController`-bounded deadline fan-out canceling slow keyless endpoints while keeping clean leads, raised Jikan timeout from `2500ms` to `4000ms`, and preserved strict `SERPER_API_KEY` last-resort behavior (`< 3` clean free leads).
4. **Honest Split Verification & Persistence (`src/shared/discoveryResults.ts`, `src/shared/types.ts`, `migrations/0003_research_candidate_verification.sql`, `src/worker/discovery/deepResearch.ts`, `src/components/ResultCard.tsx`, `src/components/DeepResearchPanel.tsx`):**
   - Split and persisted `catalogVerified` (`catalog_verified INTEGER`), `constraintsVerified` (`constraints_verified INTEGER`), `verificationStatus` (`verification_status TEXT`), and `unverifiedConstraints` (`unverified_constraints_json TEXT`), reserving `verifiedBySources: true` exclusively for `catalogVerified`. Added conservative fallback for pre-migration `NULL` rows.
5. **Superficial-Match Score Ceiling (`<= 28`) (`src/worker/discovery/contextBuilder.ts`, `modes.ts`, `similarityEngine.ts`, `deepResearch.ts`):**
   - Downstream deterministic enforcement (`enforceSuperficialScoreCeiling`) guarantees that candidates matching solely on genre, setting, or shallow incidental keywords cannot exceed `28` points total (forcing confidence `'low'`/`'insufficient'`), and positive personalization bonuses cannot inflate scores beyond this ceiling while genuine strong single-dimension premise matches (score `>= 12`) are preserved.
6. **Encrypted Per-Workspace API Keys & Keyless-First Architecture (`migrations/0004_workspace_provider_secrets.sql`, `src/worker/workspaceSecrets.ts`, `src/components/ApiKeysView.tsx`):**
   - Implemented AES-256-GCM encryption with fresh 12-byte random IVs, workspace/provider AAD binding, and `WORKSPACE_SECRETS_ENCRYPTION_KEY` (fail-closed if unset/malformed; never exposes raw secrets or returns plaintext). Added strict SSRF prevention on SearXNG URLs, same-origin/custom-header CSRF protection, and connection tests with sanitized diagnostics. Prominently framed built-in keyless open sources (Wikipedia, Wikidata, TVMaze, Jikan, Internet Archive, DuckDuckGo, Community Index, HN Algolia) as primary defaults requiring zero search API keys.
7. **Evaluator Collision Fix & Coverage Reporting (`scripts/evaluate-recommender.mjs`, `tests/fixtures/human-judgments-v1.json`, `tests/evaluator.test.ts`):**
   - Replaced title-first lookup with exact `queryId + itemKey` matching. Normalized title fallback is permitted only when unambiguous for that query; collision between identical titles across different release years (`PG003`: *The Bridge* 2011 relevance 3 vs. *The Bridge* 2018 relevance 1) resolves correctly regardless of insertion order.
   - Updated documentation to reflect exact fixture count: **65 rows** (34 unique queries, all annotated under `engineering_audit_v1` as an engineering-audited relevance evaluation set). Added rank coverage (`coverageAtRank1`, `coverageAtRank3`, `coverageAtRank5`), ambiguous match tracking, unmatched counts, and full relevance distribution reporting; P@3 and P@5 remain `null` unless all ranks being measured have applicable judgments.
8. **Repository Asset Cleanup:**
   - Moved initial prompt artifact out of `public/assets/aistudio/` into `docs/notes/session-prompt-2026-12-07.txt` to ensure Vite production client bundles (`dist/client/`) do not expose internal prompts.

### E. Offline Replay Summary on Archived Historical Runs
| Metric | `after-120` (Historical v2 -> Revised Replay) | `full-1200` (Historical v2 -> Revised Replay) |
|---|---|---|
| Integrity Pass + Empty OK | `118/120` (`98.3%`) -> **`105/120` (`87.5%`)** | `1,091/1,200` (`90.9%`) -> **`1,001/1,200` (`83.4%`)** |
| Grade Diffs (`v2->revised`) | `14` `pass->fail` (junk leakage), `1` `fail->pass` | `103` `pass->fail` (junk leakage), `13` `fail->pass` (incl. `CA047`) |
| Suspicious Junk Leakage | `14` queries flagged | `103` queries flagged |
| NIM Taxonomy | `101` valid picks, `9` evidence-gate rejected, `0` technical fail | `939` valid picks, `114` evidence-gate rejected, `18` technical fail (`15` parse, `3` timeout), `15` budget-skipped, `19` skipped-no-candidates, `21` valid-empty (`95` unlogged empty/fallback pre-refactor) |
| Human-Judged Precision (`>= 2`) | `18/26` (`0.692`), `P@3=0.917` (4 full queries), `P@5=N/A` | `37/56` (`0.661`), `P@3=0.714` (7 full queries), `P@5=N/A` |
| Calibration (on judged items) | `ECE=0.342`, `Brier=0.330` | `ECE=0.311`, `Brier=0.321` |

### F. Verification Run After Final Code Edits
- `npm run lint` (`tsc --noEmit`): passed (`0` errors).
- `npm test`: **`75 / 75`** passed across `tests/{coercion,constraints,dataset,evaluator,nim,providers,similarity,validation,apikeys}.test.ts`.
- `npm run build` (`vite build`): succeeded (`dist/client/` contains only static assets; no internal prompt notes, no `.env` or `.dev.vars`).
- Targeted localhost dev server verification: confirmed keyless `/api/discover` executes cleanly without search API keys, `/api/keys` enforces authenticated access, fail-closed master encryption behavior, SSRF blocking on SearXNG inputs, and AES-256-GCM secret masking.

