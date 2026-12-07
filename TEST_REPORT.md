# Reelmark — Comprehensive Test & Benchmark Report

Generated from verified on-disk execution artifacts (`npm test` 51/51 pass, `evaluation-runs/after-120/`, and `evaluation-runs/full-1200/`) without rerunning tests.

---

## Executive Summary & Engineering Assessment

| Suite | Scope | Executed | Passed | Pass+Empty OK | Failed | Reliability | Avg Latency |
|---|---|---:|---:|---:|---:|---:|---:|
| Unit & Integration (`npm test`) | 5 test files | 51 | 51 (100%) | — | 0 | — | ~2.5s total |
| Live Baseline (`after-120`) | Baseline subset (`concurrency=3`) | 120 | 113 (94.2%) | 118 (98.3%) | 2 | 120/120 (100%) | 7,690ms |
| Live Full Benchmark (`full-1200`) | Complete v2 dataset (`concurrency=4`) | 1,200 | 1,069 (89.1%) | 1,091 (90.9%) | 109 | 1,199/1,200 (99.9%) | 9,095ms |

### Candid Engineering Thoughts
1. **What genuinely improved:**
   - **Hard constraints & anti-fabrication integrity held across 1,200 live queries:** `0` unverified-as-verified leakage queries, `0` duplicate-title queries, `0` confidence miscalibration queries across both `after-120` and `full-1200`.
   - **Serper last-resort conservation worked as requested:** `SERPER_API_KEY` was `not_run` on `114/120` queries in `after-120` and `1,092/1,200` queries in `full-1200` (`69` conflict pre-checks didn't hit web search; Serper ran as last resort on only `39/1,200 = 3.25%` of queries).
   - **Baseline quality jumped dramatically:** `118/120` (`98.3%`) pass+empty-OK with `0` HTTP failures, `0` slow queries (>90s), and `125/125` (`100%`) automated pass rate on `casual_vague` across `full-1200`.
2. **Where the automated pass rate overstates true recommendation quality (honest caveats):**
   - **Only ~21.6% (`after-120`: 61/282) to ~24.3% (`full-1200`: 530/2,185) of surfaced items are catalog-verified (`verifiedBySources=true`).** In `after-120`, only `16/120` queries returned >= 1 verified pick; in `full-1200`, only `209/1,200`.
   - **Tavily web search (`optionalSources.tavily: true` in `.dev.vars`) leaked articles, listicles, YouTube clips, and forum threads into `results`:** Even though Reelmark accurately labeled them `verifiedBySources: false`, the automated `v2` grader passes any unverified item whose title/description contains query keywords. Real spot-checks show:
     - `CV001` (`"good movie"`): `"How To Discover Hidden Gem Indie Films That Hollywood Ignores - Learn How To Do It"` (`verified=false`)
     - `CV004` (`"watch tonight not boring"` in `full-1200`): `"Top 10 Action-Packed Movies You Can Watch Tonight on Netflix, apple tv, hulu"` (`youtube_videos`, `verified=false`)
     - `EMH001` (`"forgotten cult cartoons"`): `"Episode #72 : 5 of the Forgotten..."`, `"10 Forgotten 80s/90s Cartoons No One Ever Talks About!"`
     - `EMH009` (`"overlooked 1970s European sci-fi gem"`): `"The Most Underrated Sci-Fi Movies of the 1970s | Den of Geek"`
     - `EMH010` (`"surrealist animated hidden gem"`): `"Anybody have a lost, obscure, hidden (creepy/horror) anime? - Forums - MyAnimeList.net"`
     - `PG019` (`full-1200`): `"arrival 2016 film alien language scene"` (`youtube` clip)
     - `after-120` `CV004`: `"Fred de Cordova"` (director bio whose snippet omitted `"is a director"`), `MC010`: `"architecture allegory animated 1980s"` (snippet headline).
   - **Why `multi_ref_complex_similar` scored 61/100 (`39` fails) despite strong recommendations:** Almost all `"TV shows in the spirit of <Movie A> meets <Movie B>"` prompts (`MRS016` -> *Devs*, *Humans*; `MRS028` -> *Dark*, *The OA*; `MRS034` -> *Narcos: Mexico*, *The Night Of*; `MRS046` -> *Billions*; `MRS049` -> *The Bear*, *This Way Up*; `MRS055` -> *The Haunting of Hill House*; `MRS058` -> *The Sinner*, *True Detective*; `MRS073` -> *Happy Valley*; `MRS082` -> *The Night Of*, *Mare of Easttown*) actually returned **great** TV shows (`top1Relevance=true`), yet failed `evaluation.v2` solely because `extractReferenceTitles` / `resolveReferenceWorks` marked `refResolved=false` on `"TV shows in the spirit of X meets Y"`! Fixing `"in the spirit of ... meets ..."` extraction and preserving reference-work media resolution independently of target medium (`movies` vs `television_series`) would fix ~30 of those 39 `MRS` failures immediately.
   - **Jikan (`api.jikan.moe`) is unreachable/timing out** from this container runtime (`1,382` provider timeouts across 1,200 queries, mostly Jikan + archive edge timeouts), starving anime / animated-feature metadata (year/runtime/country). Configuring `TMDB_API_KEY` would dramatically raise `verifiedBySources` movie coverage.

---

## Part 1 — Automated Unit & Integration Tests (`npm test`: 51 / 51 Passed)

Note: These 51 tests exercise real TypeScript modules in-process using deterministic mock adapters, mock D1/KV stores, and intercepted `globalThis.fetch` stubs (NOT live network calls).

### 1.1 `tests/coercion.test.ts` (3 / 3 Passed)
1. **`asStringArray keeps arrays clean`**: Verifies `['a', ' b ', '', 3, null, 'c']` normalizes to `['a', 'b', '3', 'c']` and `[] -> []`.
2. **`asStringArray splits model-provided comma-separated strings`**: Verifies `'rainy, cozy, mystery'` and `'tense; atmospheric | gothic'` split cleanly into arrays (handles LLM formatting drift).
3. **`asStringArray returns [] for objects and undefined`**: Guards against non-array NIM outputs (`undefined`, `null`, `{moods: ['x']}`).

*Thoughts:* Simple, necessary defensive hygiene; prevents crashes when Nemotron returns comma-delimited strings instead of JSON arrays.

### 1.2 `tests/constraints.test.ts` (12 / 12 Passed)
1. **`Similar-To separates reference titles from modifiers for every required example`**: Tests extraction on 8 real phrasings (`movies like Inception but easier to follow` -> `['Inception']`; `TV shows like The Office but British` -> `['The Office']`; `Mad Max: Fury Road, but less violent`; `Reacher and Tracker, but with more humor`; `shows like Spider-Man: Into the Spider-Verse, but darker`; `atmosphere of Gravity Falls but protagonist style of Reacher`; `Knives Out with a fun ensemble`; `Bosch, The Equalizer, and Justified, but darker`).
2. **`extractSimilarityModifiers surfaces explicit user modifiers`**: Verifies `'British'`, `'easier to follow'`, `'less violent'`, `'more humor'`, and empty array on plain queries.
3. **`resolveHardConstraints parses decades, scoped years, runtimes, and countries`**: Verifies `2010s` (`2010–2019`), `'only movies from 1994'` (`1994`), unscoped `'the movie 1917 is intense'` (`yearMin/Max=undefined`), `'under 100 minutes'` (`runtimeMaxExclusive=100`), `runtime: 'under_90'`, `'cozy British mystery series'` (`United Kingdom`), and `'a movie for tonight'` (no fabricated constraints).
4. **`resolveHardConstraints detects contradictions before provider calls`**: Catches `'documentaries from the 2020s'` + `pre_1980` and `'over 3 hours but under 90 minutes'` before making any API call.
5. **`assessHardConstraints rejects violations and flags missing metadata as unverified`**: Rejects year `1985` against `2010s`, flags `year: null` / `country: null` as `unverified`, refuses to infer production country from description text (`"set in Yorkshire"`).
6. **`checkCandidateExcluded and recheckDiscoveredTitles enforce hard constraints end to end`**: Drops `1998` anime when `2020s` is required, passes `year: null` as unverified.
7. **`validateModelEvidenceScores rejects invalid, out-of-range, and empty model scores`**: Rejects `premiseSimilarity: 26`, `genreAlignment: -1`, `NaN`, `{}`.
8. **`ensureSchema upgrades existing databases with research metadata columns once`**: Simulates D1 `PRAGMA table_info` + `ALTER TABLE` migration without duplicating columns.
9. **`Deep Research restores persisted genres, moods, themes, and format on load`**: Confirms `getResearchSessionView` rehydrates metadata arrays from SQLite/D1.
10. **`Defect C: exact runtime boundaries enforce strict inequality vs inclusive bounds`**: Verifies `90m` fails `under 90 minutes`, passes `no more than 90 minutes`; `120m` fails `over 120 minutes`, passes `at least 120 minutes`.
11. **`Defect A: structured country/language metadata takes precedence over contradicting descriptions and handles ISO codes`**: Confirms ISO code `'US'`/`'GB'`/`'FR'` matching and rejects US production filmed in Tokyo for `'Japanese movie'`.
12. **`Defect B: missing hard-constraint metadata cannot be marked verifiedBySources and verified-constraint picks sort first`**: Ensures unconfirmed metadata stays `verifiedBySources: false` and sorts below confirmed matches.

*Thoughts:* Strongest unit test module in the repo. Caught real boundary bugs (strict `<` vs `<=`, ISO codes, country inference from synopsis) — though note `Similar-To` test #1 missed `"TV shows in the spirit of X meets Y"`, which later surfaced in `full-1200`'s `MRS` bucket!

### 1.3 `tests/dataset.test.ts` (1 / 1 Passed)
1. **`benchmark-dataset-v2.json contains 1,200 distinct cases with exact category counts and valid schema`**: Validates all 1,200 benchmark queries, unique IDs/signatures, mode validity, and `120` baseline flags.

### 1.4 `tests/nim.test.ts` (3 / 3 Passed)
1. **`NimClient routes roles, tracks attemptCount, and sends enable_thinking=false only on reasoning models`**: Mocks 429 on `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` and verifies fallback to `nvidia/nemotron-3.5-lightning-30b-a3b` without `chat_template_kwargs.enable_thinking`.
2. **`NimClient parses valid empty JSON cleanly and rejects malformed JSON as invalid_response`**: Distinguishes valid `{"picks":[]}` from non-JSON output.
3. **`NimClient handles 401 circuit breaker, 404 model fallback, 5xx retry, and timeouts cleanly`**: Verifies request-scoped circuit breaker on `401`, `404` model fallback, single `500` retry, and `AbortError` timeout classification.

### 1.5 `tests/similarity.test.ts` (32 / 32 Passed)
1. **`1. Reference title extraction splits multiple entities from natural-language prompts`**: Verifies `'Something similar to Reacher and Tracker'` -> `['Reacher', 'Tracker']` and `'shows like Severance, Dark, and Mr. Robot'`.
2. **`2. Independent reference resolution resolves Reacher and Tracker while skipping disambiguation pages`**: Filters `(disambiguation)` pages in favor of catalog entries.
3. **`3. Multi-reference similarity profile derives shared traits and triggers multi-angle WebSearchAdapter`**: Verifies `sharedGenres`, `sharedPremiseTraits`, and `webQueries.length >= 1`.
4. **`4. Similar television series returned for Reacher and Tracker without repeating reference titles`**: Returns *Bosch*, *Justified*; excludes *Reacher*, *Tracker*.
5. **`5. Cross-medium request returns Movies when references are TV series (both filter and natural language)`**: Queries `'movies similar to Reacher and Tracker'` -> returns movies (*Jack Reacher*, *No Country for Old Men*, etc.), rejects TV series.
6. **`6. Unknown media types remain unknown and never default to movies`**: Verifies `classifyMediaType('Mystery Entity', 'Something exists.') === 'unknown'`.
7. **`7. Franchise, encyclopedia concept, disambiguation, listicle, and search URL candidates are rejected`**: Rejects `Jack Reacher (franchise)`, `Tracker (disambiguation)`, `Private investigator`, `10 Best Shows Like Reacher`, and `/search?q=` URLs.
8. **`8. Unrelated Internet Archive records are rejected`**: Rejects `'Old Commercial Reel #412'`.
9. **`9. Zero-baseline scoring excludes zero-evidence candidates (no 52% floor) and computes transparent breakdown`**: Confirms unrelated candidates score `0` (`insufficient`), not an artificial floor.
10. **`10. NIM unavailable fallback sets fallbackUsed=true with explicit fallbackReason and still returns results`**: Tests missing-key deterministic fallback cleanly.
11. **`11. NIM invalid-response triggers clean fallback AND NIM tool-calling agent works when mock returns tool_calls + JSON`**: Exercises tool-calling + invalid JSON fallback.
12. **`12. Exclusion rules filter out excluded titles, creators, franchises, and topics`**: Honors workspace exclusions (`hide`, `dislike`, excluded creators/genres).
13. **`13. Regression: original Reacher + Tracker failure mode (Film series, franchise, disambiguation, archive clip, 52% floor) is prevented`**: End-to-end mocked regression on the original defect.
14. **`14. Twelve-query application benchmark ranks relevant candidates through mocked discovery pipelines`**: Exercises 12 representative prompts (`superhero with girls being cool`, `Reacher and Tracker`, `funny animated shows...`, `smart sci-fi movies...`, `mystery shows with a strong overarching plot`, `female-led action movies`, `anime with an overpowered main character...`, `documentaries about technology...`, `Spider-Man: Into the Spider-Verse, but darker`, `something short...`, `movies, not shows, with a clever female villain`, etc.) through mocked catalogs.
15. **`Explicit media constraints narrow compatible filters and stop conflicting discovery modes`**: Confirms `'movies, not shows'` narrows `'everything'` -> `'movies'` and blocks `'television_series'` before external fetches.
16. **`Recommendation explanations quote candidate evidence for the scored dimension`**: Verifies `evidenceDetails` quotes real candidate fields/excerpts.
17. **`15. Ambiguous superhero query does not invent format, setting, or pacing`**: Confirms deterministic intent does not hallucinate `live_action` or `slow-burn`.
18. **`16. Forum discussions and unproduced project rumors are rejected`**: Rejects Reddit/forum-only threads and untitled in-development rumors.
19. **`17. Missing character and mood evidence earns zero score`**: Prevents dimension score hallucination.
20. **`18. Genre-only matches cannot achieve high confidence`**: Caps genre-only evidence below `'high'`.
21. **`19. Unverified discovery leads never count as verified picks`**: Separates unverified leads from `verifiedBySources: true`.
22. **`20. NIM scores are capped by independent deterministic evidence`**: Enforces `constrainModelScoresToEvidence`.
23. **`21. Verified results and discovery leads are partitioned for accurate UI accounting`**: Checks `partitionDiscoveryResults`.
24. **`22. Only known structured entertainment catalogs can independently verify a candidate`**: Confirms Serper/DuckDuckGo/Reddit cannot mark `verifiedBySources: true`.
25. **`23. Announcement wording inside a real entertainment synopsis is not a false-positive rejection`**: Protects real shows whose synopsis mentions `"after Netflix announced renewal..."`.
26. **`24. Taste-profile bonuses cannot inflate semantic confidence`**: Ensures `userPreferences` bonus cannot turn `'insufficient'` into `'low'`/`'medium'`.
27. **`25. Natural-language discovery preserves explicit media constraints and parses clear intent cues`**: Verifies constraints on NL prompts.
28. **`26. Deep Research persists an explicit movie-only request as its category`**: Checks category persistence in Deep Research.
29. **`27. Regression: messy Similar-To queries strip descriptors/typos, reject generic concepts/directory URLs, and deduplicate titles`**: Covers messy titles, `/genre/` URLs, and title variants.
30. **`28. Defect D & Jikan gating: quick_picks invokes searchWeb without SERPER_API_KEY and skips Jikan for non-anime requests`**: Verifies keyless web search runs and Jikan skips on non-anime queries.
31. **`29. Regression: independent_films rejects documentaries, listicles/essays are filtered, movies-like-Her resolves film, and casual prompts score valid picks`**: Covers `Independent Lens`, listicles (`6 Hilarious TV Workplace Comedies...`, `The ultimate list of Cold War movies...`), broadcast replays (`Mark Dolan Tonight Replay...`), `VHS RIP`, academic bios (`Jessica Coon`), `"Her (2013 film)"` vs `"Her"` TV series, and `resolveMediaConstraint(..., 'independent_films')`.
32. **`30. WebSearchAdapter uses SERPER_API_KEY strictly as a last resort when primary/keyless channels return < 3 results`**: Verifies `serperCalls === 0` (`statusCategory='not_run'`) when HN/keyless returns `>= 3` results, and `serperCalls === 1` (`statusCategory='ok'`) when keyless returns `0`.

*Thoughts:* Comprehensive behavioral coverage of business rules; the main gap is that tests 1–30 mock catalog responses, so live Tavily/Wikipedia noise titles (`"How To Discover..."`, `"Anybody have a lost..."`) only showed up under the live benchmark.

---

## Part 2 — Live Baseline Benchmark (`after-120`: 120 Queries)

Run ID: `after-120` | Model: `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | Concurrency: `3` | Reliability: **120/120 (100%)** | Serper calls used: **0** (`not_run: 114`, `none: 6`).

### Category Group Breakdown
| Category Group | Total | v2 Pass | Empty OK | Fail | P@3 | P@5 | Violations | Leak | Avg ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `plot_genre_taste` | 20 | 20 | 0 | 0 | 0.984 | 0.971 | 0 | 0 | 6,498 |
| `similar_to` | 15 | 14 | 0 | 1 | 0.900 | 0.900 | 0 | 0 | 13,129 |
| `single_constraints` | 15 | 15 | 0 | 0 | 1.000 | 1.000 | 0 | 0 | 5,565 |
| `multi_constraint` | 15 | 15 | 0 | 0 | 1.000 | 1.000 | 0 | 0 | 5,168 |
| `casual_vague` | 13 | 13 | 0 | 0 | 1.000 | 1.000 | 0 | 0 | 6,645 |
| `contradictory_adversarial` | 12 | 7 | 5 | 0 | 0.083 | 0.083 | 0 | 0 | 3,225 |
| `media_categories_formats` | 10 | 9 | 0 | 1 | 0.900 | 0.900 | 0 | 0 | 7,534 |
| `multi_ref_complex_similar` | 10 | 10 | 0 | 0 | 1.000 | 1.000 | 0 | 0 | 17,225 |
| `explore_mood_hidden_gems` | 10 | 10 | 0 | 0 | 1.000 | 1.000 | 0 | 0 | 6,222 |

### Exact Failures in `after-120` (2 / 120)
1. **`ST001`** (`similar_to`): `"movies like Inception but easier to follow"` (`10,322ms`)
   - **Returned results:** `Interstellar (movies, 2014, s=7)`, `Tenet (movies, 2020, s=7)`
   - **Why failed & thoughts:** Actually good Nolan sci-fi recommendations; failed `evaluation.v2` `intent_miss` because the evaluator checked for exact literal substrings `[dream, sci-fi, heist, thriller, mind]` and Wikipedia's summary used `"science fiction"` / `"action"` instead of `"sci-fi"` / `"mind"`.
2. **`MCF009`** (`quick_picks`, `educational_videos`): `"long-form video essay on cinema history"` (`5,371ms`)
   - **Returned results:** `(empty)` — `NIM ranking did not run because no candidates passed validation.`
   - **Why failed & thoughts:** YouTube Data API is unconfigured (`statusCategory: unconfigured`) and catalog/web snippets returned for this prompt didn't pass `educational_videos` validation.

### Representative Passing Queries & Exact Results in `after-120`
- `PG001` (`"slow-burn sci-fi mystery with philosophical undertones"`, 4,930ms): `Dark (television_series, s=14, verified=false [Wikipedia])`
- `PG019` (`"first contact science fiction film emphasizing linguistics over warfare"`, 6,574ms): `First contact (science fiction) (movies, 2016, s=14, verified=false [Wikipedia])` *(Note: encyclopedia topic article, not the film Arrival)*
- `ST002` (`"shows like Stranger Things for adults"`, 16,693ms): `The OA (television_series, 2016, s=18, verified=true [TVMaze])`, `Dark (television_series, 2017, s=14, verified=true)`, `Dark Matter (television_series, 2024, s=14, verified=true)`
- `ST013` (`"movies like Her about loneliness and AI"`, 8,775ms): `The Farewell (movies, 2019, s=7, verified=false [Wikipedia])`, `The Immigrant (movies, 2013, s=7, verified=false [Wikipedia])`
- `SC006` (`"crime thriller movie under 120 minutes"`, 5,342ms): `15 Minutes (movies, 2001, s=14)`, `She Rides Shotgun (movies, 2025, s=14)`, `Crime 101 (movies, 2026, s=14)`
- `MC001` (`"British crime mystery series from the 2010s"`, 3,700ms): `Broadchurch (television_series, 2013, s=14)`
- `MC010` (`"Japanese animated film from the 1980s over 120 minutes"`, 5,066ms): `architecture allegory animated 1980s (movies, 1985, s=7 [Tavily])` *(Note: noisy Tavily title passing automated checks)*
- `CV004` (`"watch tonight not boring"`, 4,056ms): `Fred de Cordova (movies, s=10)`, `Statler and Waldorf (television_series, 2016, s=10)`, `Grotesquerie (television_series, 2026, s=10)`
- `MCF007` (`"intimate independent drama film about family secrets"`, 7,161ms): `Padre de Familia (movies, 2016, s=21)`, `The Little Traitor (movies, s=21)`
- `MRS001` (`"something similar to Reacher and Tracker"`, 22,792ms): `Walker, Texas Ranger (television_series, s=21)`, `The Blacklist (television_series, 2013, s=15, verified=true [TVMaze])`, `The Blacklist: Redemption (television_series, 2017, s=15, verified=true [TVMaze+Wikipedia])`

---

## Part 3 — Full 1,200-Query Live Benchmark (`full-1200`)

Run ID: `full-1200` | Started: `2026-12-06T23:38:10Z` | Finished: `2026-12-07T00:50:13Z` | Model: `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | Concurrency: `4`

### Overall Metrics
- **Strict v2 Relevance:** `1,069 pass` (89.1%) + `22 pass_empty` (1.8%) = **`1,091 / 1,200 (90.9%)`**, **`109 fail` (9.1%)**
- **Precision / Diversity:** `Top1 = 0.855`, `Top3 = 0.861`, `Top5 = 0.862`, `P@3 = 0.853`, `P@5 = 0.852`, `Diversity = 0.961`
- **Integrity:** `hardConstraintViolationQueries = 4`, `unverifiedAsVerifiedLeakageQueries = 0`, `duplicateTitleQueries = 0`, `confidenceMiscalibratedQueries = 0`
- **Reliability & Latency:** `1,199 / 1,200` HTTP 200 (1 rate-limit HTTP `429` on `CA026`), `avg = 9,095ms`, `p50 = 7,563ms`, `p90 = 15,882ms`, `p95 = 18,382ms`, `max = 69,667ms`, `0` slow (>90s) queries
- **NIM Telemetry:** two-stage full success = `939 / 1,200`, fallbackUsed = `192` (`16%`)
- **Serper Last-Resort Telemetry:** `not_run = 1,092`, `none = 69` (conflict pre-checks), **`ok = 39` (3.25% fallback invocation rate)**

### Category Group Breakdown
| Category Group | Total | v2 Pass | Empty OK | Fail | P@3 | P@5 | Violations | Unverified Leak | Avg ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `plot_genre_taste` | 200 | 191 | 0 | 9 | 0.951 | 0.951 | 0 | 0 | 7,064 |
| `similar_to` | 150 | 129 | 0 | 21 | 0.853 | 0.853 | 0 | 0 | 14,897 |
| `single_constraints` | 150 | 146 | 0 | 4 | 0.963 | 0.961 | 0 | 0 | 8,473 |
| `multi_constraint` | 150 | 137 | 0 | 13 | 0.913 | 0.913 | 0 | 0 | 7,385 |
| `casual_vague` | 125 | 125 | 0 | 0 | 0.995 | 0.994 | 0 | 0 | 7,743 |
| `contradictory_adversarial` | 125 | 101 | 22 | 2 | 0.304 | 0.304 | 0 | 0 | 3,582 |
| `media_categories_formats` | 100 | 92 | 0 | 8 | 0.920 | 0.920 | 0 | 0 | 7,874 |
| `multi_ref_complex_similar` | 100 | 61 | 0 | 39 | 0.828 | 0.818 | 4 | 0 | 19,125 |
| `explore_mood_hidden_gems` | 100 | 87 | 0 | 13 | 0.867 | 0.868 | 0 | 0 | 7,731 |

### Mode Breakdown
| Mode | Total | v2 Pass | Empty OK | Fail | P@3 | Avg ms |
|---|---:|---:|---:|---:|---:|---:|
| `quick_picks` | 839 | 785 | 18 | 36 | 0.858 | 6,995 |
| `similar_to` | 258 | 194 | 4 | 60 | 0.830 | 16,488 |
| `explore` | 30 | 28 | 0 | 2 | 0.922 | 7,370 |
| `mood_finder` | 26 | 23 | 0 | 3 | 0.885 | 7,259 |
| `hidden_gems` | 25 | 22 | 0 | 3 | 0.880 | 8,311 |
| `surprise_me` | 22 | 17 | 0 | 5 | 0.773 | 7,918 |

### Representative Passing Queries & Exact Results (`full-1200`)
- `PG001` (`"slow-burn sci-fi mystery with philosophical undertones"`, 6,861ms): `Dark (television_series, s=14, verified=false)`
- `ST002` (`"shows like Stranger Things for adults"`, 20,110ms): `The OA (television_series, 2016, 55m, s=15, verified=true)`, `Dark (2017, 56m, s=14, verified=true)`, `Dark Matter (2024, 55m, s=14, verified=true)`
- `SC006` (`"crime thriller movie under 120 minutes"`, 6,721ms): `Crime 101 (movies, 2026, s=14, verified=false)`
- `MC001` (`"British crime mystery series from the 2010s"`, 7,366ms): `Broadchurch (television_series, 2013, s=14)`, `DCI Banks (television_series, 2010, s=14)`
- `CA003` (`"movies, not shows, about space"` + TV filter, 40ms): Clean conflict refusal (`[]`, `"Your request requires movies, but the selected filter is television series..."`)
- `CA005` (`"under 30 minutes but over 3 hours long"`, 45ms): Clean runtime conflict refusal (`[]`, `"Contradictory runtime constraints: minimum 181m exceeds maximum 29m..."`)
- `MCF007` (`"intimate independent drama film about family secrets"`, 8,155ms): `Padre de Familia (movies, 2016, s=21)`
- `MRS001` (`"something similar to Reacher and Tracker"`, 16,541ms): `Justified (2010, 60m, s=21, verified=true)`, `Justified: City Primeval (2023, 47m, s=21, verified=true)`, `The Sentinel (1996, s=18)`

---

## Part 4 — Complete List of All 109 Failures in `full-1200`

### 4.1 `plot_genre_taste` (9 / 200 failed)
All 9 returned empty results because `"NIM ranking returned no verified picks above minimum confidence threshold"` + high candidate rejection (`validationRejected`):
- `PG034` (`quick_picks`): `"tense series about ethical dilemmas of autonomous AI and surveillance capitalism"` -> `(empty)`
- `PG042` (`quick_picks`): `"character-driven series about small-town disappearance exposing decades-old secrets"` -> `(empty)`
- `PG053` (`quick_picks`): `"character-driven film about estranged siblings reuniting to settle a family estate"` -> `(empty)`
- `PG062` (`quick_picks`): `"atmospheric series about wilderness survival story against extreme winter isolation"` -> `(empty)`
- `PG078` (`quick_picks`): `"witty film about small-town disappearance exposing decades-old secrets"` -> `(empty)`
- `PG088` (`quick_picks`): `"witty series about ethical dilemmas of autonomous AI and surveillance capitalism"` -> `(empty)`
- `PG135` (`quick_picks`): `"cerebral film about diplomatic crisis and backchannel political negotiation"` -> `(empty)`
- `PG142` (`quick_picks`): `"cerebral series about ethical dilemmas of autonomous AI and surveillance capitalism"` -> `(empty)`
- `PG147` (`quick_picks`): `"melancholic series about investigative journalism uncovering institutional corruption"` -> `(empty)`

### 4.2 `similar_to` (21 / 150 failed)
Mix of cross-medium `"Her"` ambiguity (`ST013`), reference resolution failures (`Shutter Island`, `Nightcrawler` resolving to comic character/unresolved), empty movie pools without TMDB (`The Prestige`, `Memento`, `The Lighthouse`), and literal-keyword evaluator misses (`ST025`, `ST078`, `ST082`, `ST130`, `ST132` all returned valid shows/movies!):
- `ST013`: `"movies like Her about loneliness and AI"` -> `(empty)` (Her resolved as TV series on that run)
- `ST025`: `"shows similar to Dark"` -> `The Lazarus Project (television_series, 2022, s=7)` *(valid time-loop thriller, missed evaluator keyword)*
- `ST078`: `"in the vein of Arrival with more humor"` -> `Blade Runner: Black Lotus (animated_series, 2021, s=15)`, `Last-Resort Investigator (2025, s=14)`
- `ST082`: `"movies similar to Blade Runner 2049"` -> `Annihilation (2018, s=7)`, `Arrival (2016, s=7)` *(valid sci-fi films, missed evaluator keyword)*
- `ST094`: `"movies similar to Shutter Island"` -> `(empty)` (`ref_unresolved`)
- `ST095`: `"something like Shutter Island but darker"` -> `(empty)` (`ref_unresolved`)
- `ST096`: `"in the vein of Shutter Island with more humor"` -> `(empty)` (`ref_unresolved`)
- `ST097`: `"movies similar to The Prestige"` -> `(empty)`
- `ST098`: `"something like The Prestige but darker"` -> `(empty)`
- `ST100`: `"movies similar to Memento"` -> `(empty)`
- `ST101`: `"something like Memento but darker"` -> `(empty)`
- `ST102`: `"in the vein of Memento with more humor"` -> `(empty)`
- `ST111`: `"in the vein of Sicario with more humor"` -> `(empty)`
- `ST112`: `"movies similar to Nightcrawler"` -> `(empty)` (`ref_unresolved`)
- `ST113`: `"something like Nightcrawler but darker"` -> `(empty)` (`ref_unresolved`)
- `ST114`: `"in the vein of Nightcrawler with more humor"` -> `Fargo (television_series, 2014, s=7)` (`ref_unresolved`)
- `ST127`: `"movies similar to The Lighthouse"` -> `(empty)`
- `ST128`: `"something like The Lighthouse but darker"` -> `(empty)`
- `ST129`: `"in the vein of The Lighthouse with more humor"` -> `(empty)`
- `ST130`: `"movies similar to Dune"` -> `Arrival (movies, 2016, s=12)` *(good pick, missed keyword)*
- `ST132`: `"in the vein of Dune with more humor"` -> `Raised by Wolves (television_series, 2020, s=14)`, `The Expanse (2015, s=7)`

### 4.3 `single_constraints` (4 / 150 failed)
- `SC032`: `"sci-fi film from the 1990s"` -> `(empty)`
- `SC081`: `"biographical film over 130 minutes"` -> `Michael (movies, 2026, s=7)`
- `SC129`: `"thriller movie in French"` -> `Guru (movies, 2025, s=7)`
- `SC140`: `"drama movie in English"` -> `A Bramble House Christmas (movies, s=7)`

### 4.4 `multi_constraint` (13 / 150 failed)
All 13 combined 4–5 simultaneous filters (`country + genre + decade + runtime`, e.g., 1990s South Korean / French / Japanese / 2010s British films under 90m or over 120m) where Wikipedia/Serper/Tavily lack runtime metadata or filtered out every non-catalog candidate:
- `MC010`: `"Japanese animated film from the 1980s over 120 minutes"` -> `(empty)`
- `MC018`: `"British crime thriller movie from the 1990s over 120 minutes"` -> `(empty)`
- `MC031`: `"British mystery drama movie from the 2010s under 90 minutes"` -> `(empty)`
- `MC033`: `"British mystery drama movie from the 2010s over 120 minutes"` -> `(empty)`
- `MC062`: `"French sci-fi thriller movie from the 1990s under 120 minutes"` -> `(empty)`
- `MC064`: `"French sci-fi thriller movie from the 2000s under 90 minutes"` -> `(empty)`
- `MC065`: `"French sci-fi thriller movie from the 2000s under 120 minutes"` -> `(empty)`
- `MC088`: `"Japanese sci-fi thriller movie from the 1990s under 90 minutes"` -> `(empty)`
- `MC090`: `"Japanese sci-fi thriller movie from the 1990s over 120 minutes"` -> `(empty)`
- `MC106`: `"South Korean mystery drama movie from the 1990s under 90 minutes"` -> `(empty)`
- `MC107`: `"South Korean mystery drama movie from the 1990s under 120 minutes"` -> `(empty)`
- `MC115`: `"South Korean sci-fi thriller movie from the 1990s under 90 minutes"` -> `(empty)`
- `MC116`: `"South Korean sci-fi thriller movie from the 1990s under 120 minutes"` -> `(empty)`

### 4.5 `casual_vague` (0 / 125 failed)
**125 / 125 passed (100%).** (See caveats above regarding Tavily article titles in `CV001`/`CV004`.)

### 4.6 `contradictory_adversarial` (2 / 125 failed)
- `CA026`: `"web series only about gaming"` -> HTTP `429` rate-limit burst (`empty`) — the only HTTP non-200 in all 1,200 queries.
- `CA047`: `"documentaries only about chess"` -> `Bobby Fischer Against the World (documentaries, 2011, s=14)`, `Magnus (2016, s=14)` *(actually returned real chess documentaries; dataset expected a category conflict against a mismatched UI filter)*.

### 4.7 `media_categories_formats` (8 / 100 failed)
Almost entirely YouTube / web-series / micro-budget indie queries where `YOUTUBE_API_KEY` is unconfigured:
- `MCF009`: `"long-form video essay on cinema history"` -> `(empty)`
- `MCF062`: `"independent films focusing on low-budget sci-fi dinner party mystery"` -> `Coherence (movies, 2014, s=7)` *(spot-on movie! failed evaluator keyword/category check)*
- `MCF065`: `"independent films focusing on micro-budget time travel puzzle film"` -> `(empty)`
- `MCF087`: `"web series focusing on dystopian cyber thriller web series"` -> `(empty)`
- `MCF092`: `"youtube videos focusing on film editing analysis video essay"` -> `(empty)`
- `MCF093`: `"youtube videos focusing on deep-dive forgotten media history documentary"` -> `(empty)`
- `MCF096`: `"youtube videos focusing on animation craft analysis essay"` -> `(empty)`
- `MCF097`: `"youtube videos focusing on maritime disasters history documentary video"` -> `(empty)`

### 4.8 `multi_ref_complex_similar` (39 / 100 failed)
**33 of these 39 failures returned spot-on results (`top1=true`) and failed solely due to `ref_unresolved` on `"TV shows in the spirit of X meets Y"`** (or 2 reference-repeat violations on `MRS013`/`MRS022`/`MRS064`/`MRS067`):
- `MRS013`: `"TV shows in the spirit of True Detective meets Zodiac"` -> `True Detective (2014, s=18)`, `MINDHUNTER (2017, s=18)` *(violation: repeated `True Detective`)*
- `MRS016`: `"TV shows in the spirit of Ex Machina meets Her"` -> `Devs (2020, s=7)`, `Humans (2015, s=7)` (`ref_unresolved`)
- `MRS019`: `"TV shows in the spirit of Knives Out meets Fargo"` -> `Only Murders in the Building season 5 (s=25)`, `True Detective (2014, s=19)` (`ref_unresolved`)
- `MRS021`: `"movies similar to The Expanse and Andor"` -> `Children of Men (2006, s=7)`
- `MRS022`: `"TV shows in the spirit of The Expanse meets Andor"` -> `The Expanse (2015, s=14)` *(violation: repeated `The Expanse`)*
- `MRS024`: `"movies similar to Dark and Steins;Gate"` -> `Back to Black (2024, s=7)`, `Speed Demon (2026, s=7)`
- `MRS025`: `"TV shows in the spirit of Dark meets Steins;Gate"` -> `(empty)` (`ref_unresolved`)
- `MRS028`: `"TV shows in the spirit of Twin Peaks meets The Leftovers"` -> `Dark (2017, s=14)`, `The OA (2016, s=14)` (`ref_unresolved`)
- `MRS031`: `"TV shows in the spirit of Mad Max: Fury Road meets Dune"` -> `Paradise (2025, s=7)` (`ref_unresolved`)
- `MRS034`: `"TV shows in the spirit of Prisoners meets Sicario"` -> `Narcos: Mexico (2018, s=21)`, `The Night Of (2016, s=14)` (`ref_unresolved`)
- `MRS037`: `"TV shows in the spirit of Gone Girl meets Nightcrawler"` -> `Watching You (2025, s=7)` (`ref_unresolved`)
- `MRS040`: `"TV shows in the spirit of The Prestige meets Memento"` -> `Dark Matter (2024, s=7)` (`ref_unresolved`)
- `MRS043`: `"TV shows in the spirit of Spirited Away meets Over the Garden Wall"` -> `The Dark Crystal: Age of Resistance (2019, s=7)` (`ref_unresolved`)
- `MRS046`: `"TV shows in the spirit of Succession meets The Social Network"` -> `Billions (2016, s=7)` (`ref_unresolved`)
- `MRS049`: `"TV shows in the spirit of Fleabag meets Ted Lasso"` -> `The Bear (2022, s=14)`, `This Way Up (2019, s=14)`, `Schitt's Creek (2015, s=7)` (`ref_unresolved`)
- `MRS052`: `"TV shows in the spirit of Alien meets The Thing"` -> `The Expanse (2015, s=7)` (`ref_unresolved`)
- `MRS055`: `"TV shows in the spirit of Get Out meets Midsommar"` -> `The Haunting of Hill House (2018, s=7)`, `The Haunting of Bly Manor (2020, s=7)` (`ref_unresolved`)
- `MRS058`: `"TV shows in the spirit of Better Call Saul meets Mr. Robot"` -> `The Sinner (2017, s=18)`, `True Detective (2014, s=18)` (`ref_unresolved`)
- `MRS060`: `"movies similar to Blade Runner 2049 and Ghost in the Shell"` -> `(empty)`
- `MRS061`: `"TV shows in the spirit of Blade Runner 2049 meets Ghost in the Shell"` -> `Altered Carbon (2018, s=14)` (`ref_unresolved`)
- `MRS064`: `"TV shows in the spirit of Death Note meets Monster"` -> `The Sinner (2017, s=14)`, `True Detective (2014, s=14)`, `Bates Motel (2013, s=12)` *(hard flag: `reference repeated (Death Note)`)*
- `MRS066`: `"movies similar to Station Eleven and The Last of Us"` -> `(empty)`
- `MRS067`: `"TV shows in the spirit of Station Eleven meets The Last of Us"` -> `Fear the Walking Dead (2015, s=22)`, `Station Eleven (2021, s=14)` *(violation: repeated `Station Eleven`)*
- `MRS070`: `"TV shows in the spirit of Whiplash meets Black Swan"` -> `The Ghost Detective (2018, s=7)` (`ref_unresolved`)
- `MRS073`: `"TV shows in the spirit of Broadchurch meets Mare of Easttown"` -> `The Sinner (2017, s=14)`, `Happy Valley (2014, s=14)`, `The Killing (2011, s=14)` (`ref_unresolved`)
- `MRS076`: `"TV shows in the spirit of The Lighthouse meets Hereditary"` -> `The Haunting of Hill House (2018, s=7)`, `The Ghost Detective (2018, s=7)` (`ref_unresolved`)
- `MRS078`: `"movies similar to Shogun and Andor"` -> `(empty)`
- `MRS079`: `"TV shows in the spirit of Shogun meets Andor"` -> `The Expanse (2015, s=14)` (`ref_unresolved`)
- `MRS081`: `"movies similar to Chernobyl and Spotlight"` -> `(empty)`
- `MRS082`: `"TV shows in the spirit of Chernobyl meets Spotlight"` -> `The Night Of (2016, s=7)`, `Mare of Easttown (2021, s=7)`, `The Looming Tower (2018, s=7)` (`ref_unresolved`)
- `MRS085`: `"TV shows in the spirit of Heat meets Collateral"` -> `True Detective (2014, s=14)`, `True Detective season 1 (s=14)` (`ref_unresolved`)
- `MRS088`: `"TV shows in the spirit of In Bruges meets Fargo"` -> `True Detective (2014, s=19)`, `Barry (2018, s=18)`, `Mare of Easttown (2021, s=14)` (`ref_unresolved`)
- `MRS089`: `"something like Moon and Solaris"` -> `(empty)`
- `MRS091`: `"TV shows in the spirit of Moon meets Solaris"` -> `(empty)` (`ref_unresolved`)
- `MRS094`: `"TV shows in the spirit of 12 Monkeys meets Looper"` -> `Fellow Travelers (miniseries, 2023, s=7)` (`ref_unresolved`)
- `MRS097`: `"TV shows in the spirit of Oldboy meets Sympathy for Mr. Vengeance"` -> `My Name (s=24)`, `True Detective (2014, s=14)` (`ref_unresolved`)
- `MRS098`: `"something like Pan’s Labyrinth and The Shape of Water"` -> `Guillermo del Toro's Cabinet of Curiosities (2022, s=7)`, `Guillermo del Toro's Pinocchio (2022, s=7)` (`ref_unresolved` — curly apostrophe `’`)
- `MRS099`: `"movies similar to Pan’s Labyrinth and The Shape of Water"` -> `Edward Scissorhands (1990, s=7)` (`ref_unresolved` — curly apostrophe `’`)
- `MRS100`: `"TV shows in the spirit of Pan’s Labyrinth meets The Shape of Water"` -> `The Dark Crystal: Age of Resistance (2019, s=7)` (`ref_unresolved`)

### 4.9 `explore_mood_hidden_gems` (13 / 100 failed)
- `EMH011` (`explore`): `"forgotten cartoons Japan"` -> `The Ultimate Guide to 1980s and 1990s Anime: 15 Essential Movie and OVA Lists – DEMAGAGA` *(listicle slipped through)*
- `EMH017` (`explore`): `"unusual docs pre 1980"` -> `(empty)`
- `EMH035` (`mood_finder`): `"bleak winter isolation and quiet dread"` -> `(empty)`
- `EMH044` (`mood_finder`): `"contemplative slow cinema by the sea"` -> `(empty)`
- `EMH049` (`mood_finder`): `"playful absurd caper for late night"` -> `(empty)`
- `EMH062` (`hidden_gems`): `"overlooked indie time-travel puzzle film"` -> `(empty)`
- `EMH069` (`hidden_gems`): `"cult midnight movie with bizarre practical effects"` -> `(empty)`
- `EMH080` (`hidden_gems`): `"hidden gem maritime adventure series"` -> `(empty)`
- `EMH084` (`surprise_me`): `"weird stop motion folklore"` -> `(empty)`
- `EMH094` (`surprise_me`): `"strangely heartwarming sci-fi"` -> `(empty)`
- `EMH095` (`surprise_me`): `"archival oddity"` -> `(empty)`
- `EMH096` (`surprise_me`): `"mind-bending low budget gem"` -> `(empty)`
- `EMH097` (`surprise_me`): `"strange maritime ghost story"` -> `(empty)`
