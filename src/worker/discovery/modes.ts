import type {
  AiDiagnostics,
  DiscoveredTitle,
  DiscoveryFilters,
  DiscoveryMode,
  DiscoveryResponse,
  InterpretedIntent,
  ProviderStatusCategory,
  SourceProviderStatus,
  TemporaryOverrides,
} from '../../shared/types';
import {resolveRuntimeConfig} from '../config';
import {RequestBudget, type WorkerEnv} from '../env';
import {NimClient, type NimErrorType} from '../nim';
import {
  classifyMediaType,
  isCrediblyVerifiedBySources,
  matchesRequestedCategory,
  validateWatchableCandidate,
} from '../sources/candidateValidator';
import {asStringArray} from '../../shared/coerce';
import {
  investigateWikipediaPage,
  searchInternetArchive,
  searchJikan,
  searchOptionalTmdb,
  searchOptionalYouTube,
  searchTVMaze,
  searchWikidata,
  searchWikipedia,
} from '../sources/catalogSources';
import {mergeRawCandidates, type RawCandidate} from '../sources/types';
import {WebSearchAdapter} from '../sources/webSearchAdapter';
import {
  checkCandidateExcluded,
  computeEvidenceScore,
  constrainModelScoresToEvidence,
  deterministicInterpretPrompt,
  deterministicScoreAndFormat,
  buildGroundedSummary,
  evidenceFitFactors,
  evidenceRationale,
  loadWorkspaceDiscoveryContext,
  recheckDiscoveredTitles,
  resolveHardConstraints,
  sumMatchScoreBreakdown,
  validateModelEvidenceScores,
  type HardConstraintSet,
  type WorkspaceDiscoveryContext,
} from './contextBuilder';
import {
  executeSimilarToDiscovery,
  resolveMediaConstraint,
  type SimilaritySourceAdapters,
} from './similarityEngine';

export interface ModeRequestPayload {
  mode: Exclude<DiscoveryMode, 'deep_research'>;
  query: string;
  filters: DiscoveryFilters;
  overrides?: TemporaryOverrides;
  explorePreset?: string;
}

export interface DiscoverySourceAdapters {
  searchInternetArchive: typeof searchInternetArchive;
  searchJikan: typeof searchJikan;
  searchOptionalTmdb: typeof searchOptionalTmdb;
  searchOptionalYouTube: typeof searchOptionalYouTube;
  searchTVMaze: typeof searchTVMaze;
  searchWikidata: typeof searchWikidata;
  searchWikipedia: typeof searchWikipedia;
  investigateWikipediaPage: typeof investigateWikipediaPage;
  searchWeb: WebSearchAdapter['search'];
}

export interface DiscoveryPipelineAdapters {
  sources?: Partial<DiscoverySourceAdapters>;
  similarTo?: SimilaritySourceAdapters;
}

const SURPRISE_SEEDS = [
  'experimental animated short film',
  'forgotten 1980s cartoon television series',
  'unusual international documentary film',
  'cult surrealist science fiction miniseries',
  'independent animated web series',
  'obscure mystery anthology television',
  'stop motion folklore feature film',
  'archival educational film strange',
];

const EXPLORE_PRESETS: Record<string, string[]> = {
  forgotten_cartoons: ['forgotten animated series 1980s 1990s', 'obscure cartoon series'],
  unusual_docs: ['unusual observational documentary film', 'bizarre true story documentary'],
  indie_animation: ['independent animated short film festival', 'stop motion animated feature'],
  international_mystery: ['international mystery miniseries noir', 'european psychological thriller series'],
  creator_essays: ['longform video essay web series documentary', 'independent youtube documentary series'],
  archival_cinema: ['archival experimental film 1960s 1970s', 'public domain cult film'],
};

