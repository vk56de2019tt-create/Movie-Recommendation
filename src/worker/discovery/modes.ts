import type {
  AiDiagnostics,
  DiscoveredTitle,
  DiscoveryFilters,
  DiscoveryMode,
  DiscoveryResponse,
  ExclusionDiagnosticCounts,
  InterpretedIntent,
  NimRoleAttemptDiagnostic,
  PipelineStageCounts,
  ProviderStatusCategory,
  SourceProviderStatus,
  StageTimingsMs,
  TemporaryOverrides,
} from '../../shared/types';
import {resolveRuntimeConfig} from '../config';
import {RequestBudget, type WorkerEnv} from '../env';
import {NimClient, type NimErrorType} from '../nim';
import {
  classifyCandidateKind,
  classifyMediaType,
  isCrediblyVerifiedBySources,
  matchesRequestedCategory,
  validateWatchableCandidate,
} from '../sources/candidateValidator';
import {computeVerificationFields} from '../../shared/discoveryResults';
import {
  REELMARK_RUBRIC_VERSION,
  buildDiscoveryAnalysisSystemPrompt,
  buildDiscoveryRankingSystemPrompt,
} from './rubric';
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
import {interleaveCandidatesBySource, mergeRawCandidates, type RawCandidate} from '../sources/types';
import {WebSearchAdapter} from '../sources/webSearchAdapter';
import {
  assessHardConstraints,
  buildGroundedSummary,
  checkCandidateExcluded,
  computeEvidenceScore,
  constrainModelScoresToEvidence,
  deduplicateDiscoveredTitles,
  deterministicInterpretPrompt,
  deterministicScoreAndFormat,
  evidenceFitFactors,
  evidenceRationale,
  hasActiveHardConstraints,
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
  creator_essays: ['video essay web series', 'youtube documentary series'],
  archival_cinema: ['archival experimental film 1960s 1970s', 'public domain cult film'],
};

const SURPRISE_GENERIC_WORDS = new Set([
  'good', 'great', 'best', 'nice', 'cool', 'fun', 'movie', 'movies', 'film', 'films',
  'show', 'shows', 'series', 'watch', 'anything', 'something', 'surprise', 'recommend',
  'recommendations', 'for', 'the', 'and', 'with', 'tonight', 'today', 'please',
]);

export function shouldSearchJikan(
  query: string,
  filters: DiscoveryFilters,
  mode: DiscoveryMode,
  explorePreset?: string,
): boolean {
  const lower = query.toLowerCase();
  if (filters.category === 'anime' || filters.category === 'animated_series' || filters.category === 'cartoons') {
    return true;
  }
  if (filters.animationStyle === 'animation' || filters.animationStyle === 'hybrid') {
    return true;
  }
  if (filters.animationStyle === 'live_action') {
    return false;
  }
  if (
    [
      'television_series',
      'documentaries',
      'miniseries',
      'web_series',
      'independent_films',
      'youtube_videos',
      'online_creator_content',
      'educational_videos',
    ].includes(filters.category)
  ) {
    return /\b(?:anime|manga|studio ghibli|japanese animation)\b/.test(lower);
  }
  if (mode === 'explore' && explorePreset && ['forgotten_cartoons', 'indie_animation'].includes(explorePreset)) {
    return true;
  }
  if (/\b(?:anime|manga|animated|animation|cartoon|studio ghibli|miyazaki|japan|japanese)\b/.test(lower)) {
    return true;
  }
  return mode === 'surprise_me' && filters.category === 'everything';
}

function skippedJikanResult(): {candidates: RawCandidate[]; status: SourceProviderStatus} {
  return {
    candidates: [],
    status: {
      provider: 'Jikan (MAL)',
      category: 'structured_catalog',
      status: 'not_run',
      statusCategory: 'not_run',
      resultCount: 0,
    },
  };
}

