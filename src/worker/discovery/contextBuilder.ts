import type {D1Database} from '@cloudflare/workers-types';
import type {
  DiscoveredTitle,
  DiscoveryFilters,
  InterpretedIntent,
  TemporaryOverrides,
} from '../../shared/types';
import type {RawCandidate} from '../sources/types';

export interface WorkspaceDiscoveryContext {
  workspaceId: string;
  positiveSignals: Array<{dimension: string; value: string; weight: number}>;
  negativeSignals: Array<{dimension: string; value: string; weight: number}>;
  exclusions: Array<{kind: string; value: string; normalizedValue: string}>;
  hiddenItemKeys: Set<string>;
  watchedItemKeys: Set<string>;
  dislikedTitles: Set<string>;
  likedTitles: string[];
}

export async function loadWorkspaceDiscoveryContext(
  db: D1Database,
  workspaceId: string,
  overrides: TemporaryOverrides = {},
): Promise<WorkspaceDiscoveryContext> {
  const [tasteRows, exclusionRows, libraryRows] = await Promise.all([
    db
      .prepare(
        `SELECT dimension, value, weight FROM taste_signals
         WHERE workspace_id = ? AND forgotten = 0
         ORDER BY ABS(weight) DESC LIMIT 40`,
      )
      .bind(workspaceId)
      .all<{dimension: string; value: string; weight: number}>(),
    db
      .prepare(`SELECT kind, value, normalized_value FROM exclusions WHERE workspace_id = ?`)
      .bind(workspaceId)
      .all<{kind: string; value: string; normalized_value: string}>(),
    db
      .prepare(
        `SELECT item_key, title, watched, sentiment, is_hidden, is_favorite, rating
         FROM library_items WHERE workspace_id = ? LIMIT 250`,
      )
      .bind(workspaceId)
      .all<{
        item_key: string;
        title: string;
        watched: number;
        sentiment: string | null;
        is_hidden: number;
        is_favorite: number;
        rating: number | null;
      }>(),
  ]);

  const suspended = new Set((overrides.suspendedDimensions || []).map((d) => d.toLowerCase()));
  const positiveSignals: Array<{dimension: string; value: string; weight: number}> = [];
  const negativeSignals: Array<{dimension: string; value: string; weight: number}> = [];

  if (!overrides.ignoreTasteProfile) {
    for (const row of tasteRows.results || []) {
      if (suspended.has(row.dimension.toLowerCase())) {
        continue;
      }
      if (row.weight >= 0) {
        positiveSignals.push(row);
      } else {
        negativeSignals.push(row);
      }
    }
  }

  const hiddenItemKeys = new Set<string>();
  const watchedItemKeys = new Set<string>();
  const dislikedTitles = new Set<string>();
  const likedTitles: string[] = [];

  for (const item of libraryRows.results || []) {
    if (item.is_hidden) {
      hiddenItemKeys.add(item.item_key);
    }
    if (item.watched && !overrides.ignoreWatchedHistory) {
      watchedItemKeys.add(item.item_key);
    }
    if (item.sentiment === 'dislike' || (item.rating !== null && item.rating <= 2)) {
      dislikedTitles.add(item.title.toLowerCase());
    }
    if (!overrides.ignoreTasteProfile && (item.sentiment === 'like' || item.is_favorite || (item.rating !== null && item.rating >= 4))) {
      likedTitles.push(item.title);
    }
  }

  return {
    workspaceId,
    positiveSignals,
    negativeSignals,
    exclusions: (exclusionRows.results || []).map((e) => ({
      kind: e.kind,
      value: e.value,
      normalizedValue: e.normalized_value,
    })),
    hiddenItemKeys,
    watchedItemKeys,
    dislikedTitles,
    likedTitles: likedTitles.slice(0, 12),
  };
}