async function interpretWithNimOrFallback(
  nim: NimClient,
  mode: DiscoveryMode,
  query: string,
  filters: DiscoveryFilters,
  overrides: TemporaryOverrides,
  ctx: WorkspaceDiscoveryContext,
  budget: RequestBudget,
): Promise<{
  intent: InterpretedIntent;
  providerLabel: string;
  analysisSuccess: boolean;
  statusCategory: ProviderStatusCategory;
  latencyMs?: number;
  fallbackReason?: string;
  errorType?: NimErrorType;
}> {
  const fallback = deterministicInterpretPrompt(query, filters.category, filters, overrides);
  const analysisNim = nim.forRole('analysis');
  if (!analysisNim.isConfigured) {
    return {
      intent: fallback,
      providerLabel: 'deterministic-metadata-fallback',
      analysisSuccess: false,
      statusCategory: 'unconfigured',
      fallbackReason: 'NVIDIA_NIM_API_KEY is not configured in server runtime.',
      errorType: 'unconfigured',
    };
  }

  const tasteContext =
    ctx.positiveSignals.length > 0 && !overrides.ignoreTasteProfile
      ? `Learned positive affinities: ${ctx.positiveSignals
          .slice(0, 8)
          .map((s) => `${s.dimension}:${s.value}`)
          .join(', ')}.`
      : 'No active learned taste affinities.';

  const systemPrompt = `You are Reelmark's search & intent interpreter. Analyze the user's watch request and return ONLY valid JSON matching this schema:
{
  "moods": string[],
  "genres": string[],
  "themes": string[],
  "narrativeStyle": string[],
  "pacing": string,
  "atmosphere": string,
  "animationStyle": string,
  "setting": string,
  "characterArchetypes": string[],
  "preferredLength": string,
  "releasePeriod": string,
  "language": string,
  "obscurityTarget": "any" | "mainstream" | "cult_indie" | "obscure_deep_cut",
  "avoid": string[],
  "anchorTitles": string[],
  "searchQueries": string[]
}
Generate 3 concise, high-signal searchQueries tailored for Wikipedia, TVMaze, Internet Archive, anime, and web search. Never invent titles in searchQueries unless they are anchorTitles explicitly named by the user.`;

  const userPrompt = `Mode: ${mode}
Category: ${filters.category}${filters.customCategoryDetail ? ` (${filters.customCategoryDetail})` : ''}
Query: ${query}
Optional Filters: ${JSON.stringify(filters)}
Temporary Overrides: ${JSON.stringify(overrides)}
${tasteContext}
Hard Exclusions (avoid): ${ctx.exclusions.map((e) => e.value).join(', ') || 'none'}`;

  const res = await analysisNim.completeJson<Partial<InterpretedIntent>>(systemPrompt, userPrompt, budget, {
    temperature: 0.25,
    maxTokens: 4096,
    timeoutMs: 16000,
  });

  if (!res.ok || !res.data) {
    const emptyButValid = res.ok && !res.data;
    return {
      intent: fallback,
      providerLabel: res.providerLabel,
      analysisSuccess: false,
      statusCategory: emptyButValid ? 'zero_results' : (res.statusCategory || 'invalid_response'),
      latencyMs: res.latencyMs,
      fallbackReason: emptyButValid
        ? 'NVIDIA NIM analysis returned a valid but empty interpretation; deterministic intent used.'
        : res.errorMessage,
      errorType: emptyButValid ? undefined : res.errorType,
    };
  }

  const nimMoods = asStringArray(res.data.moods);
  const nimGenres = asStringArray(res.data.genres);
  const nimThemes = asStringArray(res.data.themes);
  const nimSearchQueries = asStringArray(res.data.searchQueries);
  return {
    intent: {
      moods: nimMoods.length ? nimMoods : fallback.moods,
      genres: nimGenres.length ? nimGenres : fallback.genres,
      themes: nimThemes.length ? nimThemes : fallback.themes,
      narrativeStyle: asStringArray(res.data.narrativeStyle),
      pacing: res.data.pacing,
      atmosphere: typeof res.data.atmosphere === 'string' && res.data.atmosphere.trim() ? res.data.atmosphere : fallback.atmosphere,
      animationStyle: res.data.animationStyle || fallback.animationStyle,
      setting: res.data.setting,
      characterArchetypes: asStringArray(res.data.characterArchetypes),
      preferredLength: res.data.preferredLength || fallback.preferredLength,
      releasePeriod: res.data.releasePeriod || fallback.releasePeriod,
      language: res.data.language || fallback.language,
      obscurityTarget: res.data.obscurityTarget || fallback.obscurityTarget,
      avoid: [...new Set([...asStringArray(res.data.avoid), ...fallback.avoid])],
      anchorTitles: asStringArray(res.data.anchorTitles),
      searchQueries:
        nimSearchQueries.length > 0
          ? nimSearchQueries.slice(0, 8)
          : fallback.searchQueries,
    },
    providerLabel: res.providerLabel,
    analysisSuccess: true,
    statusCategory: res.statusCategory || 'ok',
    latencyMs: res.latencyMs,
  };
}

