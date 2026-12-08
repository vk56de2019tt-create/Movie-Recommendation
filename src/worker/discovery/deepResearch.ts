import type {
  AiDiagnostics,
  DiscoveredTitle,
  DiscoveryFilters,
  InterpretedIntent,
  NimRoleAttemptDiagnostic,
  PipelineStageCounts,
  ProviderStatusCategory,
  ResearchCandidateView,
  ResearchSessionView,
  ResearchStatus,
  ResearchStepLog,
  SourceLink,
  SourceProviderStatus,
  StageTimingsMs,
  TemporaryOverrides,
  VerificationStatus,
} from '../../shared/types';
import {resolveRuntimeConfig} from '../config';
import {RequestBudget, type WorkerEnv} from '../env';
import {NimClient} from '../nim';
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
import {
  classifyCandidateKind,
  classifyMediaType,
  isCrediblyVerifiedBySources,
  matchesRequestedCategory,
  validateWatchableCandidate,
} from '../sources/candidateValidator';
import {computeVerificationFields} from '../../shared/discoveryResults';
import {REELMARK_RUBRIC_VERSION, buildDeepResearchRankingSystemPrompt} from './rubric';
import {asStringArray} from '../../shared/coerce';
import {interleaveCandidatesBySource, type RawCandidate} from '../sources/types';
import {WebSearchAdapter} from '../sources/webSearchAdapter';
import {
  assessHardConstraints,
  checkCandidateExcluded,
  computeEvidenceScore,
  constrainModelScoresToEvidence,
  deduplicateDiscoveredTitles,
  deterministicInterpretPrompt,
  deterministicScoreAndFormat,
  evidenceFitFactors,
  evidenceRationale,
  loadWorkspaceDiscoveryContext,
  recheckDiscoveredTitles,
  resolveHardConstraints,
  sumMatchScoreBreakdown,
  validateModelEvidenceScores,
  type HardConstraintSet,
} from './contextBuilder';
import {shouldSearchJikan} from './modes';
import {resolveMediaConstraint} from './similarityEngine';

const STAGE_LABELS: Record<number, string> = {
  0: 'Understanding request',
  1: 'Developing search strategy',
  2: 'Searching sources & discovering candidates',
  3: 'Investigating candidates',
  4: 'Verifying information',
  5: 'Comparing results & ranking',
};

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const VALID_VERIFICATION_STATUSES = new Set<VerificationStatus>([
  'fully_verified',
  'catalog_verified_partial_constraints',
  'constraints_verified_discovery_lead',
  'discovery_lead',
]);

function resolvePersistedVerification(row: {
  verified: number;
  catalog_verified?: number | null;
  constraints_verified?: number | null;
  verification_status?: string | null;
  unverified_constraints_json?: string | null;
  fit_factors_json?: string | null;
}): {
  verified: boolean;
  catalogVerified: boolean;
  constraintsVerified: boolean | null;
  verificationStatus: VerificationStatus;
  unverifiedConstraints: string[];
} {
  const hasPersisted =
    row.verification_status !== null &&
    row.verification_status !== undefined ||
    (row.catalog_verified !== null && row.catalog_verified !== undefined);

  if (hasPersisted) {
    const catalogVerified =
      row.catalog_verified !== null && row.catalog_verified !== undefined
        ? Boolean(row.catalog_verified)
        : Boolean(row.verified);
    const constraintsVerified: boolean | null =
      row.constraints_verified === 1 ? true : row.constraints_verified === 0 ? false : null;
    const unverifiedConstraints = safeJsonParse<string[]>(row.unverified_constraints_json, []);
    const computed = computeVerificationFields(catalogVerified, unverifiedConstraints, constraintsVerified === false);
    const verificationStatus =
      row.verification_status && VALID_VERIFICATION_STATUSES.has(row.verification_status as VerificationStatus)
        ? (row.verification_status as VerificationStatus)
        : computed.verificationStatus;
    return {
      verified: catalogVerified && constraintsVerified === true,
      catalogVerified,
      constraintsVerified,
      verificationStatus,
      unverifiedConstraints,
    };
  }

  // Conservative legacy fallback for historical rows created before migration 0003
  const fitFactors = safeJsonParse<string[]>(row.fit_factors_json, []);
  const hasUnverifiedNotes = fitFactors.some((f) => /remains unverified|not confirmed in retrieved metadata/i.test(f));
  const legacyVerified = Boolean(row.verified);
  const catalogVerified = legacyVerified;
  const constraintsVerified: boolean | null = hasUnverifiedNotes ? null : legacyVerified ? true : null;
  return {
    verified: legacyVerified && !hasUnverifiedNotes,
    catalogVerified,
    constraintsVerified,
    verificationStatus: legacyVerified
      ? hasUnverifiedNotes
        ? 'catalog_verified_partial_constraints'
        : 'fully_verified'
      : 'discovery_lead',
    unverifiedConstraints: [],
  };
}

/** Ensures array fields survive round-trips through storage even if a model emitted strings. */
function sanitizeIntent(intent: InterpretedIntent, fallback: InterpretedIntent): InterpretedIntent {
  const arr = (value: unknown, fb: string[]) => {
    const parsed = asStringArray(value);
    return parsed.length ? parsed : fb;
  };
  return {
    ...intent,
    moods: arr(intent.moods, fallback.moods),
    genres: arr(intent.genres, fallback.genres),
    themes: arr(intent.themes, fallback.themes),
    narrativeStyle: arr(intent.narrativeStyle, fallback.narrativeStyle),
    characterArchetypes: arr(intent.characterArchetypes, fallback.characterArchetypes),
    avoid: arr(intent.avoid, fallback.avoid),
    anchorTitles: arr(intent.anchorTitles, fallback.anchorTitles),
    searchQueries: arr(intent.searchQueries, fallback.searchQueries),
  };
}

