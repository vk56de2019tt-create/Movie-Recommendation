# Reelmark Recommender — Automated Evaluation Summary

> **Historical Note:** The `110`-query snapshot below documents the **December 5, 2026** pre-v2 evaluation run against commit `38409cd`. See the **Post-Audit Update (December 7, 2026)** section at the bottom for the subsequent `1,200`-query audit (`TEST_REPORT.md`), offline replay under the v3 evaluator, recommendation rubric (`2026-12-07.v1`), and `67/67` automated tests.

**Historical Run Date:** December 5, 2026
**Environment:** Cloudflare Worker (Vite dev), NVIDIA NIM configured (analysis: `nvidia/nemotron-3.5-lightning-30b-a3b`, ranking: `z-ai/glm-5.3-flash`), Serper configured and live (key held server-side in `.dev.vars`, never committed); TMDB/YouTube/Brave/Tavily/SearXNG unset. Free keyless providers (Wikipedia, Wikisource/MediaWiki, TVMaze, Jikan, Internet Archive, HN Algolia, DuckDuckGo, Reddit) are now the **primary** web-search path; keyed providers are only consulted when free results are insufficient (`not_run` status otherwise).
**Queries executed:** 110 (30 specific, 25 similar-to, 25 casual, 25 edge cases, 5 explore presets)
**Concurrency:** 3, batched 15/workspace
**Command:** `npm run eval` (harness: `scripts/evaluate-recommender.mjs`); raw output is written to `eval_results.json` / `eval_report.md` (gitignored, not committed).

---

## Results at a glance (this change vs. baseline at `38409cd`)

| Dimension | Baseline (before) | After (2026-12-05, run 1) | After (2026-12-05, run 2 / final) |
|-----------|-------------------|---------------------------|-----------------------------------|
| Relevance pass | 41/110 (37%) (+14 acceptable empty) | 80/110 (73%) (+13) | 79/110 (72%) (+14) |
| Response strength pass | 43/110 (39%) | 81/110 (74%) | 80/110 (73%) |
| Reliability | 110/110 | 110/110 | 110/110 |
| NIM full two-stage success | 18/110 (16%) | 67/110 (61%) | 63/110 (57%) |
| NIM fallback used | 90 | 37 | 41 |
| Empty results | 67 (51 unexpected) | 29 (14 unexpected) | 30 (14 unexpected) |
| Avg latency | 9.5 s | 33.0 s | 32.9 s |
| Hard NIM 429 errors | 32 queries | ~0 (role-routed models, fail-fast + per-model fallback) | ~0 |

Raw per-query artifacts: `eval_results.json`, `eval_report.md` (regenerate with `npm run eval`; both are gitignored).

## Results by bucket (final run)

| Bucket | Queries | Relevance pass | Acceptable empty | Relevance fail | Strength pass | Empty | Avg latency |
|--------|---------|----------------|------------------|----------------|---------------|-------|-------------|
| specific | 30 | 28 | 0 | 2 | 28 | 2 | 31.7 s |
| similar | 25 | 20 | 0 | 5 | 21 | 4 | 36.1 s |
| casual | 25 | 17 | 0 | 8 | 18 | 7 | 36.6 s |
| edge | 25 | 9 | 14 | 2 | 8 | 17 | 27.2 s |
| explore | 5 | 5 | 0 | 0 | 5 | 0 | 35.1 s |

## What changed (implementation highlights)