function pickDistinctQueries(candidates: Array<string | undefined | null>, limit = 4): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const clean = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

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
  nimAttempt?: NimRoleAttemptDiagnostic;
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

  const systemPrompt = buildDiscoveryAnalysisSystemPrompt();

  const userPrompt = `Mode: ${mode}
Category: ${filters.category}${filters.customCategoryDetail ? ` (${filters.customCategoryDetail})` : ''}
Query: ${query}
Optional Filters: ${JSON.stringify(filters)}
Temporary Overrides: ${JSON.stringify(overrides)}
${tasteContext}
Hard Exclusions (avoid): ${ctx.exclusions.map((e) => e.value).join(', ') || 'none'}`;

  const res = await analysisNim.completeJson<Partial<InterpretedIntent>>(systemPrompt, userPrompt, budget, {
    timeoutMs: 18000,
  });

  const emptyButValid = res.ok && !res.data;
  const resolvedStatusCategory: ProviderStatusCategory = emptyButValid
    ? 'zero_results'
    : (res.statusCategory || (res.ok ? 'ok' : 'invalid_response'));
  const nimAttempt: NimRoleAttemptDiagnostic = {
    role: 'analysis',
    primaryModel: res.primaryModel || analysisNim.modelName,
    modelUsed: res.modelUsed,
    fallbackModelUsed: res.fallbackModelUsed,
    statusCategory: resolvedStatusCategory,
    latencyMs: res.latencyMs,
    attemptCount: res.attemptCount ?? 1,
    ok: Boolean(res.ok && res.data),
    reasoningEnabled: res.reasoningEnabled,
    reasoningBudget: res.reasoningBudget,
    maxTokens: res.maxTokens,
    finishReason: res.finishReason,
    promptTokens: res.promptTokens,
    completionTokens: res.completionTokens,
    reasoningTokens: res.reasoningTokens,
    totalTokens: res.totalTokens,
  };

  if (!res.ok || !res.data) {
    return {
      intent: fallback,
      providerLabel: res.providerLabel,
      analysisSuccess: false,
      statusCategory: resolvedStatusCategory,
      latencyMs: res.latencyMs,
      fallbackReason: emptyButValid
        ? 'NVIDIA NIM analysis returned a valid but empty interpretation; deterministic intent used.'
        : res.errorMessage,
      errorType: emptyButValid ? undefined : res.errorType,
      nimAttempt,
    };
  }

  const sanitizeNimSearchQuery = (raw: string): string =>
    raw
      .replace(/\bsite:\S+/gi, '')
      .replace(/^list\s+of\s+/i, '')
      .replace(/\b(?:runtime\s*)?(?:under|over|less\s+than|more\s+than)\s+\d+\s*(?:min(?:utes?)?|m)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

  const nimMoods = asStringArray(res.data.moods);
  const nimGenres = asStringArray(res.data.genres);
  const nimThemes = asStringArray(res.data.themes);
  const nimSearchQueries = asStringArray(res.data.searchQueries)
    .map(sanitizeNimSearchQuery)
    .filter((q) => q.length >= 3);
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
    nimAttempt,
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
  nimAttempt?: NimRoleAttemptDiagnostic;
  submittedToNimCount: number;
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
          ? 'No candidates passed active filters, hard constraints, and exclusions.'
          : 'Ranked using deterministic evidence scoring and your active taste profile.',
      providerLabel: 'deterministic-metadata-fallback',
      rankingSuccess: false,
      statusCategory: !rankingNim.isConfigured ? 'unconfigured' : 'zero_results',
      fallbackUsed: !rankingNim.isConfigured,
      fallbackReason: reason,
      nimErrorType: !rankingNim.isConfigured ? 'unconfigured' : undefined,
      submittedToNimCount: 0,
    };
  }

  const rankPool = candidates.slice(0, 32);
  const compactCandidates = rankPool.map((c, idx) => ({
    index: idx,
    title: c.title,
    year: c.year,
    category: classifyMediaType(c.title, c.description, c.categoryHint),
    candidateKind: classifyCandidateKind(c),
    runtimeMinutes: c.runtimeMinutes,
    country: c.country,
    language: c.language,
    creators: c.creators,
    format: c.format,
    genres: c.genres.slice(0, 6),
    themes: c.themes.slice(0, 6),
    moods: c.moods.slice(0, 6),
    popularityHint: c.popularityHint,
    sources: c.sources.map((s) => s.source),
    description: c.description.slice(0, 1200),
  }));

  const systemPrompt = buildDiscoveryRankingSystemPrompt();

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
      superficialOnly?: boolean;
      uncertaintyNote?: string;
    }>;
    noFitReason?: string;
  }>(systemPrompt, userPrompt, budget, {timeoutMs: 28000});

  const nimAttempt: NimRoleAttemptDiagnostic = {
    role: 'ranking',
    primaryModel: res.primaryModel || rankingNim.modelName,
    modelUsed: res.modelUsed,
    fallbackModelUsed: res.fallbackModelUsed,
    statusCategory: res.statusCategory || (res.ok ? 'ok' : 'invalid_response'),
    latencyMs: res.latencyMs,
    attemptCount: res.attemptCount ?? 1,
    ok: res.ok,
    reasoningEnabled: res.reasoningEnabled,
    reasoningBudget: res.reasoningBudget,
    maxTokens: res.maxTokens,
    finishReason: res.finishReason,
    promptTokens: res.promptTokens,
    completionTokens: res.completionTokens,
    reasoningTokens: res.reasoningTokens,
    totalTokens: res.totalTokens,
  };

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
      nimAttempt,
      submittedToNimCount: compactCandidates.length,
    };
  }

  if (!res.data?.picks?.length) {
    const reason =
      (typeof res.data?.noFitReason === 'string' && res.data.noFitReason.trim()) ||
      'NVIDIA NIM returned a valid empty ranking: no candidate met its evidence bar.';
    return {
      results: deterministic,
      editorialNote:
        deterministic.length > 0
          ? `NIM returned zero grounded picks (${reason}). Showing deterministic evidence matches below.`
          : `No candidates qualified (${reason}).`,
      providerLabel: res.providerLabel,
      rankingSuccess: false,
      statusCategory: 'zero_results',
      latencyMs: res.latencyMs,
      fallbackUsed: true,
      fallbackReason: reason,
      nimAttempt: {...nimAttempt, ok: true, statusCategory: 'zero_results'},
      submittedToNimCount: compactCandidates.length,
    };
  }

  const seenIndices = new Set<number>();
  let validIndexCount = 0;
  const groundedWithConstraintStatus: Array<{item: DiscoveredTitle; unverifiedCount: number}> = [];

  for (const pick of res.data.picks) {
    if (
      typeof pick.index !== 'number' ||
      !Number.isInteger(pick.index) ||
      pick.index < 0 ||
      pick.index >= compactCandidates.length ||
      seenIndices.has(pick.index)
    ) {
      continue;
    }
    seenIndices.add(pick.index);
    validIndexCount += 1;
    const raw = rankPool[pick.index];
    const classified = classifyMediaType(raw.title, raw.description, raw.categoryHint);
    const constraintAssessment = assessHardConstraints(raw, constraints);
    if (constraintAssessment.violation) continue;
    const detBreak = computeEvidenceScore(raw, query, evidenceIntent, ctx, filters, modeBoost);
    const modelScores = validateModelEvidenceScores({
      premiseSimilarity: pick.premiseSimilarity,
      genreAlignment: pick.genreAlignment,
      narrativeSimilarity: pick.narrativeSimilarity,
      characterSimilarity: pick.characterSimilarity,
      moodAtmosphere: pick.moodAtmosphere,
    });
    if (!modelScores) continue;

    const breakdown = constrainModelScoresToEvidence(modelScores, detBreak, {
      superficialOnly: Boolean(pick.superficialOnly),
    });
    const rawScore = sumMatchScoreBreakdown(breakdown);
    const confidence = breakdown.confidence;
    if (rawScore < 7 || (breakdown.evidenceDetails || []).length === 0) continue;

    const unverified = constraintAssessment.unverified;
    const caveats = unverified.map((item) => `${item} not confirmed in retrieved metadata; hard constraint remains unverified.`);
    const uncertaintyNote = typeof pick.uncertaintyNote === 'string' && pick.uncertaintyNote.trim() ? [pick.uncertaintyNote.trim()] : [];
    const rationale = [evidenceRationale(breakdown), ...caveats].join(' ');
    const fitFactors = [...evidenceFitFactors(breakdown), ...caveats, ...uncertaintyNote];
    const verification = computeVerificationFields(
      isCrediblyVerifiedBySources(raw.title, classified, raw.sources),
      unverified,
    );

    groundedWithConstraintStatus.push({
      unverifiedCount: unverified.length,
      item: {
        itemKey: raw.normalizedKey,
        title: raw.title,
        category: classified,
        candidateKind: classifyCandidateKind(raw),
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
        rationale,
        fitFactors,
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
        ...verification,
      },
    });
  }

  groundedWithConstraintStatus.sort((a, b) => {
    const aHasUnverified = a.unverifiedCount > 0 ? 1 : 0;
    const bHasUnverified = b.unverifiedCount > 0 ? 1 : 0;
    if (aHasUnverified !== bHasUnverified) return aHasUnverified - bHasUnverified;
    return b.item.matchScore - a.item.matchScore;
  });

  const finalGrounded = deduplicateDiscoveredTitles(
    recheckDiscoveredTitles(
      groundedWithConstraintStatus.map((entry) => entry.item),
      constraints,
    ),
  );
  if (finalGrounded.length === 0) {
    if (validIndexCount === 0) {
      const reason = 'NIM ranking returned only invalid or duplicate candidate indices.';
      return {
        results: deterministic,
        editorialNote: `Ranked via deterministic evidence scoring (${reason}).`,
        providerLabel: 'deterministic-metadata-fallback',
        rankingSuccess: false,
        statusCategory: 'invalid_response',
        latencyMs: res.latencyMs,
        fallbackUsed: true,
        fallbackReason: reason,
        nimErrorType: 'invalid_response',
        nimAttempt: {...nimAttempt, ok: false, statusCategory: 'invalid_response'},
        submittedToNimCount: compactCandidates.length,
      };
    }
    const reason =
      'NIM returned valid candidate picks, all of which failed Ms. Carter\'s App deterministic evidence or constraint thresholds.';
    return {
      results: deterministic,
      editorialNote:
        deterministic.length > 0
          ? `NIM picks lacked sufficient retrieved evidence (${reason}). Showing deterministic evidence matches below.`
          : `No candidates met Ms. Carter's App minimum evidence or hard-constraint requirements (${reason}).`,
      providerLabel: 'deterministic-metadata-fallback',
      rankingSuccess: false,
      statusCategory: 'valid_model_response_all_candidates_rejected_by_evidence_gate',
      latencyMs: res.latencyMs,
      fallbackUsed: true,
      fallbackReason: reason,
      // Local rejection of a valid model response is NOT a technical NIM error.
      nimAttempt: {
        ...nimAttempt,
        ok: true,
        statusCategory: 'valid_model_response_all_candidates_rejected_by_evidence_gate',
      },
      submittedToNimCount: compactCandidates.length,
    };
  }

  return {
    results: finalGrounded.slice(0, limit),
    editorialNote: 'NVIDIA NIM ranked candidates using scores capped by retrieved evidence.',
    providerLabel: res.providerLabel,
    rankingSuccess: true,
    statusCategory: res.statusCategory || 'ok',
    latencyMs: res.latencyMs,
    fallbackUsed: false,
    nimAttempt: {...nimAttempt, ok: true, statusCategory: res.statusCategory || 'ok'},
    submittedToNimCount: compactCandidates.length,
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

  const requestStartedAt = Date.now();
  const stageTimingsMs: StageTimingsMs = {};
  const nimRoleAttempts: NimRoleAttemptDiagnostic[] = [];
  const exclusionCounts: ExclusionDiagnosticCounts = {
    totalCandidatesConsidered: 0,
    hardConstraintViolations: 0,
    insufficientMetadataExcluded: 0,
    validationRejected: 0,
    otherExcluded: 0,
  };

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
  const ctxStarted = Date.now();
  const ctx = await loadWorkspaceDiscoveryContext(env.DB, workspaceId, overrides);
  stageTimingsMs.contextLoad = Date.now() - ctxStarted;

  const effectiveQuery =
    payload.query.trim() ||
    (payload.mode === 'surprise_me'
      ? SURPRISE_SEEDS[Math.floor(Math.random() * SURPRISE_SEEDS.length)]
      : payload.mode === 'explore'
        ? (EXPLORE_PRESETS[payload.explorePreset || 'forgotten_cartoons'] || EXPLORE_PRESETS.forgotten_cartoons)[0]
        : 'critically acclaimed independent film or series');

  const intentStarted = Date.now();
  const intentOutcome = await interpretWithNimOrFallback(
    nim,
    payload.mode,
    effectiveQuery,
    filters,
    overrides,
    ctx,
    budget,
  );
  stageTimingsMs.intentInterpretation = Date.now() - intentStarted;
  stageTimingsMs.nimAnalysis = intentOutcome.latencyMs;
  if (intentOutcome.nimAttempt) {
    nimRoleAttempts.push(intentOutcome.nimAttempt);
  }
  const intent = intentOutcome.intent;
  const evidenceIntent = deterministicInterpretPrompt(effectiveQuery, filters.category, filters, overrides);

  const statuses: SourceProviderStatus[] = [];
  const rawPoolGroups: RawCandidate[][] = [];
  let modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity' = 'balanced';
  const useJikan = shouldSearchJikan(effectiveQuery, filters, payload.mode, payload.explorePreset);
  const decadeHint =
    hardConstraints.yearMin && hardConstraints.yearMax && hardConstraints.yearMax - hardConstraints.yearMin <= 15
      ? `${hardConstraints.yearMin}s`
      : hardConstraints.yearMin && hardConstraints.yearMax && hardConstraints.yearMin === hardConstraints.yearMax
        ? `${hardConstraints.yearMin}`
        : '';
  const constraintTail = [decadeHint, hardConstraints.country].filter(Boolean).join(' ');

  const fetchStarted = Date.now();
  if (payload.mode === 'surprise_me') {
    const randomSeed = SURPRISE_SEEDS[Math.floor(Math.random() * SURPRISE_SEEDS.length)];
    const meaningfulTokens = payload.query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !SURPRISE_GENERIC_WORDS.has(t));
    const hasSpecificIntent = meaningfulTokens.length > 0 || hasActiveHardConstraints(hardConstraints);
    const seedQuery = hasSpecificIntent
      ? `${payload.query.trim()} obscure`.trim()
      : /\b(?:fun|funny|comedy|light|upbeat|entertaining)\b/i.test(payload.query)
        ? 'acclaimed comedy adventure film series'
        : filters.category === 'movies' || /\b(?:movie|film)\b/i.test(payload.query)
          ? 'acclaimed independent feature film'
          : randomSeed;
    const [ia, wiki, tv, jikan, web] = await Promise.all([
      sources.searchInternetArchive(seedQuery, filters.category, env, budget, 6),
      sources.searchWikipedia(seedQuery, filters.category, env, budget, 6),
      sources.searchTVMaze(seedQuery, env, budget, 6),
      useJikan ? sources.searchJikan(seedQuery, env, budget, 5) : Promise.resolve(skippedJikanResult()),
      sources.searchWeb(`${seedQuery} hidden gem`, filters.category, env, budget),
    ]);
    statuses.push(ia.status, wiki.status, tv.status, jikan.status, ...web.statuses);
    rawPoolGroups.push(ia.candidates, wiki.candidates, tv.candidates, jikan.candidates, web.candidates);
    modeBoost = 'serendipity';
  } else if (payload.mode === 'hidden_gems') {
    const cleanedAngles = pickDistinctQueries(
      intent.searchQueries.map((q) =>
        q
          .replace(/\b(?:overlooked|hidden|gems?|underrated)\b/gi, '')
          .replace(/\s+/g, ' ')
          .trim(),
      ),
      4,
    );
    const qBase = cleanedAngles[0] || effectiveQuery;
    const q1 =
      constraintTail && !qBase.toLowerCase().includes(constraintTail.toLowerCase())
        ? `${qBase} ${constraintTail}`.trim()
        : qBase;
    const altQuery = cleanedAngles.find((candidateQ) => candidateQ.toLowerCase() !== qBase.toLowerCase());
    const thirdQuery = cleanedAngles.find(
      (candidateQ) => candidateQ.toLowerCase() !== qBase.toLowerCase() && candidateQ.toLowerCase() !== (altQuery || '').toLowerCase(),
    );
    const isSeriesTarget = ['television_series', 'animated_series', 'miniseries', 'anime', 'cartoons', 'everything'].includes(
      filters.category,
    );
    const wikiQuery = isSeriesTarget ? q1 : constraintTail ? `${q1} film` : `${q1} film OR cult`;
    const webSuffix = isSeriesTarget ? 'underrated series' : 'underrated film';
    const [ia, wd, wiki, tv, jikan, web] = await Promise.all([
      sources.searchInternetArchive(q1, filters.category, env, budget, 6),
      sources.searchWikidata(altQuery || q1, filters.category, env, budget, 6),
      sources.searchWikipedia(wikiQuery, filters.category, env, budget, 6),
      isSeriesTarget
        ? sources.searchTVMaze(altQuery || q1, env, budget, 6)
        : Promise.resolve({
            candidates: [] as RawCandidate[],
            status: {
              provider: 'TVMaze',
              category: 'structured_catalog' as const,
              status: 'not_run' as const,
              statusCategory: 'not_run' as const,
              resultCount: 0,
            },
          }),
      useJikan ? sources.searchJikan(q1, env, budget, 5) : Promise.resolve(skippedJikanResult()),
      sources.searchWeb(`${thirdQuery || altQuery || q1} ${webSuffix}`, filters.category, env, budget),
    ]);
    statuses.push(ia.status, wd.status, wiki.status, tv.status, jikan.status, ...web.statuses);
    rawPoolGroups.push(ia.candidates, wd.candidates, wiki.candidates, tv.candidates, jikan.candidates, web.candidates);
    if (altQuery && altQuery.toLowerCase() !== wikiQuery.toLowerCase() && budget.canSpend(1)) {
      const extraWiki = await sources.searchWikipedia(altQuery, filters.category, env, budget, 5);
      statuses.push(extraWiki.status);
      rawPoolGroups.push(extraWiki.candidates);
    }
    modeBoost = 'obscurity';
  } else if (payload.mode === 'mood_finder') {
    const moodTerms = [overrides.temporaryMood, filters.mood, ...intent.moods].filter(Boolean).join(' ');
    const distinctAngles = pickDistinctQueries([intent.searchQueries[0], ...intent.searchQueries.slice(1), effectiveQuery], 4);
    const moodQuery = `${moodTerms} ${distinctAngles[0] || effectiveQuery}`.trim();
    const altQuery = distinctAngles.find((candidateQ) => candidateQ.toLowerCase() !== (distinctAngles[0] || '').toLowerCase());
    const [wiki, tv, jikan, tmdb, web] = await Promise.all([
      sources.searchWikipedia(moodQuery, filters.category, env, budget, 7),
      sources.searchTVMaze(altQuery || moodTerms || effectiveQuery, env, budget, 6),
      useJikan ? sources.searchJikan(moodQuery, env, budget, 5) : Promise.resolve(skippedJikanResult()),
      sources.searchOptionalTmdb(moodQuery, env, budget, 5),
      sources.searchWeb(`${altQuery || moodQuery} film OR series`, filters.category, env, budget),
    ]);
    statuses.push(wiki.status, tv.status, jikan.status, tmdb.status, ...web.statuses);
    rawPoolGroups.push(wiki.candidates, tv.candidates, jikan.candidates, tmdb.candidates, web.candidates);
    if (altQuery && altQuery.toLowerCase() !== moodQuery.toLowerCase() && budget.canSpend(1)) {
      const extraWiki = await sources.searchWikipedia(altQuery, filters.category, env, budget, 5);
      statuses.push(extraWiki.status);
      rawPoolGroups.push(extraWiki.candidates);
    }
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
    const isCreatorExplore = payload.explorePreset === 'creator_essays';
    const [wiki, ia, tv, jikan, yt, web] = await Promise.all([
      sources.searchWikipedia(facetQuery, filters.category, env, budget, 6),
      sources.searchInternetArchive(facetQuery, filters.category, env, budget, 6),
      sources.searchTVMaze(facetQuery, env, budget, 5),
      useJikan ? sources.searchJikan(facetQuery, env, budget, 5) : Promise.resolve(skippedJikanResult()),
      isCreatorExplore
        ? sources.searchOptionalYouTube(facetQuery, env, budget, 5)
        : Promise.resolve({
            candidates: [] as RawCandidate[],
            status: {
              provider: 'YouTube Data API (Optional)',
              category: 'optional_api' as const,
              status: 'not_run' as const,
              statusCategory: 'not_run' as const,
              resultCount: 0,
            },
          }),
      sources.searchWeb(facetQuery, filters.category, env, budget),
    ]);
    statuses.push(wiki.status, ia.status, tv.status, jikan.status, yt.status, ...web.statuses);
    rawPoolGroups.push(wiki.candidates, ia.candidates, tv.candidates, jikan.candidates, yt.candidates, web.candidates);
    modeBoost = 'obscurity';
  } else {
    // quick_picks: Fast parallel multi-source curation with genuinely distinct query angles
    const distinctAngles = pickDistinctQueries([...intent.searchQueries, effectiveQuery], 5);
    const baseQ = distinctAngles[0] || effectiveQuery;
    const categoryQueryTag =
      filters.category === 'miniseries' && !/\bminiseries|mini-series|limited series\b/i.test(baseQ)
        ? 'miniseries'
        : filters.category === 'short_films' && !/\bshort\b/i.test(baseQ)
          ? 'short film'
          : filters.category === 'documentaries' && !/\bdocumentar/i.test(baseQ)
            ? 'documentary'
            : filters.category === 'animated_series' && !/\banimated|animation|cartoon\b/i.test(baseQ)
              ? 'animated series'
              : '';
    const q = categoryQueryTag ? `${baseQ} ${categoryQueryTag}`.trim() : baseQ;
    const altAngle1 = distinctAngles[1];
    const altAngle2 = distinctAngles[2];
    const isCreatorCategory = ['youtube_videos', 'online_creator_content', 'web_series', 'educational_videos'].includes(
      filters.category,
    );
    const catalogShortQuery =
      pickDistinctQueries(
        [
          [intent.animationStyle === 'animated' || /\banimated|animation\b/i.test(effectiveQuery) ? 'animated' : '', intent.genres[0]]
            .filter(Boolean)
            .join(' '),
          intent.genres[0],
          intent.moods[0],
          altAngle1,
          q,
        ],
        1,
      )[0] || q;
    const [wiki, tv, wd, jikan, ia, tmdb, yt, web] = await Promise.all([
      sources.searchWikipedia(q, filters.category, env, budget, 7),
      sources.searchTVMaze(catalogShortQuery, env, budget, 6),
      sources.searchWikidata(altAngle2 || catalogShortQuery, filters.category, env, budget, 5),
      useJikan ? sources.searchJikan(catalogShortQuery, env, budget, 5) : Promise.resolve(skippedJikanResult()),
      sources.searchInternetArchive(altAngle1 || q, filters.category, env, budget, 4),
      sources.searchOptionalTmdb(q, env, budget, 5),
      isCreatorCategory
        ? sources.searchOptionalYouTube(q, env, budget, 5)
        : Promise.resolve({
            candidates: [],
            status: {
              provider: 'YouTube Data API (Optional)',
              category: 'optional_api' as const,
              status: runtimeCfg.youtube.configured ? ('not_run' as const) : ('unconfigured' as const),
              statusCategory: runtimeCfg.youtube.configured ? ('not_run' as const) : ('unconfigured' as const),
              resultCount: 0,
            },
          }),
      sources.searchWeb(q, filters.category, env, budget),
    ]);
    statuses.push(wiki.status, tv.status, wd.status, jikan.status, ia.status, tmdb.status, yt.status, ...web.statuses);
    rawPoolGroups.push(
      wiki.candidates,
      tv.candidates,
      wd.candidates,
      jikan.candidates,
      ia.candidates,
      tmdb.candidates,
      yt.candidates,
      web.candidates,
    );
    // Run additional distinct Wikipedia / TVMaze angles without repeating identical calls
    if (altAngle1 && altAngle1.toLowerCase() !== q.toLowerCase() && budget.canSpend(2)) {
      const extraWiki = await sources.searchWikipedia(altAngle1, filters.category, env, budget, 6);
      statuses.push(extraWiki.status);
      rawPoolGroups.push(extraWiki.candidates);
    }
    if (altAngle2 && altAngle2.toLowerCase() !== q.toLowerCase() && altAngle2.toLowerCase() !== (altAngle1 || '').toLowerCase() && budget.canSpend(2)) {
      const extraWiki2 = await sources.searchWikipedia(altAngle2, filters.category, env, budget, 5);
      statuses.push(extraWiki2.status);
      rawPoolGroups.push(extraWiki2.candidates);
    }
    if (tv.candidates.length === 0 && budget.canSpend(1)) {
      const tvKeyword = intent.genres[0] || intent.themes.find((t) => t.length >= 4) || intent.moods[0];
      if (tvKeyword && tvKeyword.toLowerCase() !== catalogShortQuery.toLowerCase()) {
        const extraTv = await sources.searchTVMaze(tvKeyword, env, budget, 5);
        statuses.push(extraTv.status);
        rawPoolGroups.push(extraTv.candidates);
      }
    }
    modeBoost = 'balanced';
  }
  stageTimingsMs.providerFetch = Date.now() - fetchStarted;

  const allowFranchises = /\b(franchise|cinematic universe)\b/i.test(effectiveQuery);
  const queryTerms = effectiveQuery
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);

  const dedupStarted = Date.now();
  const deduped = interleaveCandidatesBySource(rawPoolGroups);
  stageTimingsMs.dedupNormalization = Date.now() - dedupStarted;

  const isCreatorOrCustomCategory =
    ['youtube_videos', 'online_creator_content', 'web_series', 'educational_videos', 'other'].includes(
      filters.category,
    ) || Boolean(filters.customCategoryDetail);
  const enrichStarted = Date.now();
  const enrichIndices: number[] = [];
  for (let i = 0; i < deduped.length && enrichIndices.length < 10; i += 1) {
    const next = deduped[i];
    const isWiki = next.sources.some((s) => s.source === 'Wikipedia');
    const needsLeadCheck =
      next.categoryHint === 'unknown' ||
      next.description.length < 360 ||
      !/\b(?:is|was)\s+a\s+(?:\d{4}\s+)?(?:[a-z-]+\s+){0,4}(?:film|movie|television series|tv series|miniseries|documentary|animated|anime|short film|web series)\b/i.test(
        next.description.slice(0, 180),
      );
    if (isWiki && needsLeadCheck) {
      enrichIndices.push(i);
    }
  }
  const enriched = [...deduped];
  for (let i = 0; i < enrichIndices.length; i += 4) {
    const batch = enrichIndices.slice(i, i + 4);
    await Promise.all(
      batch.map(async (idx) => {
        if (!budget.canSpend(1)) return;
        const cand = enriched[idx];
        const wikiSrc = cand.sources.find((s) => s.source === 'Wikipedia');
        const sum = await sources.investigateWikipediaPage(wikiSrc?.title || cand.title, env, budget);
        if (sum?.extract) {
          enriched[idx] = {
            ...cand,
            description: sum.extract.length > cand.description.length ? sum.extract : cand.description,
            categoryHint: classifyMediaType(cand.title, sum.extract, 'unknown'),
            posterUrl: cand.posterUrl || sum.image || null,
          };
        }
      }),
    );
  }
  stageTimingsMs.candidateEnrichment = Date.now() - enrichStarted;

  const filterStarted = Date.now();
  const applyFilters = (candidates: RawCandidate[]): RawCandidate[] =>
    candidates.filter((c) => {
      exclusionCounts.totalCandidatesConsidered += 1;
      const exclusionReason = checkCandidateExcluded(c, ctx, filters, intent.avoid, [], hardConstraints);
      if (exclusionReason !== null) {
        if (assessHardConstraints(c, hardConstraints).violation) {
          exclusionCounts.hardConstraintViolations += 1;
        } else {
          exclusionCounts.otherExcluded += 1;
        }
        return false;
      }
      const val = validateWatchableCandidate(c, {
        allowFranchises,
        requestedCategory: filters.category,
        anchorTitles: intent.anchorTitles,
        queryTerms,
      });
      if (!val.valid) {
        exclusionCounts.validationRejected += 1;
        return false;
      }
      if (
        val.classifiedCategory === 'unknown' &&
        (c.sources.every((s) => s.source === 'Wikipedia' || s.source === 'Wikipedia Summary') ||
          (!isCreatorOrCustomCategory && !isCrediblyVerifiedBySources(c.title, val.classifiedCategory, c.sources)))
      ) {
        exclusionCounts.validationRejected += 1;
        return false;
      }
      if (!matchesRequestedCategory(val.classifiedCategory, filters.category, c.format)) {
        exclusionCounts.validationRejected += 1;
        return false;
      }
      return true;
    });

  const rawRetrievedCountBase = rawPoolGroups.reduce((sum, grp) => sum + grp.length, 0);
  let totalRawRetrieved = rawRetrievedCountBase;
  let totalDedupedUnique = deduped.length;

  let filtered = applyFilters(enriched);

  // Last-resort broadening: preserve active constraints (decade, country, category, explore preset)
  // so constrained or creator searches still surface real, matching titles.
  if (filtered.length === 0 && budget.canSpend(1)) {
    const categoryNoun =
      filters.category === 'television_series'
        ? 'television series'
        : filters.category === 'miniseries'
          ? 'miniseries'
          : filters.category === 'short_films'
            ? 'short film'
            : filters.category === 'animated_series'
              ? 'animated series'
              : filters.category === 'documentaries'
                ? 'documentary'
                : filters.category === 'anime'
                  ? 'anime'
                  : filters.category === 'web_series'
                    ? 'web series'
                    : 'film';
    const broadSeed =
      payload.mode === 'explore' && payload.explorePreset === 'creator_essays'
        ? 'video essay web series'
        : [
            hardConstraints.country,
            decadeHint,
            ...intent.genres.slice(0, 2),
            ...intent.moods.slice(0, 1),
          ]
            .filter(Boolean)
            .join(' ')
            .trim();
    const broadQuery = broadSeed
      ? payload.mode === 'explore' && payload.explorePreset === 'creator_essays'
        ? broadSeed
        : `${broadSeed} ${categoryNoun}`
      : `acclaimed ${categoryNoun}`;
    const fallbackSearch = await sources.searchWikipedia(broadQuery, filters.category, env, budget, 6);
    statuses.push(fallbackSearch.status);
    const enrichedFallback = [...fallbackSearch.candidates];
    await Promise.all(
      enrichedFallback.slice(0, 4).map(async (cand, idx) => {
        if (!budget.canSpend(1)) return;
        const wikiSrc = cand.sources.find((s) => s.source === 'Wikipedia');
        const sum = await sources.investigateWikipediaPage(wikiSrc?.title || cand.title, env, budget);
        if (sum?.extract) {
          enrichedFallback[idx] = {
            ...cand,
            description: sum.extract.length > cand.description.length ? sum.extract : cand.description,
            categoryHint: classifyMediaType(cand.title, sum.extract, 'unknown'),
            posterUrl: cand.posterUrl || sum.image || null,
          };
        }
      }),
    );
    const dedupedKeys = new Set(deduped.map((c) => c.normalizedKey));
    const novelFallback = mergeRawCandidates(enrichedFallback).filter((c) => !dedupedKeys.has(c.normalizedKey));
    totalRawRetrieved += fallbackSearch.candidates.length;
    totalDedupedUnique += novelFallback.length;
    filtered = applyFilters(novelFallback);
  }
  stageTimingsMs.constraintFiltering = Date.now() - filterStarted;

  const rankStarted = Date.now();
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
  stageTimingsMs.nimRanking = ranked.latencyMs ?? (Date.now() - rankStarted);
  if (ranked.nimAttempt) {
    nimRoleAttempts.push(ranked.nimAttempt);
  }

  const runId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const rankingUsedFallback = ranked.fallbackUsed || !ranked.rankingSuccess;
  const fallbackUsed = rankingUsedFallback || !intentOutcome.analysisSuccess;
  const providerUsed = rankingUsedFallback ? 'deterministic-metadata-fallback' : ranked.providerLabel;
  const fallbackReason =
    ranked.fallbackReason ||
    intentOutcome.fallbackReason ||
    (!ranked.rankingSuccess
      ? totalRawRetrieved === 0
        ? 'No catalog candidates were returned by active search providers.'
        : filtered.length === 0
          ? 'Retrieved candidates were filtered out by category, validation, or exclusion constraints before NIM ranking.'
          : 'NVIDIA NIM ranking did not run for the filtered candidate pool.'
      : undefined);
  const serperStatus = statuses.find((s) => s.provider === 'Serper Web Search');
  const totalNimLatency =
    (intentOutcome.latencyMs || 0) + (ranked.latencyMs || 0) || undefined;

  const persistStarted = Date.now();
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
  stageTimingsMs.persistence = Date.now() - persistStarted;
  stageTimingsMs.totalRequestMs = Date.now() - requestStartedAt;

  const verifiedCount = ranked.results.filter((r) => r.verifiedBySources).length;
  const discoveryLeadCount = ranked.results.length - verifiedCount;
  const pipelineCounts: PipelineStageCounts = {
    rawRetrieved: totalRawRetrieved,
    dedupedUnique: totalDedupedUnique,
    excludedByWorkspaceOrFilter: exclusionCounts.otherExcluded,
    hardConstraintViolations: exclusionCounts.hardConstraintViolations,
    validationRejected: exclusionCounts.validationRejected,
    passedValidation: filtered.length,
    submittedToNim: ranked.submittedToNimCount,
    verifiedCount,
    discoveryLeadCount,
  };

  const zeroResultEditorial =
    totalRawRetrieved === 0
      ? 'No catalog candidates were retrieved from configured providers for this query.'
      : filtered.length === 0
        ? `Retrieved ${totalRawRetrieved} raw candidates (${totalDedupedUnique} unique), and all failed category, validation, or exclusion filters.`
        : ranked.editorialNote;

  const finalEditorialNote =
    ranked.results.length === 0
      ? zeroResultEditorial
      : verifiedCount === 0
        ? `${ranked.editorialNote} Note: 0 recommendations met full multi-source and constraint verification, so ${discoveryLeadCount} unverified discovery ${discoveryLeadCount === 1 ? 'lead is' : 'leads are'} listed separately.`
        : ranked.editorialNote;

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
    nimErrorType:
      ranked.nimErrorType ||
      (ranked.statusCategory === 'valid_model_response_all_candidates_rejected_by_evidence_gate' ||
      ranked.statusCategory === 'zero_results'
        ? undefined
        : intentOutcome.errorType),
    toolsInvoked: [],
    stageTimingsMs,
    nimRoleAttempts,
    exclusionCounts,
    pipelineCounts,
    rubricVersion: REELMARK_RUBRIC_VERSION,
  };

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
    editorialNote: finalEditorialNote,
    createdAt,
  };
}