export async function getResearchSessionView(
  env: WorkerEnv,
  workspaceId: string,
  sessionId: string,
): Promise<ResearchSessionView | null> {
  const session = await env.DB.prepare(
    `SELECT * FROM research_sessions WHERE id = ? AND workspace_id = ?`,
  )
    .bind(sessionId, workspaceId)
    .first<{
      id: string;
      status: ResearchStatus;
      current_stage: number;
      stage_label: string;
      query: string;
      category: string;
      custom_category_detail: string | null;
      interpreted_intent_json: string | null;
      search_plan_json: string | null;
      sources_status_json: string | null;
      final_synthesis_json: string | null;
      error_message: string | null;
      subrequests_used: number;
      created_at: string;
      updated_at: string;
    }>();

  if (!session) {
    return null;
  }

  const [stepRows, candidateRows] = await Promise.all([
    env.DB.prepare(
      `SELECT id, stage_number, stage_name, status, detail, metrics_json, created_at
       FROM research_steps WHERE session_id = ? AND workspace_id = ?
       ORDER BY stage_number ASC, created_at ASC`,
    )
      .bind(sessionId, workspaceId)
      .all<{
        id: string;
        stage_number: number;
        stage_name: string;
        status: ResearchStepLog['status'];
        detail: string;
        metrics_json: string | null;
        created_at: string;
      }>(),
    env.DB.prepare(
      `SELECT * FROM research_candidates WHERE session_id = ? AND workspace_id = ?
       ORDER BY CASE WHEN rank_order IS NULL THEN 9999 ELSE rank_order END ASC, match_score DESC, created_at ASC`,
    )
      .bind(sessionId, workspaceId)
      .all<{
        id: string;
        normalized_key: string;
        title: string;
        category: string;
        year: number | null;
        runtime_minutes: number | null;
        country: string | null;
        language: string | null;
        creators: string | null;
        description: string | null;
        genres_json: string | null;
        moods_json: string | null;
        themes_json: string | null;
        format: string | null;
        sources_json: string;
        investigated: number;
        verified: number;
        catalog_verified?: number | null;
        constraints_verified?: number | null;
        verification_status?: string | null;
        unverified_constraints_json?: string | null;
        excluded_reason: string | null;
        match_score: number;
        match_rationale: string | null;
        fit_factors_json: string | null;
        rank_order: number | null;
      }>(),
  ]);

  const steps: ResearchStepLog[] = (stepRows.results || []).map((s) => ({
    id: s.id,
    stageNumber: s.stage_number,
    stageName: s.stage_name,
    status: s.status,
    detail: s.detail,
    metrics: safeJsonParse<Record<string, string | number> | undefined>(s.metrics_json, undefined),
    createdAt: s.created_at,
  }));

  const candidates: ResearchCandidateView[] = (candidateRows.results || []).map((c) => {
    const verification = resolvePersistedVerification(c);
    return {
      id: c.id,
      normalizedKey: c.normalized_key,
      title: c.title,
      category: c.category,
      year: c.year,
      runtimeMinutes: c.runtime_minutes,
      country: c.country,
      language: c.language,
      creators: c.creators,
      description: c.description,
      format: (c.format === 'animation' || c.format === 'live_action' || c.format === 'hybrid' ? c.format : 'unknown'),
      genres: safeJsonParse<string[]>(c.genres_json, []),
      moods: safeJsonParse<string[]>(c.moods_json, []),
      themes: safeJsonParse<string[]>(c.themes_json, []),
      sources: safeJsonParse<SourceLink[]>(c.sources_json, []),
      investigated: Boolean(c.investigated),
      verified: verification.verified,
      catalogVerified: verification.catalogVerified,
      constraintsVerified: verification.constraintsVerified,
      verificationStatus: verification.verificationStatus,
      unverifiedConstraints: verification.unverifiedConstraints,
      excludedReason: c.excluded_reason,
      matchScore: c.match_score,
      matchRationale: c.match_rationale,
      fitFactors: safeJsonParse<string[]>(c.fit_factors_json, []),
      rankOrder: c.rank_order,
    };
  });

  return {
    id: session.id,
    status: session.status,
    currentStage: session.current_stage,
    totalStages: 5,
    stageLabel: session.stage_label,
    query: session.query,
    category: session.category,
    mediaConstraintConflict: resolveMediaConstraint(session.query, session.category).conflict,
    customCategoryDetail: session.custom_category_detail,
    interpretedIntent: safeJsonParse<InterpretedIntent | null>(session.interpreted_intent_json, null),
    searchPlan: safeJsonParse<ResearchSessionView['searchPlan']>(session.search_plan_json, null),
    sourcesStatus: safeJsonParse<SourceProviderStatus[]>(session.sources_status_json, []),
    finalSynthesis: safeJsonParse<ResearchSessionView['finalSynthesis']>(session.final_synthesis_json, null),
    steps,
    candidates,
    subrequestsUsed: session.subrequests_used,
    errorMessage: session.error_message,
    createdAt: session.created_at,
    updatedAt: session.updated_at,
  };
}

export async function startDeepResearch(
  env: WorkerEnv,
  workspaceId: string,
  payload: {query: string; filters: DiscoveryFilters; overrides?: TemporaryOverrides},
): Promise<ResearchSessionView> {
  const mediaConstraint = resolveMediaConstraint(payload.query, payload.filters.category);
  const filters = mediaConstraint.conflict
    ? payload.filters
    : mediaConstraint.category === payload.filters.category
      ? payload.filters
      : {...payload.filters, category: mediaConstraint.category};
  const hardConstraints = resolveHardConstraints(payload.query, filters);
  const constraintMessage = mediaConstraint.conflict?.message || hardConstraints.conflict;
  const sessionId = crypto.randomUUID();
  const now = new Date().toISOString();
  const status = constraintMessage ? 'failed' : 'in_progress';
  const errorMessage = constraintMessage
    ? `${constraintMessage} No provider requests were made.`.trim()
    : null;

  await env.DB.prepare(
    `INSERT INTO research_sessions
     (id, workspace_id, status, current_stage, stage_label, query, category, custom_category_detail, filters_json, overrides_json, error_message, subrequests_used, created_at, updated_at)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind(
      sessionId,
      workspaceId,
      status,
      STAGE_LABELS[0],
      payload.query.trim(),
      filters.category,
      filters.customCategoryDetail || null,
      JSON.stringify(filters),
      JSON.stringify(payload.overrides || {}),
      errorMessage,
      now,
      now,
    )
    .run();

  const view = await getResearchSessionView(env, workspaceId, sessionId);
  if (!view) {
    throw new Error('Failed to initialize Deep Research session.');
  }
  return view;
}

export async function pauseDeepResearch(
  env: WorkerEnv,
  workspaceId: string,
  sessionId: string,
): Promise<ResearchSessionView | null> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE research_sessions
     SET status = 'paused', updated_at = ?
     WHERE id = ? AND workspace_id = ? AND status = 'in_progress'`,
  )
    .bind(now, sessionId, workspaceId)
    .run();
  return getResearchSessionView(env, workspaceId, sessionId);
}