async function rankWithNimOrFallback(
  nim: NimClient,
  mode: DiscoveryMode,
  query: string,
  intent: InterpretedIntent,
  evidenceIntent: InterpretedIntent,
  candidates: RawCandidate[],
  ctx: WorkspaceDiscoveryContext,
  filters: DiscoveryFilters,
  modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity',
  budget: RequestBudget,
  priorError: {reason?: string; type?: NimErrorType},
  limit = 8,
  constraints?: HardConstraintSet,
): Promise<{
  results: DiscoveredTitle[];
  editorialNote: string;
  providerLabel: string;
  rankingSuccess: boolean;
  statusCategory: ProviderStatusCategory;
  latencyMs?: number;
  fallbackUsed: boolean;
  fallbackReason?: string;
  nimErrorType?: NimErrorType;
}> {
  const deterministic = recheckDiscoveredTitles(
    deterministicScoreAndFormat(candidates, query, evidenceIntent, ctx, filters, modeBoost, limit, {}, constraints),
    constraints,
  );
  const rankingNim = nim.forRole('ranking');
  if (!rankingNim.isConfigured || candidates.length === 0) {
    const reason = !rankingNim.isConfigured
      ? 'NVIDIA_NIM_API_KEY is not configured in server runtime.'
      : undefined;
    return {
      results: deterministic,
      editorialNote:
        candidates.length === 0
          ? 'No candidates passed active filters and exclusions.'
          : 'Ranked using deterministic evidence scoring and your active taste profile.',
      providerLabel: 'deterministic-metadata-fallback',
      rankingSuccess: false,
      statusCategory: !rankingNim.isConfigured ? 'unconfigured' : 'zero_results',
      fallbackUsed: !rankingNim.isConfigured,
      fallbackReason: reason,
      nimErrorType: !rankingNim.isConfigured ? 'unconfigured' : undefined,
    };
  }

  const rankPool = candidates.slice(0, 32);
  const compactCandidates = rankPool.map((c, idx) => ({
    index: idx,
    title: c.title,
    year: c.year,
    category: classifyMediaType(c.title, c.description, c.categoryHint),
    runtimeMinutes: c.runtimeMinutes,
    creators: c.creators,
    genres: c.genres.slice(0, 6),
    popularityHint: c.popularityHint,
    sources: c.sources.map((s) => s.source),
    description: c.description.slice(0, 1200),
  }));

  const systemPrompt = `You are Reelmark's grounded curator. Evaluate ONLY from the provided candidates by their numeric "index".
CRITICAL GROUNDING RULES:
- NEVER invent titles, years, creators, ratings, or URLs.
- Only select candidate indices present in the input array.
- Score each dimension honestly based ONLY on evidence in the candidate description & metadata:
  - premiseSimilarity (0..25)
  - genreAlignment (0..20)
  - narrativeSimilarity (0..20)
  - characterSimilarity (0..15)
  - moodAtmosphere (0..15)
- Never inflate weak or unrelated candidates.
- Return valid JSON:
{
  "picks": [
    {
      "index": number,
      "premiseSimilarity": number,
      "genreAlignment": number,
      "narrativeSimilarity": number,
      "characterSimilarity": number,
      "moodAtmosphere": number
    }
  ]
}`;

  const userPrompt = `Discovery Mode: ${mode}
User Request: ${query}
Interpreted Intent: ${JSON.stringify(intent)}
Category Preference: ${filters.category}${filters.customCategoryDetail ? ` (${filters.customCategoryDetail})` : ''}
Candidates: ${JSON.stringify(compactCandidates)}`;

  const res = await rankingNim.completeJson<{
    picks?: Array<{
      index: number;
      premiseSimilarity?: number;
      genreAlignment?: number;
      narrativeSimilarity?: number;
      characterSimilarity?: number;
      moodAtmosphere?: number;
    }>;
  }>(systemPrompt, userPrompt, budget, {temperature: 0.25, maxTokens: 8192, timeoutMs: 24000});

  if (!res.ok) {
    const reason = res.errorMessage || priorError.reason || 'NVIDIA NIM ranking did not return valid picks.';
    return {
      results: deterministic,
      editorialNote: `Ranked via deterministic evidence scoring (${reason}).`,
      providerLabel: res.providerLabel,
      rankingSuccess: false,
      statusCategory: res.statusCategory || 'invalid_response',
      latencyMs: res.latencyMs,
      fallbackUsed: true,
      fallbackReason: reason,
      nimErrorType: res.errorType || priorError.type || 'invalid_response',
    };
  }

  if (!res.data?.picks?.length) {
    const reason = 'NVIDIA NIM returned a valid empty ranking: no candidate met its evidence bar.';
    return {
      results: deterministic,
      editorialNote: `Ranked via deterministic evidence scoring (${reason}).`,
      providerLabel: res.providerLabel,
      rankingSuccess: false,
      statusCategory: 'zero_results',
      latencyMs: res.latencyMs,
      fallbackUsed: true,
      fallbackReason: reason,
    };
  }

  const seenIndices = new Set<number>();
  const groundedResults: DiscoveredTitle[] = [];

  for (const pick of res.data.picks) {
    if (
      typeof pick.index !== 'number' ||
      pick.index < 0 ||
      pick.index >= compactCandidates.length ||
      seenIndices.has(pick.index)
    ) {
      continue;
    }
    seenIndices.add(pick.index);
    const raw = rankPool[pick.index];
    const classified = classifyMediaType(raw.title, raw.description, raw.categoryHint);
    const detBreak = computeEvidenceScore(raw, query, evidenceIntent, ctx, filters, modeBoost);
    const modelScores = validateModelEvidenceScores({
      premiseSimilarity: pick.premiseSimilarity,
      genreAlignment: pick.genreAlignment,
      narrativeSimilarity: pick.narrativeSimilarity,
      characterSimilarity: pick.characterSimilarity,
      moodAtmosphere: pick.moodAtmosphere,
    });
    if (!modelScores) continue;

    const breakdown = constrainModelScoresToEvidence(modelScores, detBreak);
    const rawScore = sumMatchScoreBreakdown(breakdown);
    const confidence = breakdown.confidence;
    if (rawScore < 7 || (breakdown.evidenceDetails || []).length === 0) continue;

    groundedResults.push({
      itemKey: raw.normalizedKey,
      title: raw.title,
      category: classified,
      year: raw.year ?? null,
      runtimeMinutes: raw.runtimeMinutes ?? null,
      country: raw.country ?? null,
      language: raw.language ?? null,
      creators: raw.creators ?? null,
      format: raw.format || 'unknown',
      genres: raw.genres,
      moods: raw.moods.length ? raw.moods : intent.moods.slice(0, 6),
      themes: raw.themes,
      summary: buildGroundedSummary(raw, classified),
      rationale: evidenceRationale(breakdown),
      fitFactors: evidenceFitFactors(breakdown),
      obscurityLabel:
        raw.popularityHint === 'mainstream'
          ? 'Mainstream'
          : raw.popularityHint === 'cult_indie'
            ? 'Cult / Indie'
            : raw.sources.some((source) => source.source === 'Internet Archive')
              ? 'Archival / Niche'
              : 'Deep Cut',
      availabilityHint: null,
      posterUrl: raw.posterUrl ?? null,
      sources: raw.sources,
      matchScore: rawScore,
      confidence,
      scoreBreakdown: breakdown,
      verifiedBySources: isCrediblyVerifiedBySources(raw.title, classified, raw.sources),
    });
    if (groundedResults.length >= limit) break;
  }

  const finalGrounded = recheckDiscoveredTitles(groundedResults, constraints);
  if (finalGrounded.length === 0) {
    const reason = 'NIM ranking returned no verified picks above minimum confidence threshold.';
    return {
      results: recheckDiscoveredTitles(deterministic, constraints),
      editorialNote: `Ranked via deterministic evidence scoring (${reason}).`,
      providerLabel: 'deterministic-metadata-fallback',
      rankingSuccess: false,
      statusCategory: 'invalid_response',
      latencyMs: res.latencyMs,
      fallbackUsed: true,
      fallbackReason: reason,
      nimErrorType: 'invalid_response',
    };
  }

  finalGrounded.sort((a, b) => b.matchScore - a.matchScore);

  return {
    results: finalGrounded.slice(0, limit),
    editorialNote: 'NVIDIA NIM ranked candidates using scores capped by retrieved evidence.',
    providerLabel: res.providerLabel,
    rankingSuccess: true,
    statusCategory: res.statusCategory || 'ok',
    latencyMs: res.latencyMs,
    fallbackUsed: false,
  };
}