export function checkCandidateExcluded(
  candidate: RawCandidate,
  ctx: WorkspaceDiscoveryContext,
  filters: DiscoveryFilters,
  intentAvoid: string[] = [],
  anchorExclusions: string[] = [],
): string | null {
  if (ctx.hiddenItemKeys.has(candidate.normalizedKey)) {
    return 'Hidden in personal library';
  }
  const titleLower = candidate.title.toLowerCase();
  if (ctx.dislikedTitles.has(titleLower)) {
    return 'Marked as disliked';
  }

  const textBlob = [
    candidate.title,
    candidate.description,
    candidate.creators || '',
    candidate.genres.join(' '),
    candidate.themes.join(' '),
  ]
    .join(' ')
    .toLowerCase();

  for (const ex of ctx.exclusions) {
    if (!ex.normalizedValue) continue;
    if (ex.kind === 'title' && titleLower.includes(ex.normalizedValue)) {
      return `Excluded title (${ex.value})`;
    }
    if (ex.kind === 'creator' && (candidate.creators || '').toLowerCase().includes(ex.normalizedValue)) {
      return `Excluded creator (${ex.value})`;
    }
    if (textBlob.includes(ex.normalizedValue)) {
      return `Excluded ${ex.kind} (${ex.value})`;
    }
  }

  const filterExclusions = [
    ...(filters.excludedFranchises || []),
    ...(filters.excludedTopics || []),
    ...intentAvoid,
  ];
  for (const term of filterExclusions) {
    const clean = term.trim().toLowerCase();
    if (clean.length >= 3 && textBlob.includes(clean)) {
      return `Matches avoid constraint (${term})`;
    }
  }

  for (const anchor of anchorExclusions) {
    const clean = anchor.trim().toLowerCase();
    if (clean.length >= 3 && titleLower === clean) {
      return `Anchor title (${anchor})`;
    }
  }

  // Runtime filter checks when metadata is present
  if (filters.runtime && filters.runtime !== 'any' && candidate.runtimeMinutes) {
    const rt = candidate.runtimeMinutes;
    if (filters.runtime === 'short_under_30' && rt > 35) return 'Exceeds 30m runtime filter';
    if (filters.runtime === 'under_90' && rt > 95) return 'Exceeds 90m runtime filter';
    if (filters.runtime === 'under_120' && rt > 125) return 'Exceeds 120m runtime filter';
    if (filters.runtime === 'feature_120_plus' && rt < 110) return 'Under 120m runtime filter';
  }

  if (filters.animationStyle && filters.animationStyle !== 'any' && candidate.format && candidate.format !== 'unknown') {
    if (filters.animationStyle === 'animation' && candidate.format !== 'animation') {
      return 'Live-action excluded by animation filter';
    }
    if (filters.animationStyle === 'live_action' && candidate.format === 'animation') {
      return 'Animation excluded by live-action filter';
    }
  }

  if (filters.language && candidate.language) {
    if (!candidate.language.toLowerCase().includes(filters.language.toLowerCase())) {
      return `Language mismatch (${candidate.language})`;
    }
  }

  if (filters.country && candidate.country) {
    if (!candidate.country.toLowerCase().includes(filters.country.toLowerCase())) {
      return `Country mismatch (${candidate.country})`;
    }
  }

  if (filters.releasePeriod && candidate.year) {
    const yr = candidate.year;
    if (filters.releasePeriod === 'pre_1980' && yr >= 1980) return 'Outside pre-1980 release period';
    if (filters.releasePeriod === '1980s_1990s' && (yr < 1980 || yr > 1999)) return 'Outside 1980s–1990s period';
    if (filters.releasePeriod === '2000s_2010s' && (yr < 2000 || yr > 2019)) return 'Outside 2000s–2010s period';
    if (filters.releasePeriod === '2020s' && yr < 2020) return 'Outside 2020s release period';
  }

  return null;
}