export async function resumeDeepResearch(
  env: WorkerEnv,
  workspaceId: string,
  sessionId: string,
): Promise<ResearchSessionView | null> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE research_sessions
     SET status = 'in_progress', updated_at = ?
     WHERE id = ? AND workspace_id = ? AND status = 'paused'`,
  )
    .bind(now, sessionId, workspaceId)
    .run();
  return getResearchSessionView(env, workspaceId, sessionId);
}

export async function cancelDeepResearch(
  env: WorkerEnv,
  workspaceId: string,
  sessionId: string,
): Promise<ResearchSessionView | null> {
  const row = await env.DB.prepare(
    `SELECT current_stage, status FROM research_sessions WHERE id = ? AND workspace_id = ?`,
  )
    .bind(sessionId, workspaceId)
    .first<{current_stage: number; status: ResearchStatus}>();

  if (!row) return null;
  if (row.status === 'completed' || row.status === 'cancelled') {
    return getResearchSessionView(env, workspaceId, sessionId);
  }

  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE research_sessions
       SET status = 'cancelled', stage_label = 'Research cancelled by user', updated_at = ?
       WHERE id = ? AND workspace_id = ?`,
    ).bind(now, sessionId, workspaceId),
    env.DB.prepare(
      `INSERT INTO research_steps (id, session_id, workspace_id, stage_number, stage_name, status, detail, created_at)
       VALUES (?, ?, ?, ?, 'Cancelled', 'cancelled', 'Research halted cleanly; partial candidates preserved.', ?)`,
    ).bind(crypto.randomUUID(), sessionId, workspaceId, row.current_stage, now),
  ]);

  return getResearchSessionView(env, workspaceId, sessionId);
}