export async function executeDiscoveryMode(
  env: WorkerEnv,
  workspaceId: string,
  payload: ModeRequestPayload,
  adapters: DiscoveryPipelineAdapters = {},
): Promise<DiscoveryResponse> {
  const mediaConstraint = resolveMediaConstraint(payload.query, payload.filters.category);
  const hardConstraints = resolveHardConstraints(payload.query, payload.filters);
  const constraintConflict = mediaConstraint.conflict || (hardConstraints.conflict
    ? {
        selectedCategory: payload.filters.category,
        queryCategory: 'contradictory constraints',
        message: `${hardConstraints.conflict} No recommendations were searched.`,
      }
    : undefined);
  if (constraintConflict) {
    const now = new Date().toISOString();
    return {
      runId: crypto.randomUUID(),
      mode: payload.mode,
      query: payload.query,
      interpretedIntent: deterministicInterpretPrompt(
        payload.query,
        payload.filters.category,
        payload.filters,
        payload.overrides || {},
      ),
      aiProviderUsed: 'not_run',
      fallbackUsed: false,
      sourcesConsulted: [],
      results: [],
      mediaConstraintConflict: constraintConflict,
      editorialNote: constraintConflict.message,
      createdAt: now,
    };
  }

  // Route Similar To through the dedicated multi-entity reference resolution & similarity engine
  if (payload.mode === 'similar_to') {
    const inferredCategory = mediaConstraint.category;
    const filters =
      inferredCategory === payload.filters.category
        ? payload.filters
        : {...payload.filters, category: inferredCategory};
    const response = await executeSimilarToDiscovery(env, workspaceId, {
      query: payload.query,
      filters,
      overrides: payload.overrides,
    }, adapters.similarTo);

    await env.DB.prepare(
      `INSERT INTO discovery_runs
       (id, workspace_id, mode, query, category, custom_category_detail, filters_json, overrides_json, summary, results_json, ai_provider_used, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        response.runId,
        workspaceId,
        'similar_to',
        response.query,
        filters.category,
        filters.customCategoryDetail || null,
        JSON.stringify(filters),
        JSON.stringify(payload.overrides || {}),
        response.editorialNote || '',
        JSON.stringify(response.results),
        response.aiProviderUsed,
        response.createdAt,
      )
      .run();

    return response;
  }

  const inferredCategory = mediaConstraint.category;
  const filters =
    inferredCategory === payload.filters.category
      ? payload.filters
      : {...payload.filters, category: inferredCategory};
  const budget = new RequestBudget(30, 4);
  const nim = new NimClient(env);
  const runtimeCfg = resolveRuntimeConfig(env);
  const webSearch = new WebSearchAdapter();
  const sources: DiscoverySourceAdapters = {
    searchInternetArchive,
    searchJikan,
    searchOptionalTmdb,
    searchOptionalYouTube,
    searchTVMaze,
    searchWikidata,
    searchWikipedia,
    investigateWikipediaPage,
    searchWeb: webSearch.search.bind(webSearch),
    ...adapters.sources,
  };
  const overrides = payload.overrides || {};
  const ctx = await loadWorkspaceDiscoveryContext(env.DB, workspaceId, overrides);

  const effectiveQuery =
    payload.query.trim() ||
    (payload.mode === 'surprise_me'
      ? SURPRISE_SEEDS[Math.floor(Math.random() * SURPRISE_SEEDS.length)]
      : payload.mode === 'explore'
        ? (EXPLORE_PRESETS[payload.explorePreset || 'forgotten_cartoons'] || EXPLORE_PRESETS.forgotten_cartoons)[0]
        : 'critically acclaimed independent film or series');

  const intentOutcome = await interpretWithNimOrFallback(
    nim,
    payload.mode,
    effectiveQuery,
    filters,
    overrides,
    ctx,
    budget,
  );
  const intent = intentOutcome.intent;
  const evidenceIntent = deterministicInterpretPrompt(effectiveQuery, filters.category, filters, overrides);

  const statuses: SourceProviderStatus[] = [];
  let rawPool: RawCandidate[] = [];
  let modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity' = 'balanced';

  if (payload.mode === 'surprise_me') {
    const randomSeed = SURPRISE_SEEDS[Math.floor(Math.random() * SURPRISE_SEEDS.length)];
    const seedQuery = payload.query.trim() ? `${payload.query.trim()} obscure` : randomSeed;
    const [ia, wiki, jikan, web] = await Promise.all([
      sources.searchInternetArchive(seedQuery, filters.category, env, budget, 6),
      sources.searchWikipedia(seedQuery, filters.category, env, budget, 6),
      sources.searchJikan(seedQuery, env, budget, 5),
      sources.searchWeb(`${seedQuery} hidden gem`, filters.category, env, budget),
    ]);
    statuses.push(ia.status, wiki.status, jikan.status, ...web.statuses);
    rawPool = [...ia.candidates, ...wiki.candidates, ...jikan.candidates, ...web.candidates];
    modeBoost = 'serendipity';
  } else if (payload.mode === 'hidden_gems') {
    const q1 = intent.searchQueries[0] || effectiveQuery;
    const [ia, wd, wiki, jikan, web] = await Promise.all([
      sources.searchInternetArchive(q1, filters.category, env, budget, 6),
      sources.searchWikidata(`${q1} independent`, filters.category, env, budget, 6),
      sources.searchWikipedia(`${q1} independent film OR cult`, filters.category, env, budget, 6),
      sources.searchJikan(q1, env, budget, 5),
      sources.searchWeb(`${q1} obscure underrated`, filters.category, env, budget),
    ]);
    statuses.push(ia.status, wd.status, wiki.status, jikan.status, ...web.statuses);
    rawPool = [...ia.candidates, ...wd.candidates, ...wiki.candidates, ...jikan.candidates, ...web.candidates];
    modeBoost = 'obscurity';
  } else if (payload.mode === 'mood_finder') {
    const moodTerms = [overrides.temporaryMood, filters.mood, ...intent.moods].filter(Boolean).join(' ');
    const moodQuery = `${moodTerms} ${intent.searchQueries[0] || effectiveQuery}`.trim();
    const [wiki, tv, jikan, tmdb, web] = await Promise.all([
      sources.searchWikipedia(moodQuery, filters.category, env, budget, 7),
      sources.searchTVMaze(moodTerms || effectiveQuery, env, budget, 6),
      sources.searchJikan(moodQuery, env, budget, 5),
      sources.searchOptionalTmdb(moodQuery, env, budget, 5),
      sources.searchWeb(`${moodQuery} film OR series`, filters.category, env, budget),
    ]);
    statuses.push(wiki.status, tv.status, jikan.status, tmdb.status, ...web.statuses);
    rawPool = [...wiki.candidates, ...tv.candidates, ...jikan.candidates, ...tmdb.candidates, ...web.candidates];
    modeBoost = 'mood';
  } else if (payload.mode === 'explore') {
    const presetQueries = EXPLORE_PRESETS[payload.explorePreset || 'forgotten_cartoons'] || [effectiveQuery];
    const facetQuery = [
      presetQueries[0],
      filters.country,
      filters.releasePeriod?.replace(/_/g, ' '),
      filters.genre,
    ]
      .filter(Boolean)
      .join(' ');
    const [wiki, ia, tv, jikan, web] = await Promise.all([
      sources.searchWikipedia(facetQuery, filters.category, env, budget, 6),
      sources.searchInternetArchive(facetQuery, filters.category, env, budget, 6),
      sources.searchTVMaze(facetQuery, env, budget, 5),
      sources.searchJikan(facetQuery, env, budget, 5),
      sources.searchWeb(facetQuery, filters.category, env, budget),
    ]);
    statuses.push(wiki.status, ia.status, tv.status, jikan.status, ...web.statuses);
    rawPool = [...wiki.candidates, ...ia.candidates, ...tv.candidates, ...jikan.candidates, ...web.candidates];
    modeBoost = 'obscurity';
  } else {
    // quick_picks: Fast parallel multi-source curation across catalogs + general WebSearchAdapter
    const q = intent.searchQueries[0] || effectiveQuery;
    const isCreatorCategory = ['youtube_videos', 'online_creator_content', 'web_series', 'educational_videos'].includes(
      filters.category,
    );
    const [wiki, tv, jikan, ia, tmdb, yt, web] = await Promise.all([
      sources.searchWikipedia(q, filters.category, env, budget, 7),
      sources.searchTVMaze(q, env, budget, 6),
      sources.searchJikan(q, env, budget, 5),
      sources.searchInternetArchive(q, filters.category, env, budget, 4),
      sources.searchOptionalTmdb(q, env, budget, 5),
      isCreatorCategory
        ? sources.searchOptionalYouTube(q, env, budget, 5)
        : Promise.resolve({
            candidates: [],
            status: {
              provider: 'YouTube Data API (Optional)',
              category: 'optional_api' as const,
              status: 'unconfigured' as const,
              statusCategory: 'unconfigured' as const,
              resultCount: 0,
            },
          }),
      runtimeCfg.serper.configured || isCreatorCategory
        ? sources.searchWeb(q, filters.category, env, budget)
        : Promise.resolve({candidates: [], statuses: []}),
    ]);
    statuses.push(wiki.status, tv.status, jikan.status, ia.status, tmdb.status, yt.status, ...web.statuses);
    rawPool = [
      ...wiki.candidates,
      ...tv.candidates,
      ...jikan.candidates,
      ...ia.candidates,
      ...tmdb.candidates,
      ...yt.candidates,
      ...web.candidates,
    ];
    // Concise keyword fallback on TVMaze when multi-word phrase query yielded empty
    if (tv.candidates.length === 0 && budget.canSpend(1)) {
      const tvKeyword = intent.genres[0] || intent.themes.find((t) => t.length >= 4) || intent.moods[0];
      if (tvKeyword) {
        const extraTv = await sources.searchTVMaze(tvKeyword, env, budget, 5);
        statuses.push(extraTv.status);
        rawPool.push(...extraTv.candidates);
      }
    }
    modeBoost = 'balanced';
  }

  const allowFranchises = /\b(franchise|cinematic universe)\b/i.test(effectiveQuery);
  const queryTerms = effectiveQuery
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);

  const deduped = mergeRawCandidates(rawPool);

  // Lead-enrich top ambiguous Wikipedia hits before strict validation so actor bios & TV episodes are caught accurately
  const enriched: RawCandidate[] = [];
  let wikiChecks = 0;
  for (const cand of deduped) {
    let next = cand;
    const isWiki = next.sources.some((s) => s.source === 'Wikipedia');
    const needsLeadCheck =
      next.categoryHint === 'unknown' ||
      !/\b(?:film|movie|television series|tv series|miniseries|documentary|animated)\b/i.test(next.description.slice(0, 140));
    if (isWiki && needsLeadCheck && wikiChecks < 8 && budget.canSpend(1)) {
      wikiChecks += 1;
      const wikiSrc = next.sources.find((s) => s.source === 'Wikipedia');
      const sum = await sources.investigateWikipediaPage(wikiSrc?.title || next.title, env, budget);
      if (sum?.extract) {
        next = {
          ...next,
          description: sum.extract.length > next.description.length ? sum.extract : next.description,
          categoryHint: classifyMediaType(next.title, sum.extract, 'unknown'),
          posterUrl: next.posterUrl || sum.image || null,
        };
      }
    }
    enriched.push(next);
  }

  const applyFilters = (candidates: RawCandidate[]): RawCandidate[] =>
    candidates.filter((c) => {
      if (checkCandidateExcluded(c, ctx, filters, intent.avoid, [], hardConstraints) !== null) return false;
      const val = validateWatchableCandidate(c, {
        allowFranchises,
        requestedCategory: filters.category,
        anchorTitles: intent.anchorTitles,
        queryTerms,
      });
      if (!val.valid) return false;
      if (val.classifiedCategory === 'unknown' && c.sources.every((s) => s.source === 'Wikipedia' || s.source === 'Wikipedia Summary')) {
        return false;
      }
      if (!matchesRequestedCategory(val.classifiedCategory, filters.category)) return false;
      return true;
    });

  let filtered = applyFilters(enriched);

  // Last-resort broadening: if the targeted search returned nothing usable, fall back to a
  // broad genre/mood catalogue search so under-specified prompts still surface real titles.
  if (filtered.length === 0 && budget.canSpend(1)) {
    const broadSeed = [...intent.genres.slice(0, 2), ...intent.moods.slice(0, 1)]
      .filter(Boolean)
      .join(' ')
      .trim();
    const broadQuery = broadSeed ? `${broadSeed} film` : 'acclaimed film';
    const fallbackSearch = await sources.searchWikipedia(broadQuery, filters.category, env, budget, 6);
    statuses.push(fallbackSearch.status);
    filtered = applyFilters(fallbackSearch.candidates);
  }

  const ranked = await rankWithNimOrFallback(
    nim,
    payload.mode,
    effectiveQuery,
    intent,
    evidenceIntent,
    filtered,
    ctx,
    filters,
    modeBoost,
    budget,
    {reason: intentOutcome.fallbackReason, type: intentOutcome.errorType},
    12,
    hardConstraints,
  );

  const runId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const rankingUsedFallback = ranked.fallbackUsed || !ranked.rankingSuccess;
  const fallbackUsed = rankingUsedFallback || !intentOutcome.analysisSuccess;
  const providerUsed = rankingUsedFallback ? 'deterministic-metadata-fallback' : ranked.providerLabel;
  const fallbackReason =
    ranked.fallbackReason ||
    intentOutcome.fallbackReason ||
    (!ranked.rankingSuccess ? 'NVIDIA NIM ranking did not run because no candidates passed validation.' : undefined);
  const serperStatus = statuses.find((s) => s.provider === 'Serper Web Search');
  const totalNimLatency =
    (intentOutcome.latencyMs || 0) + (ranked.latencyMs || 0) || undefined;

  const diagnostics: AiDiagnostics = {
    configuredModel: nim.modelName,
    activeProvider: providerUsed,
    nimConfigured: nim.isConfigured,
    nimStatusCategory: ranked.statusCategory || intentOutcome.statusCategory,
    nimLatencyMs: totalNimLatency,
    serperConfigured: runtimeCfg.serper.configured,
    serperStatusCategory: serperStatus?.statusCategory || (runtimeCfg.serper.configured ? 'not_run' : 'unconfigured'),
    serperLatencyMs: serperStatus?.latencyMs,
    analysisStageSuccess: intentOutcome.analysisSuccess,
    rankingStageSuccess: ranked.rankingSuccess,
    analysisStatusCategory: intentOutcome.statusCategory,
    rankingStatusCategory: ranked.statusCategory,
    configSource: runtimeCfg.nim.source,
    fallbackUsed,
    fallbackReason,
    nimErrorType: ranked.nimErrorType || intentOutcome.errorType,
    toolsInvoked: [],
  };

  await env.DB.prepare(
    `INSERT INTO discovery_runs
     (id, workspace_id, mode, query, category, custom_category_detail, filters_json, overrides_json, summary, results_json, ai_provider_used, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      runId,
      workspaceId,
      payload.mode,
      effectiveQuery,
      filters.category,
      filters.customCategoryDetail || null,
      JSON.stringify(filters),
      JSON.stringify(overrides),
      ranked.editorialNote,
      JSON.stringify(ranked.results),
      providerUsed,
      createdAt,
    )
    .run();

  return {
    runId,
    mode: payload.mode,
    query: effectiveQuery,
    interpretedIntent: intent,
    aiProviderUsed: providerUsed,
    fallbackUsed,
    fallbackReason,
    diagnostics,
    sourcesConsulted: statuses,
    results: ranked.results,
    editorialNote: ranked.editorialNote,
    createdAt,
  };
}