export function deterministicInterpretPrompt(
  query: string,
  category: string,
  filters: DiscoveryFilters,
  overrides: TemporaryOverrides,
): InterpretedIntent {
  const lower = query.toLowerCase();
  const stopWords = new Set([
    'i', 'want', 'something', 'find', 'me', 'a', 'an', 'the', 'with', 'and', 'or', 'that', 'will',
    'to', 'like', 'similar', 'about', 'for', 'show', 'really', 'very', 'more', 'without', 'being',
    'main', 'plot', 'have', 'probably', 'never', 'heard', 'of', 'watch', 'worth', 'watching', 'anything',
  ]);

  const avoid: string[] = [];
  const withoutMatches = lower.match(/(?:without|no|avoid|except|not)\s+([a-z0-9\s-]{3,28})/g) || [];
  for (const m of withoutMatches) {
    const cleaned = m.replace(/^(?:without|no|avoid|except|not)\s+/i, '').split(/[,.]/)[0].trim();
    if (cleaned.length >= 3) {
      avoid.push(cleaned);
    }
  }

  const moodTokens = [
    'dark', 'funny', 'clever', 'eerie', 'mystery', 'cozy', 'bleak', 'surreal', 'unsettling',
    'whimsical', 'tense', 'melancholic', 'absurd', 'contemplative', 'satirical', 'warm', 'gritty',
  ].filter((t) => lower.includes(t) || (overrides.temporaryMood || '').toLowerCase().includes(t));

  const obscurityTarget =
    overrides.temporaryObscurity ||
    filters.popularity ||
    (/obscure|unknown|never heard|hidden|forgotten|indie|cult|weird|unusual/i.test(lower)
      ? 'obscure_deep_cut'
      : 'any');

  const keywords = lower
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stopWords.has(w))
    .slice(0, 7);

  const catPhrase =
    category === 'everything'
      ? ''
      : category === 'other' && filters.customCategoryDetail
        ? filters.customCategoryDetail
        : category.replace(/_/g, ' ');

  const baseQuery = [keywords.slice(0, 4).join(' '), catPhrase].filter(Boolean).join(' ').trim() || query.slice(0, 60);

  return {
    moods: moodTokens,
    genres: filters.genre ? [filters.genre] : [],
    themes: keywords.slice(0, 4),
    narrativeStyle: [],
    atmosphere: moodTokens.slice(0, 2).join(', ') || undefined,
    animationStyle: /animat|cartoon|anime|stop-motion/i.test(lower)
      ? 'animated'
      : filters.animationStyle !== 'any'
        ? filters.animationStyle
        : undefined,
    characterArchetypes: [],
    preferredLength: filters.runtime && filters.runtime !== 'any' ? filters.runtime : undefined,
    releasePeriod: filters.releasePeriod,
    language: filters.language,
    obscurityTarget,
    avoid,
    anchorTitles: [],
    searchQueries: [baseQuery, `${keywords.slice(0, 3).join(' ')} ${catPhrase || 'film series'}`.trim()].filter(Boolean),
  };
}

import type {MatchScoreBreakdown} from '../../shared/types';
import {validateWatchableCandidate} from '../sources/candidateValidator';