1. **Hard constraints enforced, not just advisory.** `resolveHardConstraints` turns explicit filters and query language into typed constraints (release years/decades, runtime bounds with the documented tolerances: `short_under_30`→≤35m, `under_90`→≤95m, `under_120`→≤125m, `feature_120_plus`→≥110m, country, language, format). Contradictions (e.g. "under 30 minutes but over 3 hours long", year-range inversions) are rejected before any provider call. Candidates missing metadata are labeled *unverified* (never silently treated as matches) and every surfaced hard constraint violation removes the candidate — at selection time, NIM-pick time, and again in a final `recheckDiscoveredTitles` pass.
2. **Similar-To fixed.** `extractReferenceTitles` now strips modifiers (`but easier to follow`, `with more humor`, `for adults`, `season N`, starring/set-in clauses), preserves quoted/compound titles (`Mad Max: Fury Road`), splits multi-references, and reports modifiers separately (`profile.modifiers`). References never appear in results (normalized-title + prefix matching). Unresolvable references are surfaced in the editorial note instead of silently dropped.
3. **NIM reliability.** Role-based model routing through NVIDIA NIM (analysis: nemotron-lightning; ranking: GLM-5.3-flash; deep research: GLM then Kimi-K3-pro; verification: Inkling-2-small). No retry on 429/401/403; single bounded retry for transient 5xx; per-role request-scoped circuit breaker; per-model fallback; separate `analysisStageSuccess` / `rankingStageSuccess` / `*StatusCategory` diagnostics; valid-empty-pick responses are distinguished from malformed ones. All AI stages run through NIM only.
4. **Evidence provenance & honesty.** Every positive score dimension must carry an exact excerpt with `provider`, `field`, `sourceUrl`. Scores without locatable evidence are zeroed; NIM scores are capped by deterministic evidence (never exceed it); invalid/duplicate/out-of-range NIM picks are rejected; deterministic floor accepts evidence-backed low-confidence candidates (previously everything scored <14 was dropped, which caused mass empty results).
5. **Web providers: free-first.** Keyless endpoints (DDG, Reddit, HN Algolia) run first; keyed Serper is consulted only when free results are insufficient (otherwise marked `not_run`), per the request to prefer free keyless services. Serper verified live (HTTP 200, ~1.1–1.4 s) and remains available as a keyless-gap filler. Public anti-bot 202/403/503s are classified as `unreachable` (not `unauthorized`). All providers have explicit timeouts. Only successes/empty responses are cached.
6. **Deep Research metadata persistence.** New migration `0002_research_candidate_metadata.sql` (`genres_json`, `moods_json`, `themes_json`, `format`); `ensureSchema` adds the columns to pre-existing databases via `PRAGMA table_info` + `ALTER TABLE` (verified live on the local D1). Stage 4/5 rehydrate candidates from the database instead of rebuilding them with empty arrays; `ResearchCandidateView` now carries genres/moods/themes/format.
7. **Serper key:** stored only in `.dev.vars` (gitignored); nothing committed. `.env.example` documents the name only. `SERPER_API_KEY` live-checked against `https://google.serper.dev/search`.

## Verification

- `npm test` — 40/40 pass (28 existing + 12 new: constraint resolution/enforcement, Similar-To modifier separation, model-score validation, metadata migration round-trip, NIM coercion helpers).
- `npm run lint` (tsc --noEmit) — clean.
- `npm run build` — succeeds.
- Deep Research verified live: start → stages 1–5 complete; candidates carry genres/moods/themes/format back through load/save (IA candidates legitimately carry empty genres — IA provides none).
- Similar-To verified live: “shows like The Office but British” → resolves `The Office`, modifier `British`, returns British mockumentaries, reference excluded. “movies like Inception but easier to follow” → resolves `Inception`, modifier `easier to follow`.

## Remaining known issues (honest list)

- **Latency regression (9.5s → ~33s avg).** NIM models (especially GLM ranking) are slow on this account. Reliability still passes (110/110; no query > 60s), but interactive latency is noticeably worse. Mitigations applied: per-role models, no 429 retries, circuit breaker; further gains need faster models or speculative NIM capacity.
- **Pool starvation for typo/vague/celebrity-name/similar-to queries** (C01, C06, C07, C09, C12, C15, C22, T01, T04, T13, T15, T18): Wikipedia/TVMaze often return zero usable candidates (biographies filtered, listicles filtered, TVMaze flaky). Results depend on Serper coverage and phrase luck; empty result when only listicles are available is the honest outcome. TMDB (not configured) would materially improve this.
- **15 intent-term misses** where results return but don't match expected terms (e.g., E18 “a 10-hour movie”, C24 “so bad it’s good”, S15).
- **TVMaze/Jikan remain intermittently unreachable** (Jikan ~30% timeout rate at 6 s budget) — contributes to sparse pools for anime/TV.
- Serper free-tier rate limits may throttle heavy eval runs (the 110-query run used Serper opportunistically).
- Deep Research with IA-sourced candidates has no genre metadata upstream; format shows `unknown` for non-catalog sources.
- NIM analysis quality varies run-to-run; two consecutive full evals differ by ±1–2 relevance passes.