export async function stepDeepResearch(
  env: WorkerEnv,
  workspaceId: string,
  sessionId: string,
): Promise<ResearchSessionView | null> {
  const row = await env.DB.prepare(
    `SELECT * FROM research_sessions WHERE id = ? AND workspace_id = ?`,
  )
    .bind(sessionId, workspaceId)
    .first<{
      id: string;
      status: ResearchStatus;
      current_stage: number;
      query: string;
      category: string;
      custom_category_detail: string | null;
      filters_json: string | null;
      overrides_json: string | null;
      interpreted_intent_json: string | null;
      search_plan_json: string | null;
      sources_status_json: string | null;
      subrequests_used: number;
    }>();

  if (!row) return null;
  if (row.status !== 'in_progress') {
    return getResearchSessionView(env, workspaceId, sessionId);
  }

  const filters = safeJsonParse<DiscoveryFilters>(row.filters_json, {category: row.category});
  const overrides = safeJsonParse<TemporaryOverrides>(row.overrides_json, {});
  const budget = new RequestBudget(16, 4);
  const nim = new NimClient(env);
  const researchNim = nim.forRole('deep_research');
  const ctx = await loadWorkspaceDiscoveryContext(env.DB, workspaceId, overrides);
  const hardConstraints: HardConstraintSet = resolveHardConstraints(row.query, filters);
  const now = new Date().toISOString();

  // STAGE 1: Understand request & develop multi-angle search strategy
  if (row.current_stage === 0) {
    const baseIntent = deterministicInterpretPrompt(row.query, row.category, filters, overrides);
    let intent = baseIntent;
    let strategies = [
      ...baseIntent.searchQueries,
      `${baseIntent.themes.slice(0, 2).join(' ')} obscure documentary OR animation`.trim(),
      `${baseIntent.moods.slice(0, 2).join(' ')} independent film web series`.trim(),
    ].filter(Boolean);
    let expandedConcepts = [...new Set([...baseIntent.themes, ...baseIntent.moods, 'independent', 'cult'])];

    let stage1NimOk = false;
    let stage1NimErrorType: string | undefined = !nim.isConfigured ? 'unconfigured' : undefined;
    let stage1NimErrorMessage: string | undefined = !nim.isConfigured
      ? 'NVIDIA_NIM_API_KEY is not configured in server runtime.'
      : undefined;
    let stage1LatencyMs: number | undefined;
    let stage1Attempt: NimRoleAttemptDiagnostic | undefined;

    const stage1Nim = nim.forRole('analysis');
    if (stage1Nim.isConfigured) {
      const nimRes = await stage1Nim.completeJson<{
        intent?: Partial<InterpretedIntent>;
        strategies?: string[];
        expandedConcepts?: string[];
      }>(
        `You are a research librarian planning a multi-source entertainment investigation.
Return ONLY valid JSON:
{
  "intent": {
    "moods": string[],
    "genres": string[],
    "themes": string[],
    "narrativeStyle": string[],
    "pacing": string,
    "atmosphere": string,
    "animationStyle": string,
    "characterArchetypes": string[],
    "obscurityTarget": "any" | "mainstream" | "cult_indie" | "obscure_deep_cut",
    "avoid": string[],
    "anchorTitles": string[],
    "searchQueries": string[]
  },
  "strategies": string[],
  "expandedConcepts": string[]
}
Generate up to 8 distinct, non-repetitive search strategies spanning mainstream catalogs, archival/independent films, animation, and web creator works. Never invent recommendations yet.`,
        `Request: ${row.query}
Category: ${row.category}${row.custom_category_detail ? ` (${row.custom_category_detail})` : ''}
Filters: ${JSON.stringify(filters)}
Taste profile signals: ${ctx.positiveSignals.slice(0, 25).map((s) => `${s.dimension}:${s.value}`).join(', ') || 'none'}
Hard Exclusions: ${ctx.exclusions.map((e) => e.value).join(', ') || 'none'}`,
        budget,
        {temperature: 0.3, timeoutMs: 16000},
      );

      stage1LatencyMs = nimRes.latencyMs;
      stage1Attempt = {
        role: 'analysis',
        primaryModel: nimRes.primaryModel || stage1Nim.modelName,
        modelUsed: nimRes.modelUsed,
        fallbackModelUsed: nimRes.fallbackModelUsed,
        statusCategory: nimRes.statusCategory || (nimRes.ok ? 'ok' : 'invalid_response'),
        latencyMs: nimRes.latencyMs,
        attemptCount: nimRes.attemptCount ?? 1,
        ok: Boolean(nimRes.ok && nimRes.data),
        reasoningEnabled: nimRes.reasoningEnabled,
        reasoningBudget: nimRes.reasoningBudget,
        maxTokens: nimRes.maxTokens,
        finishReason: nimRes.finishReason,
        promptTokens: nimRes.promptTokens,
        completionTokens: nimRes.completionTokens,
        reasoningTokens: nimRes.reasoningTokens,
        totalTokens: nimRes.totalTokens,
      };
      if (nimRes.ok && nimRes.data) {
        stage1NimOk = true;
        const modelIntent = nimRes.data.intent || {};
        const nimMoods = asStringArray(modelIntent.moods);
        const nimGenres = asStringArray(modelIntent.genres);
        const nimThemes = asStringArray(modelIntent.themes);
        const nimTrajectories = asStringArray(modelIntent.narrativeStyle);
        const nimArchetypes = asStringArray(modelIntent.characterArchetypes);
        const nimStrategies = asStringArray(nimRes.data.strategies);
        const nimConcepts = asStringArray(nimRes.data.expandedConcepts);
        intent = {
          ...baseIntent,
          ...modelIntent,
          moods: nimMoods.length ? nimMoods : baseIntent.moods,
          genres: nimGenres.length ? nimGenres : baseIntent.genres,
          themes: nimThemes.length ? nimThemes : baseIntent.themes,
          narrativeStyle: nimTrajectories.length ? nimTrajectories : baseIntent.narrativeStyle,
          characterArchetypes: nimArchetypes.length ? nimArchetypes : baseIntent.characterArchetypes,
          avoid: [...new Set([...asStringArray(modelIntent.avoid), ...baseIntent.avoid])],
          anchorTitles: asStringArray(modelIntent.anchorTitles).length
            ? asStringArray(modelIntent.anchorTitles)
            : baseIntent.anchorTitles,
        };
        if (nimStrategies.length) {
          strategies = nimStrategies.slice(0, 8);
        }
        if (nimConcepts.length) {
          expandedConcepts = nimConcepts.slice(0, 15);
        }
      } else {
        stage1NimErrorType = nimRes.errorType;
        stage1NimErrorMessage = nimRes.errorMessage;
      }
    }

    const searchPlan = {
      strategies: [...new Set(strategies)].slice(0, 8),
      expandedConcepts,
      anchorTitles: intent.anchorTitles || [],
      nimAnalysisOk: stage1NimOk,
      nimErrorType: stage1NimErrorType,
      nimErrorMessage: stage1NimErrorMessage,
      nimLatencyMs: stage1LatencyMs,
      nimAttempt: stage1Attempt,
    };

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE research_sessions
         SET current_stage = 1, stage_label = ?, interpreted_intent_json = ?, search_plan_json = ?, subrequests_used = subrequests_used + ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`,
      ).bind(
        STAGE_LABELS[1],
        JSON.stringify(intent),
        JSON.stringify(searchPlan),
        budget.count,
        now,
        sessionId,
        workspaceId,
      ),
      env.DB.prepare(
        `INSERT INTO research_steps (id, session_id, workspace_id, stage_number, stage_name, status, detail, metrics_json, created_at)
         VALUES (?, ?, ?, 1, 'Understanding request & developing search strategy', 'completed', ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        sessionId,
        workspaceId,
        `Decomposed ${intent.moods.length + intent.themes.length} semantic cues and built ${searchPlan.strategies.length} independent search strategies.`,
        JSON.stringify({strategies: searchPlan.strategies.length, concepts: searchPlan.expandedConcepts.length}),
        now,
      ),
    ]);

    return getResearchSessionView(env, workspaceId, sessionId);
  }

  // STAGE 2: Search multiple independent sources & general web search
  if (row.current_stage === 1) {
    const searchPlan = safeJsonParse<{strategies: string[]}>(row.search_plan_json, {strategies: [row.query]});
    const distinctStrategies = Array.from(
      new Set((searchPlan.strategies || [row.query]).map((s) => s.trim()).filter(Boolean)),
    );
    const qPrimary = distinctStrategies[0] || row.query;
    const qSecondary = distinctStrategies[1] || qPrimary;
    const qWeb = distinctStrategies[2] || `${row.query} obscure web series OR documentary`;
    const webSearch = new WebSearchAdapter();
    const useJikan = shouldSearchJikan(row.query, filters, 'deep_research');

    const [wiki1, wiki2, wd, tv, jikan, ia, tmdb, yt, web] = await Promise.all([
      searchWikipedia(qPrimary, row.category, env, budget, 7),
      qSecondary !== qPrimary
        ? searchWikipedia(qSecondary, row.category, env, budget, 5)
        : Promise.resolve({candidates: [], status: {provider: 'Wikipedia (Secondary)', category: 'structured_catalog' as const, status: 'empty' as const, resultCount: 0}}),
      searchWikidata(qSecondary || qPrimary, row.category, env, budget, 6),
      searchTVMaze(qSecondary !== qPrimary ? qSecondary : qPrimary, env, budget, 6),
      useJikan
        ? searchJikan(qPrimary, env, budget, 5)
        : Promise.resolve({
            candidates: [] as RawCandidate[],
            status: {
              provider: 'Jikan (MAL)',
              category: 'structured_catalog' as const,
              status: 'not_run' as const,
              statusCategory: 'not_run' as const,
              resultCount: 0,
            },
          }),
      searchInternetArchive(qSecondary, row.category, env, budget, 6),
      searchOptionalTmdb(qPrimary, env, budget, 5),
      searchOptionalYouTube(qWeb, env, budget, 5),
      webSearch.search(qWeb, row.category, env, budget),
    ]);

    const statuses: SourceProviderStatus[] = [
      wiki1.status,
      ...(qSecondary !== qPrimary ? [wiki2.status] : []),
      wd.status,
      tv.status,
      jikan.status,
      ia.status,
      tmdb.status,
      yt.status,
      ...web.statuses,
    ];

    const rawCandidateGroups: RawCandidate[][] = [
      wiki1.candidates,
      wiki2.candidates,
      wd.candidates,
      tv.candidates,
      jikan.candidates,
      ia.candidates,
      tmdb.candidates,
      yt.candidates,
      web.candidates,
    ];
    const rawRetrievedCount = rawCandidateGroups.reduce((sum, group) => sum + group.length, 0);
    const allDeduped = interleaveCandidatesBySource(rawCandidateGroups);
    const merged = allDeduped.slice(0, 60);

    const candidateStmts = merged.map((c) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO research_candidates
         (id, session_id, workspace_id, normalized_key, title, category, year, runtime_minutes, country, language, creators, description, genres_json, moods_json, themes_json, format, sources_json, investigated, verified, match_score, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)`,
      ).bind(
        crypto.randomUUID(),
        sessionId,
        workspaceId,
        c.normalizedKey,
        c.title,
        c.categoryHint || row.category,
        c.year ?? null,
        c.runtimeMinutes ?? null,
        c.country ?? null,
        c.language ?? null,
        c.creators ?? null,
        c.description,
        JSON.stringify(c.genres || []),
        JSON.stringify(c.moods || []),
        JSON.stringify(c.themes || []),
        c.format || 'unknown',
        JSON.stringify(c.sources),
        now,
      ),
    );

    const activeSourcesCount = statuses.filter((s) => s.status === 'ok').length;

    await env.DB.batch([
      ...candidateStmts,
      env.DB.prepare(
        `UPDATE research_sessions
         SET current_stage = 2, stage_label = ?, sources_status_json = ?, subrequests_used = subrequests_used + ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`,
      ).bind(STAGE_LABELS[2], JSON.stringify(statuses), budget.count, now, sessionId, workspaceId),
      env.DB.prepare(
        `INSERT INTO research_steps (id, session_id, workspace_id, stage_number, stage_name, status, detail, metrics_json, created_at)
         VALUES (?, ?, ?, 2, 'Searching sources & discovering candidates', 'completed', ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        sessionId,
        workspaceId,
        `Polled ${statuses.length} catalog and web-search endpoints (${activeSourcesCount} returned active records) and deduplicated ${merged.length} unique candidates.`,
        JSON.stringify({
          activeSources: activeSourcesCount,
          rawRetrieved: rawRetrievedCount,
          dedupedUnique: allDeduped.length,
          candidatesDiscovered: merged.length,
        }),
        now,
      ),
    ]);

    return getResearchSessionView(env, workspaceId, sessionId);
  }

  // STAGE 3: Investigate promising candidates individually
  if (row.current_stage === 2) {
    const candidateRows = await env.DB.prepare(
      `SELECT id, title, description, sources_json FROM research_candidates
       WHERE session_id = ? AND workspace_id = ? AND investigated = 0
       LIMIT 16`,
    )
      .bind(sessionId, workspaceId)
      .all<{id: string; title: string; description: string | null; sources_json: string}>();

    const toInvestigate = candidateRows.results || [];
    const enriched = await Promise.all(
      toInvestigate.map(async (c) => {
        const sources = safeJsonParse<SourceLink[]>(c.sources_json, []);
        const wikiSource = sources.find((s) => s.source === 'Wikipedia');
        const lookupTitle = wikiSource?.title || c.title;
        const summaryData = await investigateWikipediaPage(lookupTitle, env, budget);
        return {row: c, sources, summaryData};
      }),
    );

    const updateStmts = enriched.map(({row: c, sources, summaryData}) => {
      let nextDesc = c.description || '';
      const nextSources = [...sources];
      if (summaryData) {
        if (summaryData.extract.length > nextDesc.length) {
          nextDesc = summaryData.extract.slice(0, 3500);
        }
        if (!nextSources.some((s) => s.url === summaryData.url)) {
          nextSources.push({
            source: 'Wikipedia Summary',
            url: summaryData.url,
            title: c.title,
            snippet: summaryData.extract.slice(0, 1000),
            verified: true,
          });
        }
      }
      return env.DB.prepare(
        `UPDATE research_candidates
         SET description = ?, sources_json = ?, investigated = 1
         WHERE id = ? AND workspace_id = ?`,
      ).bind(nextDesc, JSON.stringify(nextSources), c.id, workspaceId);
    });

    await env.DB.batch([
      ...updateStmts,
      env.DB.prepare(
        `UPDATE research_sessions
         SET current_stage = 3, stage_label = ?, subrequests_used = subrequests_used + ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`,
      ).bind(STAGE_LABELS[3], budget.count, now, sessionId, workspaceId),
      env.DB.prepare(
        `INSERT INTO research_steps (id, session_id, workspace_id, stage_number, stage_name, status, detail, metrics_json, created_at)
         VALUES (?, ?, ?, 3, 'Investigating candidates', 'completed', ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        sessionId,
        workspaceId,
        `Individually investigated ${toInvestigate.length} promising candidates to retrieve full synopses and verify page references.`,
        JSON.stringify({investigatedCount: toInvestigate.length}),
        now,
      ),
    ]);

    return getResearchSessionView(env, workspaceId, sessionId);
  }

  // STAGE 4: Verify information across sources & enforce exclusions
  if (row.current_stage === 3) {
    const intentFallback = deterministicInterpretPrompt(row.query, row.category, filters, overrides);
    const intent = sanitizeIntent(
      safeJsonParse<InterpretedIntent>(row.interpreted_intent_json, intentFallback),
      intentFallback,
    );
    const candidateRows = await env.DB.prepare(
      `SELECT * FROM research_candidates WHERE session_id = ? AND workspace_id = ?`,
    )
      .bind(sessionId, workspaceId)
      .all<{
        id: string;
        normalized_key: string;
        title: string;
        category: string;
        year: number | null;
        runtime_minutes: number | null;
        country: string | null;
        language: string | null;
        creators: string | null;
        description: string | null;
        genres_json: string | null;
        moods_json: string | null;
        themes_json: string | null;
        format: string | null;
        sources_json: string;
      }>();

    const rows = candidateRows.results || [];
    let verifiedCount = 0;
    let excludedCount = 0;
    let hardConstraintViolations = 0;
    let validationRejected = 0;
    let otherExcluded = 0;
    const allowFranchises = /\b(franchise|cinematic universe)\b/i.test(row.query);
    const queryTerms = row.query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3);

    const stmts = rows.map((c) => {
      const sources = safeJsonParse<SourceLink[]>(c.sources_json, []);
      const rawLike: RawCandidate = {
        normalizedKey: c.normalized_key,
        title: c.title,
        categoryHint: c.category,
        year: c.year,
        runtimeMinutes: c.runtime_minutes,
        country: c.country,
        language: c.language,
        creators: c.creators,
        format: c.format === 'animation' || c.format === 'live_action' || c.format === 'hybrid' ? c.format : 'unknown',
        genres: safeJsonParse<string[]>(c.genres_json, []),
        moods: safeJsonParse<string[]>(c.moods_json, []),
        themes: safeJsonParse<string[]>(c.themes_json, []),
        description: c.description || '',
        sources,
      };
      const val = validateWatchableCandidate(rawLike, {
        allowFranchises,
        requestedCategory: filters.category,
        anchorTitles: intent.anchorTitles,
        queryTerms,
      });
      const categoryFail =
        val.valid && !matchesRequestedCategory(val.classifiedCategory, filters.category, rawLike.format)
          ? `Media type (${val.classifiedCategory}) does not match requested category (${filters.category})`
          : null;
      const constraintAssessment = assessHardConstraints(rawLike, hardConstraints);
      const workspaceOrHardReason = checkCandidateExcluded(rawLike, ctx, filters, intent.avoid, [], hardConstraints);
      const validationFailReason = !val.valid ? val.reason || 'Failed candidate validation' : categoryFail;
      const exclusionReason = workspaceOrHardReason || validationFailReason;
      const effectiveCategory = val.classifiedCategory !== 'unknown' ? val.classifiedCategory : c.category;
      const catalogVerified =
        isCrediblyVerifiedBySources(c.title, effectiveCategory, sources) &&
        Boolean((c.description || '').length >= 20);
      const verification = computeVerificationFields(
        catalogVerified,
        constraintAssessment.unverified,
        Boolean(constraintAssessment.violation),
      );
      const isVerified = verification.verifiedBySources;
      if (exclusionReason) {
        excludedCount += 1;
        if (workspaceOrHardReason && constraintAssessment.violation) {
          hardConstraintViolations += 1;
        } else if (workspaceOrHardReason) {
          otherExcluded += 1;
        } else {
          validationRejected += 1;
        }
      } else if (isVerified) {
        verifiedCount += 1;
      }
      const persistedConstraintsVerified =
        verification.constraintsVerified === true ? 1 : verification.constraintsVerified === false ? 0 : null;
      return env.DB.prepare(
        `UPDATE research_candidates
         SET verified = ?, catalog_verified = ?, constraints_verified = ?, verification_status = ?, unverified_constraints_json = ?, excluded_reason = ?, category = ?
         WHERE id = ? AND workspace_id = ?`,
      ).bind(
        isVerified && !exclusionReason ? 1 : 0,
        verification.catalogVerified ? 1 : 0,
        persistedConstraintsVerified,
        verification.verificationStatus,
        JSON.stringify(verification.unverifiedConstraints),
        exclusionReason,
        effectiveCategory,
        c.id,
        workspaceId,
      );
    });

    await env.DB.batch([
      ...stmts,
      env.DB.prepare(
        `UPDATE research_sessions
         SET current_stage = 4, stage_label = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`,
      ).bind(STAGE_LABELS[4], now, sessionId, workspaceId),
      env.DB.prepare(
        `INSERT INTO research_steps (id, session_id, workspace_id, stage_number, stage_name, status, detail, metrics_json, created_at)
         VALUES (?, ?, ?, 4, 'Verifying information & cross-checking', 'completed', ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        sessionId,
        workspaceId,
        `Cross-checked source provenance across ${rows.length} candidates: ${verifiedCount} verified, ${excludedCount} filtered by exclusions/constraints.`,
        JSON.stringify({
          verified: verifiedCount,
          filteredOut: excludedCount,
          totalDeduped: rows.length,
          hardConstraintViolations,
          validationRejected,
          otherExcluded,
        }),
        now,
      ),
    ]);

    return getResearchSessionView(env, workspaceId, sessionId);
  }

  // STAGE 5: Compare results, rank, and generate grounded detailed explanations
  if (row.current_stage === 4) {
    const intentFallback = deterministicInterpretPrompt(row.query, row.category, filters, overrides);
    const intent = sanitizeIntent(
      safeJsonParse<InterpretedIntent>(row.interpreted_intent_json, intentFallback),
      intentFallback,
    );
    const candidateRows = await env.DB.prepare(
      `SELECT * FROM research_candidates
       WHERE session_id = ? AND workspace_id = ? AND excluded_reason IS NULL`,
    )
      .bind(sessionId, workspaceId)
      .all<{
        id: string;
        normalized_key: string;
        title: string;
        category: string;
        year: number | null;
        runtime_minutes: number | null;
        country: string | null;
        language: string | null;
        creators: string | null;
        description: string | null;
        genres_json: string | null;
        moods_json: string | null;
        themes_json: string | null;
        format: string | null;
        sources_json: string;
        verified: number;
        catalog_verified?: number | null;
      }>();

    const pool: RawCandidate[] = (candidateRows.results || []).map((c) => ({
      normalizedKey: c.normalized_key,
      title: c.title,
      categoryHint: c.category,
      year: c.year,
      runtimeMinutes: c.runtime_minutes,
      country: c.country,
      language: c.language,
      creators: c.creators,
      format: c.format === 'animation' || c.format === 'live_action' || c.format === 'hybrid' ? c.format : 'unknown',
      genres: safeJsonParse<string[]>(c.genres_json, []),
      moods: safeJsonParse<string[]>(c.moods_json, []),
      themes: safeJsonParse<string[]>(c.themes_json, []),
      description: c.description || '',
      popularityHint: c.verified || c.catalog_verified ? 'cult_indie' : 'obscure_deep_cut',
      sources: safeJsonParse<SourceLink[]>(c.sources_json, []),
    }));

    const runtimeCfg = resolveRuntimeConfig(env);
    const savedStatuses = safeJsonParse<SourceProviderStatus[]>(row.sources_status_json, []);
    const serperStatus = savedStatuses.find((s) => s.provider === 'Serper Web Search');
    const stage5Started = Date.now();
    const savedPlan = safeJsonParse<{
      nimAnalysisOk?: boolean;
      nimErrorType?: string;
      nimErrorMessage?: string;
      nimLatencyMs?: number;
      nimAttempt?: NimRoleAttemptDiagnostic;
    }>(row.search_plan_json, {});
    const nimRoleAttempts: NimRoleAttemptDiagnostic[] = savedPlan.nimAttempt ? [savedPlan.nimAttempt] : [];
    const stageTimingsMs: StageTimingsMs = {
      nimAnalysis: savedPlan.nimLatencyMs,
    };

    const evidenceIntent = deterministicInterpretPrompt(row.query, row.category, filters, overrides);
    const deterministic = deterministicScoreAndFormat(pool, row.query, evidenceIntent, ctx, filters, 'obscurity', 10, {}, hardConstraints);
    const trustedCatalogCount = pool.filter((candidate) => {
      const assessment = assessHardConstraints(candidate, hardConstraints);
      return (
        !assessment.violation &&
        assessment.unverified.length === 0 &&
        isCrediblyVerifiedBySources(
          candidate.title,
          classifyMediaType(candidate.title, candidate.description, candidate.categoryHint),
          candidate.sources,
        )
      );
    }).length;
    const poolLeadCount = pool.length - trustedCatalogCount;
    let finalResults: DiscoveredTitle[] = deterministic;
    let executiveSummary =
      pool.length > 0
        ? `Evaluated ${pool.length} candidates: ${trustedCatalogCount} have a trusted catalog record and ${poolLeadCount} remain discovery leads.`
        : 'No candidates passed the active constraints.';
    let crossCheckNotes: string[] = [
      `Trusted catalog records: ${trustedCatalogCount}; discovery leads: ${poolLeadCount}.`,
      'Active constraints and workspace exclusions were applied before ranking.',
    ];
    let aiProviderUsed = 'deterministic-metadata-fallback';
    let fallbackUsed = true;
    let rankingStageSuccess = false;
    let nimStatusCategory: ProviderStatusCategory = nim.isConfigured ? 'ok' : 'unconfigured';
    let nimLatencyMs: number | undefined = savedPlan.nimLatencyMs;
    let fallbackReason: string | undefined = !nim.isConfigured
      ? 'NVIDIA_NIM_API_KEY is not configured in server runtime.'
      : pool.length === 0
        ? 'No candidates passed validation.'
        : savedPlan.nimErrorMessage;
    let nimErrorType: string | undefined = !nim.isConfigured ? 'unconfigured' : savedPlan.nimErrorType;

    let submittedToNimCount = 0;
    if (nim.isConfigured && pool.length > 0) {
      const rankPool = pool.slice(0, 36);
      submittedToNimCount = rankPool.length;
      const compact = rankPool.map((c, idx) => ({
        index: idx,
        title: c.title,
        year: c.year,
        category: classifyMediaType(c.title, c.description, c.categoryHint),
        candidateKind: classifyCandidateKind(c),
        country: c.country,
        language: c.language,
        creators: c.creators,
        format: c.format,
        genres: c.genres.slice(0, 6),
        themes: c.themes.slice(0, 6),
        moods: c.moods.slice(0, 6),
        sources: c.sources.map((s) => s.source),
        description: c.description.slice(0, 1500),
      }));

      const nimRes = await researchNim.completeJson<{
        executiveSummary?: string;
        crossCheckNotes?: string[];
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
        ranked?: Array<{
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
      }>(
        buildDeepResearchRankingSystemPrompt(),
        `User Query: ${row.query}
Category: ${row.category}${row.custom_category_detail ? ` (${row.custom_category_detail})` : ''}
Interpreted Intent: ${JSON.stringify(intent)}
Candidates: ${JSON.stringify(compact)}`,
        budget,
        {temperature: 0.25, timeoutMs: 28000},
      );

      if (nimRes.latencyMs !== undefined) {
        nimLatencyMs = (nimLatencyMs || 0) + nimRes.latencyMs;
        stageTimingsMs.nimRanking = nimRes.latencyMs;
      }
      if (nimRes.statusCategory) {
        nimStatusCategory = nimRes.statusCategory;
      }
      const attemptEntry: NimRoleAttemptDiagnostic = {
        role: 'deep_research',
        primaryModel: nimRes.primaryModel || researchNim.modelName,
        modelUsed: nimRes.modelUsed,
        fallbackModelUsed: nimRes.fallbackModelUsed,
        statusCategory: nimRes.statusCategory || (nimRes.ok ? 'ok' : 'invalid_response'),
        latencyMs: nimRes.latencyMs,
        attemptCount: nimRes.attemptCount ?? 1,
        ok: nimRes.ok,
        reasoningEnabled: nimRes.reasoningEnabled,
        reasoningBudget: nimRes.reasoningBudget,
        maxTokens: nimRes.maxTokens,
        finishReason: nimRes.finishReason,
        promptTokens: nimRes.promptTokens,
        completionTokens: nimRes.completionTokens,
        reasoningTokens: nimRes.reasoningTokens,
        totalTokens: nimRes.totalTokens,
      };
      nimRoleAttempts.push(attemptEntry);

      const rawModelPicks = nimRes.data?.picks?.length
        ? nimRes.data.picks
        : nimRes.data?.ranked?.length
          ? nimRes.data.ranked
          : [];
      if (nimRes.ok && rawModelPicks.length > 0) {
        const seen = new Set<number>();
        let validIndexCount = 0;
        const nimRankedWithConstraintStatus: Array<{item: DiscoveredTitle; unverifiedCount: number}> = [];
        for (const item of rawModelPicks) {
          if (
            typeof item.index !== 'number' ||
            !Number.isInteger(item.index) ||
            item.index < 0 ||
            item.index >= compact.length ||
            seen.has(item.index)
          ) {
            continue;
          }
          seen.add(item.index);
          validIndexCount += 1;
          const raw = rankPool[item.index];
          const classified = classifyMediaType(raw.title, raw.description, raw.categoryHint);
          const constraintAssessment = assessHardConstraints(raw, hardConstraints);
          if (constraintAssessment.violation) continue;
          const modelScores = validateModelEvidenceScores({
            premiseSimilarity: item.premiseSimilarity,
            genreAlignment: item.genreAlignment,
            narrativeSimilarity: item.narrativeSimilarity,
            characterSimilarity: item.characterSimilarity,
            moodAtmosphere: item.moodAtmosphere,
          });
          if (!modelScores) continue;

          const candidateVerified = isCrediblyVerifiedBySources(raw.title, classified, raw.sources);
          const detBreak = computeEvidenceScore(raw, row.query, evidenceIntent, ctx, filters, 'obscurity');

          const breakdown = constrainModelScoresToEvidence(modelScores, detBreak, {
            superficialOnly: Boolean(item.superficialOnly),
          });
          const rawScore = sumMatchScoreBreakdown(breakdown);
          const confidence = breakdown.confidence;
          if (rawScore < 7 || (breakdown.evidenceDetails || []).length === 0) continue;

          const unverified = constraintAssessment.unverified;
          const caveats = unverified.map((cItem) => `${cItem} not confirmed in retrieved metadata; hard constraint remains unverified.`);
          const uncertaintyNote = typeof item.uncertaintyNote === 'string' && item.uncertaintyNote.trim() ? [item.uncertaintyNote.trim()] : [];
          const rationale = [evidenceRationale(breakdown), ...caveats].join(' ');
          const fitFactors = [...evidenceFitFactors(breakdown), ...caveats, ...uncertaintyNote];
          const verification = computeVerificationFields(candidateVerified, unverified);

          nimRankedWithConstraintStatus.push({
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
              moods: intent.moods.slice(0, 6),
              themes: raw.themes,
              summary: raw.description,
              rationale,
              fitFactors,
              obscurityLabel: 'Deep Cut',
              posterUrl: raw.posterUrl ?? null,
              sources: raw.sources,
              matchScore: rawScore,
              confidence,
              scoreBreakdown: breakdown,
              ...verification,
            },
          });
        }
        if (nimRankedWithConstraintStatus.length > 0) {
          nimRankedWithConstraintStatus.sort((a, b) => {
            const aHasUnverified = a.unverifiedCount > 0 ? 1 : 0;
            const bHasUnverified = b.unverifiedCount > 0 ? 1 : 0;
            if (aHasUnverified !== bHasUnverified) return aHasUnverified - bHasUnverified;
            return b.item.matchScore - a.item.matchScore;
          });
          finalResults = nimRankedWithConstraintStatus.map((entry) => entry.item);
          aiProviderUsed = nimRes.providerLabel;
          rankingStageSuccess = true;
          fallbackUsed = !Boolean(savedPlan.nimAnalysisOk);
          if (savedPlan.nimAnalysisOk) {
            fallbackReason = undefined;
            nimErrorType = undefined;
          } else {
            fallbackReason =
              fallbackReason || 'Request interpretation used the deterministic fallback before NIM ranking.';
          }
        } else if (validIndexCount === 0) {
          nimStatusCategory = 'invalid_response';
          attemptEntry.ok = false;
          attemptEntry.statusCategory = 'invalid_response';
          fallbackReason = 'NIM ranking returned only invalid or duplicate candidate indices.';
          nimErrorType = 'invalid_response';
        } else {
          nimStatusCategory = 'valid_model_response_all_candidates_rejected_by_evidence_gate';
          attemptEntry.ok = true;
          attemptEntry.statusCategory = 'valid_model_response_all_candidates_rejected_by_evidence_gate';
          fallbackReason =
            'NIM returned valid candidate picks, all of which failed Ms. Carter\'s App deterministic evidence or constraint thresholds.';
        }
      } else if (!nimRes.ok) {
        fallbackReason = nimRes.errorMessage || 'NIM synthesis failed; deterministic scoring applied.';
        nimErrorType = nimRes.errorType || 'invalid_response';
      } else {
        nimStatusCategory = 'zero_results';
        attemptEntry.ok = true;
        attemptEntry.statusCategory = 'zero_results';
        fallbackReason =
          (typeof nimRes.data?.noFitReason === 'string' && nimRes.data.noFitReason.trim()) ||
          'NVIDIA NIM returned a valid empty ranking: no candidate met its evidence bar.';
      }
    }

    finalResults = deduplicateDiscoveredTitles(recheckDiscoveredTitles(finalResults, hardConstraints)).slice(0, 12);
    const verifiedFinalCount = finalResults.filter((res) => res.verifiedBySources).length;
    const discoveryLeadCount = finalResults.length - verifiedFinalCount;
    executiveSummary = `${executiveSummary} Verification status: ${verifiedFinalCount} independently verified recommendations; ${discoveryLeadCount} discovery leads, not counted as verified.`;
    crossCheckNotes = [
      `Source verification: ${verifiedFinalCount} verified recommendations; ${discoveryLeadCount} discovery leads.`,
      ...crossCheckNotes.filter((note) => !/all titles verified|every title verified/i.test(note)),
    ];

    const rowByKey = new Map((candidateRows.results || []).map((r) => [r.normalized_key, r.id]));
    const updateStmts = finalResults.map((res, idx) => {
      const candidateId = rowByKey.get(res.itemKey);
      if (!candidateId) return null;
      const catalogVerified = res.catalogVerified ?? res.verifiedBySources;
      const constraintsVerified =
        res.constraintsVerified !== undefined
          ? res.constraintsVerified
          : res.verifiedBySources
            ? true
            : null;
      const unverifiedConstraints = res.unverifiedConstraints || [];
      const verificationStatus =
        res.verificationStatus ||
        computeVerificationFields(catalogVerified, unverifiedConstraints, constraintsVerified === false).verificationStatus;
      const persistedConstraintsVerified =
        constraintsVerified === true ? 1 : constraintsVerified === false ? 0 : null;
      return env.DB.prepare(
        `UPDATE research_candidates
         SET match_score = ?, match_rationale = ?, fit_factors_json = ?, rank_order = ?,
             verified = ?, catalog_verified = ?, constraints_verified = ?, verification_status = ?, unverified_constraints_json = ?
         WHERE id = ? AND workspace_id = ?`,
      ).bind(
        res.matchScore,
        res.rationale,
        JSON.stringify(res.fitFactors),
        idx + 1,
        res.verifiedBySources ? 1 : 0,
        catalogVerified ? 1 : 0,
        persistedConstraintsVerified,
        verificationStatus,
        JSON.stringify(unverifiedConstraints),
        candidateId,
        workspaceId,
      );
    }).filter((s): s is NonNullable<typeof s> => s !== null);

    stageTimingsMs.totalRequestMs = Date.now() - stage5Started;

    const priorStepsRows = await env.DB.prepare(
      `SELECT stage_number, metrics_json FROM research_steps WHERE session_id = ? AND workspace_id = ? AND stage_number IN (2, 4)`,
    )
      .bind(sessionId, workspaceId)
      .all<{stage_number: number; metrics_json: string | null}>();
    const stage2Metrics = safeJsonParse<{rawRetrieved?: number; candidatesDiscovered?: number}>(
      priorStepsRows.results?.find((s) => s.stage_number === 2)?.metrics_json,
      {},
    );
    const stage4Metrics = safeJsonParse<{
      totalDeduped?: number;
      hardConstraintViolations?: number;
      validationRejected?: number;
      otherExcluded?: number;
    }>(priorStepsRows.results?.find((s) => s.stage_number === 4)?.metrics_json, {});

    const pipelineCounts: PipelineStageCounts = {
      rawRetrieved: stage2Metrics.rawRetrieved ?? stage2Metrics.candidatesDiscovered ?? pool.length,
      dedupedUnique: stage4Metrics.totalDeduped ?? stage2Metrics.candidatesDiscovered ?? pool.length,
      excludedByWorkspaceOrFilter: stage4Metrics.otherExcluded ?? 0,
      hardConstraintViolations: stage4Metrics.hardConstraintViolations ?? 0,
      validationRejected: stage4Metrics.validationRejected ?? 0,
      passedValidation: pool.length,
      submittedToNim: submittedToNimCount,
      verifiedCount: verifiedFinalCount,
      discoveryLeadCount,
    };

    const diagnostics: AiDiagnostics = {
      configuredModel: nim.modelName,
      activeProvider: aiProviderUsed,
      nimConfigured: nim.isConfigured,
      nimStatusCategory,
      nimLatencyMs,
      serperConfigured: runtimeCfg.serper.configured,
      serperStatusCategory: serperStatus?.statusCategory || (runtimeCfg.serper.configured ? 'not_run' : 'unconfigured'),
      serperLatencyMs: serperStatus?.latencyMs,
      analysisStageSuccess: Boolean(savedPlan.nimAnalysisOk),
      rankingStageSuccess,
      configSource: runtimeCfg.nim.source,
      fallbackUsed,
      fallbackReason,
      nimErrorType,
      toolsInvoked: [],
      stageTimingsMs,
      nimRoleAttempts,
      pipelineCounts,
      rubricVersion: REELMARK_RUBRIC_VERSION,
    };

    const synthesis = {
      executiveSummary,
      aiProviderUsed,
      fallbackUsed,
      fallbackReason,
      diagnostics,
      crossCheckNotes,
    };

    await env.DB.batch([
      ...updateStmts,
      env.DB.prepare(
        `UPDATE research_sessions
         SET status = 'completed', current_stage = 5, stage_label = ?, final_synthesis_json = ?, subrequests_used = subrequests_used + ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`,
      ).bind(STAGE_LABELS[5], JSON.stringify(synthesis), budget.count, now, sessionId, workspaceId),
      env.DB.prepare(
        `INSERT INTO research_steps (id, session_id, workspace_id, stage_number, stage_name, status, detail, metrics_json, created_at)
         VALUES (?, ?, ?, 5, 'Comparing results & ranking', 'completed', ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        sessionId,
        workspaceId,
        `Ranked ${verifiedFinalCount} verified recommendations and ${discoveryLeadCount} discovery leads with comparative rationales and clickable source citations.`,
        JSON.stringify({rankedCount: finalResults.length}),
        now,
      ),
      env.DB.prepare(
        `INSERT INTO discovery_runs
         (id, workspace_id, mode, query, category, custom_category_detail, filters_json, overrides_json, summary, results_json, ai_provider_used, created_at)
         VALUES (?, ?, 'deep_research', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        sessionId,
        workspaceId,
        row.query,
        row.category,
        row.custom_category_detail,
        row.filters_json,
        row.overrides_json,
        executiveSummary,
        JSON.stringify(finalResults),
        aiProviderUsed,
        now,
      ),
    ]);

    return getResearchSessionView(env, workspaceId, sessionId);
  }

  return getResearchSessionView(env, workspaceId, sessionId);
}