export function computeEvidenceScore(
  c: RawCandidate,
  query: string,
  intent: InterpretedIntent,
  ctx: WorkspaceDiscoveryContext,
  filters: DiscoveryFilters,
  modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity' = 'balanced',
  similarityCues: {
    premiseTerms?: string[];
    genres?: string[];
    narrativeTerms?: string[];
    characterTerms?: string[];
    moodTerms?: string[];
  } = {},
): MatchScoreBreakdown {
  const titleLower = c.title.toLowerCase();
  const descLower = (c.description || '').toLowerCase();
  const genreBlob = c.genres.join(' ').toLowerCase();
  const themeBlob = c.themes.join(' ').toLowerCase();
  const fullBlob = `${titleLower} ${descLower} ${genreBlob} ${themeBlob} ${(c.creators || '').toLowerCase()}`;

  const stopWords = new Set(['and', 'the', 'for', 'with', 'similar', 'like', 'movies', 'shows', 'series', 'something']);
  const baseQueryTerms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !stopWords.has(t));

  // 1. Premise Similarity (0..25)
  const premisePool = [...new Set([...(similarityCues.premiseTerms || []), ...intent.themes, ...baseQueryTerms])];
  let premiseHits = 0;
  for (const term of premisePool) {
    if (term.length >= 3 && fullBlob.includes(term.toLowerCase())) {
      premiseHits += 1;
    }
  }
  const premiseSimilarity = Math.min(25, premiseHits * 6);

  // 2. Genre Alignment (0..20)
  const targetGenres = [...new Set([...(similarityCues.genres || []), ...intent.genres, ...(filters.genre ? [filters.genre] : [])])];
  let genreHits = 0;
  for (const g of targetGenres) {
    const clean = g.trim().toLowerCase();
    if (clean.length >= 3 && (genreBlob.includes(clean) || fullBlob.includes(clean))) {
      genreHits += 1;
    }
  }
  const genreAlignment = Math.min(20, genreHits * 8);

  // 3. Narrative & Format Similarity (0..20)
  const narrativePool = [...new Set([...(similarityCues.narrativeTerms || []), ...intent.narrativeStyle])];
  let narrativeHits = 0;
  for (const n of narrativePool) {
    if (n.length >= 3 && fullBlob.includes(n.toLowerCase())) {
      narrativeHits += 1;
    }
  }
  let narrativeSimilarity = Math.min(16, narrativeHits * 6);
  if (filters.category !== 'everything' && filters.category !== 'other' && c.categoryHint === filters.category) {
    narrativeSimilarity = Math.min(20, narrativeSimilarity + 6);
  } else if (c.categoryHint !== 'unknown') {
    narrativeSimilarity = Math.min(20, narrativeSimilarity + 2);
  }

  // 4. Character Archetypes & Dynamics (0..15)
  const charPool = [...new Set([...(similarityCues.characterTerms || []), ...intent.characterArchetypes])];
  let charHits = 0;
  for (const ch of charPool) {
    if (ch.length >= 3 && fullBlob.includes(ch.toLowerCase())) {
      charHits += 1;
    }
  }
  const characterSimilarity = Math.min(15, charHits * 6);

  // 5. Mood & Atmosphere (0..15)
  const moodPool = [...new Set([...(similarityCues.moodTerms || []), ...intent.moods, ...(filters.mood ? [filters.mood] : [])])];
  let moodHits = 0;
  for (const m of moodPool) {
    if (m.length >= 3 && fullBlob.includes(m.toLowerCase())) {
      moodHits += 1;
    }
  }
  let moodAtmosphere = Math.min(15, moodHits * 6);
  if (modeBoost === 'obscurity' && c.popularityHint === 'obscure_deep_cut') {
    moodAtmosphere = Math.min(15, moodAtmosphere + 5);
  }

  // 6. User Preferences (-15..+10)
  let userPreferences = 0;
  for (const sig of ctx.positiveSignals) {
    if (fullBlob.includes(sig.value.toLowerCase())) {
      userPreferences += Math.min(4, Math.max(1, sig.weight));
    }
  }
  for (const sig of ctx.negativeSignals) {
    if (fullBlob.includes(sig.value.toLowerCase())) {
      userPreferences -= 6;
    }
  }
  if (modeBoost === 'serendipity' && ctx.watchedItemKeys.has(c.normalizedKey)) {
    userPreferences -= 12;
  }
  userPreferences = Math.max(-15, Math.min(10, Math.round(userPreferences)));

  const evidenceDimensions = [
    premiseSimilarity > 0,
    genreAlignment > 0,
    narrativeSimilarity > 4,
    characterSimilarity > 0,
    moodAtmosphere > 0,
  ].filter(Boolean).length;

  const rawTotal = Math.max(
    0,
    Math.min(
      98,
      Math.round(
        premiseSimilarity + genreAlignment + narrativeSimilarity + characterSimilarity + moodAtmosphere + userPreferences,
      ),
    ),
  );

  let confidence: MatchScoreBreakdown['confidence'] = 'insufficient';
  if (rawTotal >= 60 && evidenceDimensions >= 3) {
    confidence = 'high';
  } else if (rawTotal >= 34 && evidenceDimensions >= 2) {
    confidence = 'medium';
  } else if (rawTotal >= 18 && evidenceDimensions >= 1) {
    confidence = 'low';
  }

  return {
    premiseSimilarity,
    genreAlignment,
    narrativeSimilarity,
    characterSimilarity,
    moodAtmosphere,
    userPreferences,
    confidence,
    evidenceCount: evidenceDimensions,
  };
}