## Follow-ups (out of scope for this change)

- Configure TMDB (and optionally YouTube) keys to fix celebrity-name and filmography queries.
- Raise TVMaze/Jikan timeouts or move to a queued job model for deep research.
- Consider a cheaper ranking model or two-stage (Nemotron shortlist → GLM tie-break) to recover latency.

---

## Post-Audit Update (December 7, 2026)

- **Full 1,200-Query Benchmark & Forensic Addendum:** Detailed findings and per-bucket breakdowns for the 120-query baseline (`after-120`) and 1,200-query run (`full-1200`) live in [`TEST_REPORT.md`](./TEST_REPORT.md).
- **Revised v3 Evaluator & Offline Replay:** Rebuilt `scripts/evaluate-recommender.mjs` with zero-network `--replay`, explicit separation between `automatedIntegrity`, `lexicalDiagnostics` (`N/A` on empty terms), and `humanJudgedRelevance` (`tests/fixtures/human-judgments-v1.json`, exactly 65 stratified pairs across 34 queries, annotated by `engineering_audit_v1` as an engineering-audited relevance evaluation set). Fixed lookup collisions so exact `queryId + itemKey` matches take precedence over titles (*The Bridge* 2011 rel=3 vs. 2018 rel=1), reported rank coverage (coverage at ranks 1, 3, 5), unmatched counts, and relevance distributions, with P@3 and P@5 remaining `null` unless all ranks being measured have applicable judgments. Offline replay surfaced `103` previously masked non-title junk leakages in `full-1200` (`14` in `after-120`), revised integrity pass+empty to `105/120` (`87.5%`) and `1,001/1,200` (`83.4%`), fixed the `CA047` false-conflict oracle, and separated `114` NIM evidence-gate rejections from `18` actual technical failures.
- **Recommendation Rubric & NIM A/B Framework:** Added versioned rubric [`src/worker/discovery/rubric.ts`](./src/worker/discovery/rubric.ts) (`2026-12-07.v1`) and offline/live A/B harness [`scripts/ab-eval-models.mjs`](./scripts/ab-eval-models.mjs) without changing production model defaults. Enforced downstream superficial-match ceiling (`<= 28`) across all modes so genre/keyword/setting-only matches cannot achieve high scores, even with positive taste bonuses.
- **Deep Research Verification Persistence:** Added D1 migration `0003_research_candidate_verification.sql` and updated `deepResearch.ts` to persist `catalog_verified`, `constraints_verified`, `verification_status`, and `unverified_constraints_json` through the entire database and session lifecycle, maintaining conservative fallback for pre-migration `NULL` rows.
- **User-Facing Encrypted API Keys Tab:** Added dedicated `API Keys` tab in navigation connected to AES-256-GCM encrypted D1 storage (`0004_workspace_provider_secrets.sql`), requiring `WORKSPACE_SECRETS_ENCRYPTION_KEY` (fail-closed if unset/malformed). Features include per-request isolated environment resolution, masked previews, SSRF validation for SearXNG URLs, same-origin mutation checks, and live connection testing with sanitized diagnostics—while prominently prioritizing that built-in open sources (Wikipedia, Wikidata, TVMaze, Jikan, Internet Archive, DuckDuckGo, Community Web Index, HN Algolia) run by default with zero keys required.
- **Automated Verification:** `npm test` now runs **`75 / 75`** passing tests across 9 test files; `npm run lint` and `npm run build` pass cleanly.


