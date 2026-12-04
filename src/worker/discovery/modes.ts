import type {
  AiDiagnostics,
  DiscoveredTitle,
  DiscoveryFilters,
  DiscoveryMode,
  DiscoveryResponse,
  InterpretedIntent,
  SourceProviderStatus,
  TemporaryOverrides,
} from '../../shared/types';
import {RequestBudget, type WorkerEnv} from '../env';
import {NimClient, type NimErrorType} from '../nim';
import {classifyMediaType, validateWatchableCandidate} from '../sources/candidateValidator';
import {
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
  deterministicInterpretPrompt,
  deterministicScoreAndFormat,
  loadWorkspaceDiscoveryContext,
  type WorkspaceDiscoveryContext,
} from './contextBuilder';
import {executeSimilarToDiscovery} from './similarityEngine';

export interface ModeRequestPayload {
  mode: Exclude<DiscoveryMode, 'deep_research'>;
  query: string;
  filters: DiscoveryFilters;
  overrides?: TemporaryOverrides;
  explorePreset?: string;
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
  fallbackReason?: string;
  errorType?: NimErrorType;
}> {
  const fallback = deterministicInterpretPrompt(query, filters.category, filters, overrides);
  if (!nim.isConfigured) {
    return {
      intent: fallback,
      providerLabel: 'deterministic-metadata-fallback',
      fallbackReason: 'NVIDIA_NIM_API_KEY is not configured in Worker secrets.',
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

  const res = await nim.completeJson<Partial<InterpretedIntent>>(systemPrompt, userPrompt, budget, {
    temperature: 0.25,
    maxTokens: 1100,
    timeoutMs: 11000,
  });

  if (!res.ok || !res.data) {
    return {
      intent: fallback,
      providerLabel: res.providerLabel,
      fallbackReason: res.errorMessage,
      errorType: res.errorType,
    };
  }

  return {
    intent: {
      moods: res.data.moods || fallback.moods,
      genres: res.data.genres || fallback.genres,
      themes: res.data.themes || fallback.themes,
      narrativeStyle: res.data.narrativeStyle || [],
      pacing: res.data.pacing,
      atmosphere: res.data.atmosphere || fallback.atmosphere,
      animationStyle: res.data.animationStyle || fallback.animationStyle,
      setting: res.data.setting,
      characterArchetypes: res.data.characterArchetypes || [],
      preferredLength: res.data.preferredLength || fallback.preferredLength,
      releasePeriod: res.data.releasePeriod || fallback.releasePeriod,
      language: res.data.language || fallback.language,
      obscurityTarget: res.data.obscurityTarget || fallback.obscurityTarget,
      avoid: [...new Set([...(res.data.avoid || []), ...fallback.avoid])],
      anchorTitles: res.data.anchorTitles || [],
      searchQueries:
        res.data.searchQueries && res.data.searchQueries.length > 0
          ? res.data.searchQueries.slice(0, 4)
          : fallback.searchQueries,
    },
    providerLabel: res.providerLabel,
  };
}

async function rankWithNimOrFallback(
  nim: NimClient,
  mode: DiscoveryMode,
  query: string,
  intent: InterpretedIntent,
  candidates: RawCandidate[],
  ctx: WorkspaceDiscoveryContext,
  filters: DiscoveryFilters,
  modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity',
  budget: RequestBudget,
  priorError: {reason?: string; type?: NimErrorType},
  limit = 8,
): Promise<{
  results: DiscoveredTitle[];
  editorialNote: string;
  providerLabel: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  nimErrorType?: NimErrorType;
}> {
  const deterministic = deterministicScoreAndFormat(candidates, query, intent, ctx, filters, modeBoost, limit);
  if (!nim.isConfigured || candidates.length === 0) {
    const reason = !nim.isConfigured
      ? 'NVIDIA_NIM_API_KEY is not configured in Worker secrets.'
      : 'No verified candidates matched all active filters and exclusions.';
    return {
      results: deterministic,
      editorialNote:
        candidates.length === 0
          ? 'No verified candidates matched all active filters and exclusions.'
          : 'Ranked using deterministic multi-source evidence scoring and your active taste profile.',
      providerLabel: 'deterministic-metadata-fallback',
      fallbackUsed: !nim.isConfigured,
      fallbackReason: !nim.isConfigured ? reason : undefined,
      nimErrorType: !nim.isConfigured ? 'unconfigured' : undefined,
    };
  }

  const compactCandidates = candidates.slice(0, 16).map((c, idx) => ({
    index: idx,
    title: c.title,
    year: c.year,
    category: classifyMediaType(c.title, c.description, c.categoryHint),
    runtimeMinutes: c.runtimeMinutes,
    creators: c.creators,
    genres: c.genres.slice(0, 4),
    popularityHint: c.popularityHint,
    sources: c.sources.map((s) => s.source),
    description: c.description.slice(0, 260),
  }));

  const systemPrompt = `You are Reelmark's grounded curator. Rank ONLY from the provided candidates by their numeric "index".
CRITICAL GROUNDING RULES:
- NEVER invent titles, years, creators, ratings, or URLs.
- Only select candidate indices present in the input array.
- Score honestly from candidate evidence (0..98). Never inflate weak matches.
- Return valid JSON:
{
  "editorialNote": string,
  "picks": [
    {
      "index": number,
      "matchScore": number,
      "rationale": string,
      "fitFactors": string[],
      "moods": string[],
      "obscurityLabel": "Mainstream" | "Cult / Indie" | "Deep Cut" | "Archival / Niche"
    }
  ]
}`;

  const userPrompt = `Discovery Mode: ${mode}
User Request: ${query}
Interpreted Intent: ${JSON.stringify(intent)}
Category Preference: ${filters.category}${filters.customCategoryDetail ? ` (${filters.customCategoryDetail})` : ''}
Candidates: ${JSON.stringify(compactCandidates)}`;

  const res = await nim.completeJson<{
    editorialNote?: string;
    picks?: Array<{
      index: number;
      matchScore?: number;
      rationale?: string;
      fitFactors?: string[];
      moods?: string[];
      obscurityLabel?: DiscoveredTitle['obscurityLabel'];
    }>;
  }>(systemPrompt, userPrompt, budget, {temperature: 0.3, maxTokens: 1600, timeoutMs: 14000});

  if (!res.ok || !res.data?.picks?.length) {
    const reason = res.errorMessage || priorError.reason || 'NVIDIA NIM ranking did not return valid picks.';
    return {
      results: deterministic,
      editorialNote: `Ranked via deterministic multi-source evidence scoring (${reason}).`,
      providerLabel: res.providerLabel,
      fallbackUsed: true,
      fallbackReason: reason,
      nimErrorType: res.errorType || priorError.type || 'invalid_response',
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
    const raw = candidates[pick.index];
    const classified = classifyMediaType(raw.title, raw.description, raw.categoryHint);
    const breakdown = computeEvidenceScore(raw, query, intent, ctx, filters, modeBoost);
    const rawScore = Math.max(0, Math.min(98, Math.round(pick.matchScore ?? 72)));
    const confidence: DiscoveredTitle['confidence'] =
      rawScore >= 65 && breakdown.evidenceCount >= 2
        ? 'high'
        : rawScore >= 40
          ? 'medium'
          : rawScore >= 20
            ? 'low'
            : 'insufficient';
    if (confidence === 'insufficient') continue;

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
      moods: pick.moods?.length ? pick.moods : intent.moods.slice(0, 3),
      themes: raw.themes,
      summary: raw.description || 'Verified entry retrieved from external sources.',
      rationale: pick.rationale || `Strong match for ${query}.`,
      fitFactors: pick.fitFactors?.length ? pick.fitFactors.slice(0, 4) : ['Verified source match'],
      obscurityLabel: pick.obscurityLabel || (raw.popularityHint === 'mainstream' ? 'Mainstream' : 'Deep Cut'),
      availabilityHint: raw.sources[0]?.source === 'Internet Archive' ? 'Streamable on Internet Archive' : null,
      posterUrl: raw.posterUrl ?? null,
      sources: raw.sources,
      matchScore: rawScore,
      confidence,
      scoreBreakdown: {...breakdown, confidence},
      verifiedBySources: true,
    });
    if (groundedResults.length >= limit) break;
  }

  if (groundedResults.length === 0) {
    const reason = 'NIM ranking returned no verified picks above minimum confidence threshold.';
    return {
      results: deterministic,
      editorialNote: `Ranked via deterministic multi-source evidence scoring (${reason}).`,
      providerLabel: 'deterministic-metadata-fallback',
      fallbackUsed: true,
      fallbackReason: reason,
      nimErrorType: 'invalid_response',
    };
  }

  return {
    results: groundedResults,
    editorialNote: res.data.editorialNote || 'Curated and verified across independent entertainment sources.',
    providerLabel: res.providerLabel,
    fallbackUsed: false,
  };
}

export async function executeDiscoveryMode(
  env: WorkerEnv,
  workspaceId: string,
  payload: ModeRequestPayload,
): Promise<DiscoveryResponse> {
  // Route Similar To through the dedicated multi-entity reference resolution & similarity engine
  if (payload.mode === 'similar_to') {
    const response = await executeSimilarToDiscovery(env, workspaceId, {
      query: payload.query,
      filters: payload.filters,
      overrides: payload.overrides,
    });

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
        payload.filters.category,
        payload.filters.customCategoryDetail || null,
        JSON.stringify(payload.filters),
        JSON.stringify(payload.overrides || {}),
        response.editorialNote || '',
        JSON.stringify(response.results),
        response.aiProviderUsed,
        response.createdAt,
      )
      .run();

    return response;
  }

  const budget = new RequestBudget(24, 4);
  const nim = new NimClient(env);
  const webSearch = new WebSearchAdapter();
  const overrides = payload.overrides || {};
  const ctx = await loadWorkspaceDiscoveryContext(env.DB, workspaceId, overrides);

  const effectiveQuery =
    payload.query.trim() ||
    (payload.mode === 'surprise_me'
      ? SURPRISE_SEEDS[Math.floor(Math.random() * SURPRISE_SEEDS.length)]
      : payload.mode === 'explore'
        ? (EXPLORE_PRESETS[payload.explorePreset || 'forgotten_cartoons'] || EXPLORE_PRESETS.forgotten_cartoons)[0]
        : 'critically acclaimed independent film or series');

  const {
    intent,
    providerLabel: intentProvider,
    fallbackReason: intentFallbackReason,
    errorType: intentErrorType,
  } = await interpretWithNimOrFallback(nim, payload.mode, effectiveQuery, payload.filters, overrides, ctx, budget);

  const statuses: SourceProviderStatus[] = [];
  let rawPool: RawCandidate[] = [];
  let modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity' = 'balanced';

  if (payload.mode === 'surprise_me') {
    const randomSeed = SURPRISE_SEEDS[Math.floor(Math.random() * SURPRISE_SEEDS.length)];
    const seedQuery = payload.query.trim() ? `${payload.query.trim()} obscure` : randomSeed;
    const [ia, wiki, jikan, web] = await Promise.all([
      searchInternetArchive(seedQuery, payload.filters.category, env, budget, 6),
      searchWikipedia(seedQuery, payload.filters.category, env, budget, 6),
      searchJikan(seedQuery, env, budget, 5),
      webSearch.search(`${seedQuery} hidden gem`, payload.filters.category, env, budget),
    ]);
    statuses.push(ia.status, wiki.status, jikan.status, ...web.statuses);
    rawPool = [...ia.candidates, ...wiki.candidates, ...jikan.candidates, ...web.candidates];
    modeBoost = 'serendipity';
  } else if (payload.mode === 'hidden_gems') {
    const q1 = intent.searchQueries[0] || effectiveQuery;
    const [ia, wd, wiki, jikan, web] = await Promise.all([
      searchInternetArchive(q1, payload.filters.category, env, budget, 6),
      searchWikidata(`${q1} independent`, payload.filters.category, env, budget, 6),
      searchWikipedia(`${q1} independent film OR cult`, payload.filters.category, env, budget, 6),
      searchJikan(q1, env, budget, 5),
      webSearch.search(`${q1} obscure underrated`, payload.filters.category, env, budget),
    ]);
    statuses.push(ia.status, wd.status, wiki.status, jikan.status, ...web.statuses);
    rawPool = [...ia.candidates, ...wd.candidates, ...wiki.candidates, ...jikan.candidates, ...web.candidates];
    modeBoost = 'obscurity';
  } else if (payload.mode === 'mood_finder') {
    const moodTerms = [overrides.temporaryMood, payload.filters.mood, ...intent.moods].filter(Boolean).join(' ');
    const moodQuery = `${moodTerms} ${intent.searchQueries[0] || effectiveQuery}`.trim();
    const [wiki, tv, jikan, tmdb] = await Promise.all([
      searchWikipedia(moodQuery, payload.filters.category, env, budget, 7),
      searchTVMaze(moodTerms || effectiveQuery, env, budget, 6),
      searchJikan(moodQuery, env, budget, 5),
      searchOptionalTmdb(moodQuery, env, budget, 5),
    ]);
    statuses.push(wiki.status, tv.status, jikan.status, tmdb.status);
    rawPool = [...wiki.candidates, ...tv.candidates, ...jikan.candidates, ...tmdb.candidates];
    modeBoost = 'mood';
  } else if (payload.mode === 'explore') {
    const presetQueries = EXPLORE_PRESETS[payload.explorePreset || 'forgotten_cartoons'] || [effectiveQuery];
    const facetQuery = [
      presetQueries[0],
      payload.filters.country,
      payload.filters.releasePeriod?.replace(/_/g, ' '),
      payload.filters.genre,
    ]
      .filter(Boolean)
      .join(' ');
    const [wiki, ia, tv, jikan, web] = await Promise.all([
      searchWikipedia(facetQuery, payload.filters.category, env, budget, 6),
      searchInternetArchive(facetQuery, payload.filters.category, env, budget, 6),
      searchTVMaze(facetQuery, env, budget, 5),
      searchJikan(facetQuery, env, budget, 5),
      webSearch.search(facetQuery, payload.filters.category, env, budget),
    ]);
    statuses.push(wiki.status, ia.status, tv.status, jikan.status, ...web.statuses);
    rawPool = [...wiki.candidates, ...ia.candidates, ...tv.candidates, ...jikan.candidates, ...web.candidates];
    modeBoost = 'obscurity';
  } else {
    // quick_picks: Fast parallel multi-source curation
    const q = intent.searchQueries[0] || effectiveQuery;
    const isCreatorCategory = ['youtube_videos', 'online_creator_content', 'web_series', 'educational_videos'].includes(
      payload.filters.category,
    );
    const [wiki, tv, jikan, ia, tmdb, yt, web] = await Promise.all([
      searchWikipedia(q, payload.filters.category, env, budget, 7),
      searchTVMaze(q, env, budget, 6),
      searchJikan(q, env, budget, 5),
      searchInternetArchive(q, payload.filters.category, env, budget, 4),
      searchOptionalTmdb(q, env, budget, 5),
      isCreatorCategory
        ? searchOptionalYouTube(q, env, budget, 5)
        : Promise.resolve({
            candidates: [],
            status: {
              provider: 'YouTube Data API (Optional)',
              category: 'optional_api' as const,
              status: 'unconfigured' as const,
              resultCount: 0,
            },
          }),
      isCreatorCategory
        ? webSearch.search(q, payload.filters.category, env, budget)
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
    modeBoost = 'balanced';
  }

  const allowFranchises = /\b(franchise|cinematic universe)\b/i.test(effectiveQuery);
  const queryTerms = effectiveQuery
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);

  const deduped = mergeRawCandidates(rawPool);
  const filtered = deduped.filter((c) => {
    if (checkCandidateExcluded(c, ctx, payload.filters, intent.avoid, []) !== null) return false;
    const val = validateWatchableCandidate(c, {
      allowFranchises,
      requestedCategory: payload.filters.category,
      anchorTitles: intent.anchorTitles,
      queryTerms,
    });
    return val.valid;
  });

  const ranked = await rankWithNimOrFallback(
    nim,
    payload.mode,
    effectiveQuery,
    intent,
    filtered,
    ctx,
    payload.filters,
    modeBoost,
    budget,
    {reason: intentFallbackReason, type: intentErrorType},
    8,
  );

  const runId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const providerUsed = ranked.fallbackUsed ? intentProvider : ranked.providerLabel;
  const fallbackReason = ranked.fallbackReason || intentFallbackReason;
  const diagnostics: AiDiagnostics = {
    configuredModel: nim.modelName,
    activeProvider: providerUsed,
    nimConfigured: nim.isConfigured,
    fallbackUsed: ranked.fallbackUsed,
    fallbackReason,
    nimErrorType: ranked.nimErrorType || intentErrorType,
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
      payload.filters.category,
      payload.filters.customCategoryDetail || null,
      JSON.stringify(payload.filters),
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
    fallbackUsed: ranked.fallbackUsed,
    fallbackReason,
    diagnostics,
    sourcesConsulted: statuses,
    results: ranked.results,
    editorialNote: ranked.editorialNote,
    createdAt,
  };
}
