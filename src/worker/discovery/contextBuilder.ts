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

export function deterministicScoreAndFormat(
  candidates: RawCandidate[],
  query: string,
  intent: InterpretedIntent,
  ctx: WorkspaceDiscoveryContext,
  filters: DiscoveryFilters,
  modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity' = 'balanced',
  limit = 8,
): DiscoveredTitle[] {
  const queryTerms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2);

  const scored = candidates.map((c) => {
    const blob = `${c.title} ${c.description} ${c.genres.join(' ')} ${c.themes.join(' ')} ${c.creators || ''}`.toLowerCase();
    let score = 45;

    // Multi-source corroboration bonus
    score += Math.min(18, c.sources.length * 7);

    // Query keyword overlap
    let hits = 0;
    for (const term of queryTerms) {
      if (blob.includes(term)) hits += 1;
    }
    score += Math.min(22, hits * 5);

    // Category alignment
    if (filters.category !== 'everything' && filters.category !== 'other' && c.categoryHint === filters.category) {
      score += 10;
    }

    // Taste profile influence
    for (const sig of ctx.positiveSignals) {
      if (blob.includes(sig.value.toLowerCase())) {
        score += Math.min(10, sig.weight * 3);
      }
    }
    for (const sig of ctx.negativeSignals) {
      if (blob.includes(sig.value.toLowerCase())) {
        score -= 10;
      }
    }

    // Mode-specific calibration
    if (modeBoost === 'obscurity' || intent.obscurityTarget === 'obscure_deep_cut') {
      if (c.popularityHint === 'obscure_deep_cut') score += 14;
      if (c.popularityHint === 'cult_indie') score += 8;
      if (c.popularityHint === 'mainstream') score -= 12;
    }
    if (modeBoost === 'mood') {
      for (const m of intent.moods) {
        if (blob.includes(m.toLowerCase())) score += 9;
      }
    }
    if (modeBoost === 'serendipity') {
      if (ctx.watchedItemKeys.has(c.normalizedKey)) score -= 25;
      if (c.popularityHint === 'obscure_deep_cut') score += 12;
    }

    const fitFactors: string[] = [];
    if (c.sources.length >= 2) fitFactors.push(`Cross-checked across ${c.sources.length} sources`);
    if (c.format === 'animation') fitFactors.push('Animated medium');
    if (c.popularityHint === 'obscure_deep_cut') fitFactors.push('Under-seen / archival pick');
    if (hits > 0) fitFactors.push(`Matches ${hits} thematic cue${hits > 1 ? 's' : ''}`);
    if (fitFactors.length === 0) fitFactors.push('Verified catalog match');

    const obscurityLabel: DiscoveredTitle['obscurityLabel'] =
      c.popularityHint === 'mainstream'
        ? 'Mainstream'
        : c.popularityHint === 'cult_indie'
          ? 'Cult / Indie'
          : c.sources.some((s) => s.source === 'Internet Archive')
            ? 'Archival / Niche'
            : 'Deep Cut';

    return {
      itemKey: c.normalizedKey,
      title: c.title,
      category: c.categoryHint || filters.category,
      year: c.year ?? null,
      runtimeMinutes: c.runtimeMinutes ?? null,
      country: c.country ?? null,
      language: c.language ?? null,
      creators: c.creators ?? null,
      format: c.format || 'unknown',
      genres: c.genres,
      moods: c.moods.length ? c.moods : intent.moods.slice(0, 3),
      themes: c.themes,
      summary: c.description || 'Verified entry retrieved from external entertainment records.',
      rationale: `Selected via ${c.sources.map((s) => s.source).join(' & ')} metadata matching your ${
        intent.moods.length ? `${intent.moods.slice(0, 2).join(', ')} ` : ''
      }criteria.`,
      fitFactors,
      obscurityLabel,
      availabilityHint: c.sources[0]?.source === 'Internet Archive' ? 'Streamable on Internet Archive' : null,
      posterUrl: c.posterUrl ?? null,
      sources: c.sources,
      matchScore: Math.max(20, Math.min(98, Math.round(score))),
      verifiedBySources: c.sources.some((s) => s.verified),
    } satisfies DiscoveredTitle;
  });

  scored.sort((a, b) => b.matchScore - a.matchScore);
  return scored.slice(0, limit);
}