export function deterministicScoreAndFormat(
  candidates: RawCandidate[],
  query: string,
  intent: InterpretedIntent,
  ctx: WorkspaceDiscoveryContext,
  filters: DiscoveryFilters,
  modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity' = 'balanced',
  limit = 8,
  similarityCues: {
    premiseTerms?: string[];
    genres?: string[];
    narrativeTerms?: string[];
    characterTerms?: string[];
    moodTerms?: string[];
    anchorTitles?: string[];
  } = {},
): DiscoveredTitle[] {
  const allowFranchises = /\b(franchise|cinematic universe|series of films)\b/i.test(query);
  const queryTerms = [
    ...query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3),
    ...(similarityCues.premiseTerms || []),
    ...(similarityCues.genres || []),
  ];

  const scored: DiscoveredTitle[] = [];
  for (const c of candidates) {
    const validation = validateWatchableCandidate(c, {
      allowFranchises,
      requestedCategory: filters.category,
      anchorTitles: similarityCues.anchorTitles || intent.anchorTitles,
      queryTerms,
    });
    if (!validation.valid) {
      continue;
    }

    const normalizedCandidate: RawCandidate = {
      ...c,
      categoryHint: validation.classifiedCategory,
    };

    const breakdown = computeEvidenceScore(normalizedCandidate, query, intent, ctx, filters, modeBoost, similarityCues);
    const total = Math.max(
      0,
      Math.min(
        98,
        breakdown.premiseSimilarity +
          breakdown.genreAlignment +
          breakdown.narrativeSimilarity +
          breakdown.characterSimilarity +
          breakdown.moodAtmosphere +
          breakdown.userPreferences,
      ),
    );

    // Never return zero-evidence junk with inflated confidence
    if (breakdown.confidence === 'insufficient' || total < 18) {
      continue;
    }

    const fitFactors: string[] = [];
    if (breakdown.premiseSimilarity >= 6) fitFactors.push(`Premise alignment (+${breakdown.premiseSimilarity})`);
    if (breakdown.genreAlignment >= 8) fitFactors.push(`Genre match (+${breakdown.genreAlignment})`);
    if (breakdown.narrativeSimilarity >= 6) fitFactors.push(`Narrative & format (+${breakdown.narrativeSimilarity})`);
    if (breakdown.characterSimilarity >= 6) fitFactors.push(`Character archetype (+${breakdown.characterSimilarity})`);
    if (breakdown.moodAtmosphere >= 6) fitFactors.push(`Mood & atmosphere (+${breakdown.moodAtmosphere})`);
    if (normalizedCandidate.sources.length >= 2) {
      fitFactors.push(`Corroborated across ${normalizedCandidate.sources.length} sources`);
    }

    const obscurityLabel: DiscoveredTitle['obscurityLabel'] =
      normalizedCandidate.popularityHint === 'mainstream'
        ? 'Mainstream'
        : normalizedCandidate.popularityHint === 'cult_indie'
          ? 'Cult / Indie'
          : normalizedCandidate.sources.some((s) => s.source === 'Internet Archive')
            ? 'Archival / Niche'
            : 'Deep Cut';

    scored.push({
      itemKey: normalizedCandidate.normalizedKey,
      title: normalizedCandidate.title,
      category: normalizedCandidate.categoryHint,
      year: normalizedCandidate.year ?? null,
      runtimeMinutes: normalizedCandidate.runtimeMinutes ?? null,
      country: normalizedCandidate.country ?? null,
      language: normalizedCandidate.language ?? null,
      creators: normalizedCandidate.creators ?? null,
      format: normalizedCandidate.format || 'unknown',
      genres: normalizedCandidate.genres,
      moods: normalizedCandidate.moods.length ? normalizedCandidate.moods : intent.moods.slice(0, 3),
      themes: normalizedCandidate.themes,
      summary: normalizedCandidate.description || 'Verified entry retrieved from external entertainment records.',
      rationale:
        fitFactors.length > 0
          ? `Evidence-scored match (${breakdown.confidence} confidence): ${fitFactors.slice(0, 3).join(', ')}.`
          : `Matched via ${normalizedCandidate.sources.map((s) => s.source).join(' & ')}.`,
      fitFactors,
      obscurityLabel,
      availabilityHint:
        normalizedCandidate.sources[0]?.source === 'Internet Archive' ? 'Streamable on Internet Archive' : null,
      posterUrl: normalizedCandidate.posterUrl ?? null,
      sources: normalizedCandidate.sources,
      matchScore: total,
      confidence: breakdown.confidence,
      scoreBreakdown: breakdown,
      verifiedBySources: normalizedCandidate.sources.some((s) => s.verified),
    });
  }

  scored.sort((a, b) => b.matchScore - a.matchScore);
  return scored.slice(0, limit);
}
