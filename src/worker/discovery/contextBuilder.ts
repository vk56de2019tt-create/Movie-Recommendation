import type {D1Database} from '@cloudflare/workers-types';
import type {
  DiscoveredTitle,
  DiscoveryFilters,
  InterpretedIntent,
  MatchEvidenceDetail,
  MatchScoreBreakdown,
  TemporaryOverrides,
} from '../../shared/types';
import {isCrediblyVerifiedBySources, validateWatchableCandidate} from '../sources/candidateValidator';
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
         ORDER BY ABS(weight) DESC LIMIT 100`,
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
         FROM library_items WHERE workspace_id = ? LIMIT 500`,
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
    likedTitles: likedTitles.slice(0, 40),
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
    'but', 'style', 'atmosphere', 'vibe', 'vibes', 'movies', 'shows', 'series', 'films', 'movie', 'film',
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
    'mature', 'grounded', 'noir',
  ].filter((t) => lower.includes(t) || (overrides.temporaryMood || '').toLowerCase().includes(t));

  const inferredGenres = [
    {pattern: /\b(?:sci[-\s]?fi|science fiction)\b/i, genre: 'Sci-Fi'},
    {pattern: /\baction\b/i, genre: 'Action'},
    {pattern: /\badventure\b/i, genre: 'Adventure'},
    {pattern: /\b(?:comedy|funny)\b/i, genre: 'Comedy'},
    {pattern: /\bcrime\b/i, genre: 'Crime'},
    {pattern: /\bdrama\b/i, genre: 'Drama'},
    {pattern: /\bfantasy\b/i, genre: 'Fantasy'},
    {pattern: /\bhorror\b/i, genre: 'Horror'},
    {pattern: /\bmystery\b/i, genre: 'Mystery'},
    {pattern: /\bromance\b/i, genre: 'Romance'},
    {pattern: /\bthriller\b/i, genre: 'Thriller'},
    {pattern: /\bwestern\b/i, genre: 'Western'},
    {pattern: /\b(?:documentar(?:y|ies)|docuseries)\b/i, genre: 'Documentary'},
  ]
    .filter(({pattern}) => pattern.test(lower))
    .map(({genre}) => genre);

  const characterArchetypes: string[] = [];
  const asksForCapableFemaleCharacters =
    /\b(?:girls?|women|female|heroines?)\b/i.test(lower) &&
    /\b(?:cool|strong|badass|capable|competent|interesting|awesome|smart)\b/i.test(lower);
  if (asksForCapableFemaleCharacters || /\b(?:female|women)[- ]led\b|\bfemale protagonists?\b/i.test(lower)) {
    characterArchetypes.push(
      'strong female character',
      'capable female character',
      'female protagonist',
      'female hero',
      'capable women',
    );
  }
  if (/\bclever female villain\b|\bfemale villain\b/i.test(lower)) {
    characterArchetypes.push('clever female villain', 'female antagonist');
  }
  if (/\boverpowered (?:main )?character\b|\boverpowered protagonist\b/i.test(lower)) {
    characterArchetypes.push('overpowered protagonist');
  }

  const narrativeStyle = /\boverarching plot\b|\bstrong serialized plot\b/i.test(lower)
    ? ['serialized overarching plot']
    : [];

  const obscurityTarget =
    overrides.temporaryObscurity ||
    filters.popularity ||
    (/obscure|unknown|never heard|hidden|forgotten|indie|cult|weird|unusual/i.test(lower)
      ? 'obscure_deep_cut'
      : 'any');

  const keywords = lower
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stopWords.has(w))
    .slice(0, 7);

  const genres = [...new Set([...(filters.genre ? [filters.genre] : []), ...inferredGenres])];

  const catPhrase =
    category === 'everything'
      ? ''
      : category === 'other' && filters.customCategoryDetail
        ? filters.customCategoryDetail
        : category.replace(/_/g, ' ');

  const baseQuery = [keywords.slice(0, 4).join(' '), genres.slice(0, 2).join(' '), catPhrase]
    .filter(Boolean)
    .join(' ')
    .trim() || query.slice(0, 60);

  return {
    moods: moodTokens,
    genres,
    themes: keywords.slice(0, 4),
    narrativeStyle,
    atmosphere: moodTokens.slice(0, 2).join(', ') || undefined,
    animationStyle: /animat|cartoon|anime|stop-motion/i.test(lower)
      ? 'animated'
      : filters.animationStyle !== 'any'
        ? filters.animationStyle
        : undefined,
    characterArchetypes: [...new Set(characterArchetypes)],
    preferredLength: filters.runtime && filters.runtime !== 'any'
      ? filters.runtime
      : /\b(?:short|brief|quick)\b/i.test(lower)
        ? 'short'
        : undefined,
    releasePeriod: filters.releasePeriod,
    language: filters.language,
    obscurityTarget,
    avoid,
    anchorTitles: [],
    searchQueries: [baseQuery, `${keywords.slice(0, 3).join(' ')} ${catPhrase || 'film series'}`.trim()].filter(Boolean),
  };
}

export interface SimilarityScoringCues {
  premiseTerms?: string[];
  genres?: string[];
  partiallySharedGenres?: string[];
  narrativeTerms?: string[];
  characterTerms?: string[];
  moodTerms?: string[];
  anchorTitles?: string[];
}

const GENERIC_WEAK_TOKENS = new Set([
  'lone', 'star', 'story', 'stories', 'series', 'film', 'films', 'movie', 'movies', 'show', 'shows',
  'television', 'local', 'larger', 'drawn', 'tightly', 'shared', 'narrative', 'character', 'characters',
  'person', 'people', 'solver', 'problem', 'world', 'life', 'time', 'great', 'good', 'best', 'young',
  'human', 'driven', 'based', 'style', 'elements', 'threads', 'thread', 'between', 'through', 'against',
  'around', 'into', 'with', 'from', 'that', 'this', 'more', 'mature', 'classic', 'modern', 'something',
]);

const BROAD_GENRE_TOKENS = new Set([
  'action', 'crime', 'drama', 'mystery', 'thriller', 'suspense', 'adventure', 'comedy', 'horror',
  'sci-fi', 'science fiction', 'fantasy', 'animation', 'animated', 'documentary', 'romance',
  'western', 'police', 'detective',
]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildAnchorTokenSet(anchorTitles: string[]): Set<string> {
  const tokens = new Set<string>();
  for (const title of anchorTitles) {
    for (const part of title.toLowerCase().split(/[^a-z0-9]+/)) {
      if (part.length >= 3) {
        tokens.add(part);
      }
    }
  }
  return tokens;
}

function phraseMatchesText(phrase: string, textBlob: string, anchorTokens: Set<string>): 'exact' | 'concept' | 'none' {
  const clean = phrase.trim().toLowerCase();
  if (clean.length < 3) return 'none';

  // Exact multi-word or hyphenated phrase match (with word boundaries)
  const boundaryRe = new RegExp(`\\b${escapeRegExp(clean).replace(/\s+/g, '[\\s-]+')}\\b`, 'i');
  if (boundaryRe.test(textBlob)) {
    // Reject single generic tokens or anchor title words when passed as standalone terms
    if (!clean.includes(' ') && !clean.includes('-')) {
      if (anchorTokens.has(clean) || GENERIC_WEAK_TOKENS.has(clean)) {
        return 'none';
      }
    }
    return 'exact';
  }

  // Multi-word phrase: require at least 2 meaningful domain tokens to co-occur in the text
  const subTokens = clean
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !GENERIC_WEAK_TOKENS.has(w) && !anchorTokens.has(w));
  if (subTokens.length >= 2) {
    let matched = 0;
    for (const tok of subTokens) {
      if (new RegExp(`\\b${escapeRegExp(tok)}`, 'i').test(textBlob)) {
        matched += 1;
      }
    }
    const threshold = subTokens.length === 2 ? 2 : Math.max(2, Math.ceil(subTokens.length * 0.6));
    if (matched >= threshold) {
      return 'concept';
    }
  }

  return 'none';
}

function scoreConceptPool(
  terms: string[],
  textBlob: string,
  anchorTokens: Set<string>,
  options: {exactWeight: number; conceptWeight: number; maxScore: number; ignoreBroadGenres?: boolean},
): {score: number; hits: number; matchedTerms: string[]} {
  const seen = new Set<string>();
  let total = 0;
  let hits = 0;
  const matchedTerms: string[] = [];

  for (const rawTerm of terms) {
    const clean = rawTerm.trim().toLowerCase();
    if (!clean || clean.length < 3 || seen.has(clean)) continue;
    seen.add(clean);

    if (options.ignoreBroadGenres && BROAD_GENRE_TOKENS.has(clean)) {
      continue;
    }

    const match = phraseMatchesText(clean, textBlob, anchorTokens);
    if (match === 'exact') {
      total += options.exactWeight;
      hits += 1;
      matchedTerms.push(rawTerm);
    } else if (match === 'concept') {
      total += options.conceptWeight;
      hits += 1;
      matchedTerms.push(rawTerm);
    }
  }

  return {score: Math.min(options.maxScore, total), hits, matchedTerms};
}

function extractEvidenceExcerpt(text: string, term: string): string | null {
  const clean = term.trim();
  if (!clean) return null;
  const normalized = clean.toLowerCase();
  const words = normalized.split(/[^a-z0-9]+/).filter((word) => word.length >= 4);
  const sentences = text.split(/(?<=[.!?])\s+/);
  const sentence = sentences.find((part) => {
    const lower = part.toLowerCase();
    return lower.includes(normalized) || (words.length >= 2 && words.filter((word) => lower.includes(word)).length >= 2);
  });
  if (sentence) return sentence.trim().slice(0, 180);
  return text.toLowerCase().includes(normalized) ? text.trim().slice(0, 180) : null;
}

function evidenceDetail(
  dimension: MatchEvidenceDetail['dimension'],
  terms: string[],
  fields: Array<{source: MatchEvidenceDetail['source']; text: string}>,
): MatchEvidenceDetail | null {
  for (const term of terms) {
    for (const field of fields) {
      if (phraseMatchesText(term, field.text, new Set()) === 'none') continue;
      const excerpt = extractEvidenceExcerpt(field.text, term);
      if (excerpt) return {dimension, source: field.source, excerpt};
    }
  }
  return null;
}

export function computeEvidenceScore(
  c: RawCandidate,
  query: string,
  intent: InterpretedIntent,
  ctx: WorkspaceDiscoveryContext,
  filters: DiscoveryFilters,
  modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity' = 'balanced',
  similarityCues: SimilarityScoringCues = {},
  overrides?: TemporaryOverrides,
): MatchScoreBreakdown {
  const titleLower = c.title.toLowerCase();
  const descLower = (c.description || '').toLowerCase();
  const genreBlob = c.genres.join(' ').toLowerCase();
  const themeBlob = c.themes.join(' ').toLowerCase();
  const moodBlob = c.moods.join(' ').toLowerCase();
  const creatorLower = (c.creators || '').toLowerCase();
  const fullBlob = `${titleLower} ${descLower} ${genreBlob} ${themeBlob} ${moodBlob} ${creatorLower}`;

  const anchorList = [...(similarityCues.anchorTitles || []), ...(intent.anchorTitles || [])];
  const anchorTokens = buildAnchorTokenSet(anchorList);

  const hasExplicitSimilarityCues = Boolean(
    (similarityCues.premiseTerms && similarityCues.premiseTerms.length > 0) ||
      (similarityCues.characterTerms && similarityCues.characterTerms.length > 0) ||
      (similarityCues.narrativeTerms && similarityCues.narrativeTerms.length > 0),
  );

  // Only include free-form query tokens in general non-Similar-To modes (never leak reference titles)
  const stopWords = new Set([
    'and', 'the', 'for', 'with', 'similar', 'like', 'movies', 'shows', 'series', 'something',
    'find', 'want', 'more', 'mature', 'less', 'about', 'from', 'that', 'this', 'film', 'films',
  ]);
  const nonAnchorQueryTerms = hasExplicitSimilarityCues
    ? []
    : query
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 4 && !stopWords.has(t) && !anchorTokens.has(t) && !GENERIC_WEAK_TOKENS.has(t));

  // 1. Premise Similarity (0..25) — phrase & concept based, ignoring broad genres so genres aren't double-counted
  const premisePool = [...new Set([...(similarityCues.premiseTerms || []), ...intent.themes, ...nonAnchorQueryTerms])];
  const premiseEval = scoreConceptPool(premisePool, `${descLower} ${themeBlob}`, anchorTokens, {
    exactWeight: 7,
    conceptWeight: 5,
    maxScore: 25,
    ignoreBroadGenres: true,
  });
  // Allow title-only cue hits at half strength when description is short
  const titlePremiseEval =
    premiseEval.score === 0 && descLower.length < 40
      ? scoreConceptPool(premisePool, titleLower, anchorTokens, {
          exactWeight: 4,
          conceptWeight: 3,
          maxScore: 10,
          ignoreBroadGenres: true,
        })
      : {score: 0, hits: 0};
  const premiseSimilarity = Math.min(25, premiseEval.score + titlePremiseEval.score);

  // 2. Genre Alignment (0..20)
  // Core shared genres count full; partially shared genres count half
  const coreGenres = [...new Set([...(similarityCues.genres || []), ...intent.genres, ...(filters.genre ? [filters.genre] : [])])];
  const partialGenres = (similarityCues.partiallySharedGenres || []).filter(
    (g) => !coreGenres.some((cg) => cg.toLowerCase() === g.toLowerCase()),
  );
  let genreScore = 0;
  for (const g of coreGenres) {
    const clean = g.trim().toLowerCase();
    if (clean.length >= 3 && new RegExp(`\\b${escapeRegExp(clean)}\\b`, 'i').test(`${genreBlob} ${descLower}`)) {
      genreScore += 7;
    }
  }
  for (const g of partialGenres) {
    const clean = g.trim().toLowerCase();
    if (clean.length >= 3 && new RegExp(`\\b${escapeRegExp(clean)}\\b`, 'i').test(`${genreBlob} ${descLower}`)) {
      genreScore += 3;
    }
  }
  const genreAlignment = Math.min(20, genreScore);

  // 3. Narrative & Format Similarity (0..20) — zero free bonus just for category matching
  const narrativePool = [...new Set([...(similarityCues.narrativeTerms || []), ...intent.narrativeStyle])];
  const narrativeEval = scoreConceptPool(narrativePool, `${descLower} ${themeBlob}`, anchorTokens, {
    exactWeight: 7,
    conceptWeight: 5,
    maxScore: 20,
    ignoreBroadGenres: true,
  });
  const narrativeSimilarity = narrativeEval.score;

  // 4. Character Archetypes & Dynamics (0..15)
  const charPool = [...new Set([...(similarityCues.characterTerms || []), ...intent.characterArchetypes])];
  const charEval = scoreConceptPool(charPool, `${descLower} ${themeBlob}`, anchorTokens, {
    exactWeight: 7,
    conceptWeight: 5,
    maxScore: 15,
    ignoreBroadGenres: true,
  });
  const characterSimilarity = charPool.length === 0 || charEval.hits === 0 ? 0 : charEval.score;

  // 5. Mood & Atmosphere (0..15)
  const moodPool = [
    ...new Set([
      ...(similarityCues.moodTerms || []),
      ...intent.moods,
      ...(filters.mood ? [filters.mood] : []),
      ...(overrides?.temporaryMood ? [overrides.temporaryMood] : []),
    ]),
  ];
  const moodEval = scoreConceptPool(moodPool, `${descLower} ${moodBlob} ${themeBlob}`, anchorTokens, {
    exactWeight: 6,
    conceptWeight: 4,
    maxScore: 15,
    ignoreBroadGenres: true,
  });
  let moodAtmosphere = moodPool.length === 0 || moodEval.hits === 0 ? 0 : moodEval.score;
  if (moodAtmosphere > 0 && modeBoost === 'obscurity' && c.popularityHint === 'obscure_deep_cut' && (premiseSimilarity > 0 || genreAlignment > 0)) {
    moodAtmosphere = Math.min(15, moodAtmosphere + 3);
  } else if (moodAtmosphere > 0 && modeBoost === 'mood' && c.moods.some((m) => moodPool.some((mp) => mp.toLowerCase() === m.toLowerCase()))) {
    moodAtmosphere = Math.min(15, moodAtmosphere + 3);
  }

  // 6. User Preferences (-15..+10) — excluded from semantic evidenceDimensions!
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

  // Safeguard: superficial genre-only or single-dimension matches must stay low-confidence (< 34)
  let cappedPremise = premiseSimilarity;
  let cappedGenre = genreAlignment;
  let cappedMood = moodAtmosphere;
  let cappedNarrative = narrativeSimilarity;
  let cappedChar = characterSimilarity;
  let cappedUserPref = userPreferences;

  const evidenceDimensions = [
    cappedPremise > 0,
    cappedGenre > 0,
    cappedNarrative > 0,
    cappedChar > 0,
    cappedMood > 0,
  ].filter(Boolean).length;

  if (evidenceDimensions <= 1) {
    cappedPremise = Math.min(cappedPremise, 20);
    cappedGenre = Math.min(cappedGenre, 18);
    cappedNarrative = Math.min(cappedNarrative, 18);
    cappedUserPref = cappedUserPref > 0 ? Math.min(cappedUserPref, 6) : cappedUserPref;
  } else if (cappedPremise === 0 && cappedChar === 0 && cappedNarrative === 0) {
    // Genre + mood only without premise, character, or structure alignment
    cappedGenre = Math.min(cappedGenre, 16);
    cappedMood = Math.min(cappedMood, 12);
    cappedUserPref = cappedUserPref > 0 ? Math.min(cappedUserPref, 5) : cappedUserPref;
  }

  const semanticEvidenceTotal = Math.round(cappedPremise + cappedGenre + cappedNarrative + cappedChar + cappedMood);
  const evidenceDetails: MatchEvidenceDetail[] = [];
  const detailSpecs: Array<{
    dimension: MatchEvidenceDetail['dimension'];
    score: number;
    terms: string[];
    fields: Array<{source: MatchEvidenceDetail['source']; text: string}>;
  }> = [
    {dimension: 'premise', score: cappedPremise, terms: premiseEval.matchedTerms, fields: [
      {source: 'synopsis', text: c.description},
      {source: 'themes', text: c.themes.join('. ')},
    ]},
    {dimension: 'genre', score: cappedGenre, terms: coreGenres, fields: [
      {source: 'genres', text: c.genres.join('. ')},
      {source: 'synopsis', text: c.description},
    ]},
    {dimension: 'narrative', score: cappedNarrative, terms: narrativeEval.matchedTerms, fields: [
      {source: 'synopsis', text: c.description},
      {source: 'themes', text: c.themes.join('. ')},
    ]},
    {dimension: 'character', score: cappedChar, terms: charEval.matchedTerms, fields: [
      {source: 'synopsis', text: c.description},
      {source: 'themes', text: c.themes.join('. ')},
    ]},
    {dimension: 'mood', score: cappedMood, terms: moodEval.matchedTerms, fields: [
      {source: 'synopsis', text: c.description},
      {source: 'moods', text: c.moods.join('. ')},
      {source: 'themes', text: c.themes.join('. ')},
    ]},
  ];
  for (const spec of detailSpecs) {
    if (spec.score <= 0) continue;
    const detail = evidenceDetail(spec.dimension, spec.terms, spec.fields);
    if (detail) evidenceDetails.push(detail);
  }

  // Taste preferences can adjust ranking, but cannot increase semantic confidence.
  let confidence: MatchScoreBreakdown['confidence'] = 'insufficient';
  if (semanticEvidenceTotal >= 62 && evidenceDimensions >= 3) {
    confidence = 'high';
  } else if (semanticEvidenceTotal >= 36 && evidenceDimensions >= 2) {
    confidence = 'medium';
  } else if (semanticEvidenceTotal >= 14 && evidenceDimensions >= 1) {
    confidence = 'low';
  }

  return {
    premiseSimilarity: cappedPremise,
    genreAlignment: cappedGenre,
    narrativeSimilarity: cappedNarrative,
    characterSimilarity: cappedChar,
    moodAtmosphere: cappedMood,
    userPreferences: cappedUserPref,
    confidence,
    evidenceCount: evidenceDimensions,
    evidenceDetails,
  };
}

export function sumMatchScoreBreakdown(b: MatchScoreBreakdown): number {
  return Math.max(
    0,
    Math.min(
      98,
      Math.round(
        b.premiseSimilarity +
          b.genreAlignment +
          b.narrativeSimilarity +
          b.characterSimilarity +
          b.moodAtmosphere +
          b.userPreferences,
      ),
    ),
  );
}

const EVIDENCE_LABELS: Record<MatchEvidenceDetail['dimension'], string> = {
  premise: 'Premise',
  genre: 'Genre',
  narrative: 'Story structure',
  character: 'Character',
  mood: 'Tone',
};

const EVIDENCE_SOURCE_LABELS: Record<MatchEvidenceDetail['source'], string> = {
  synopsis: 'Synopsis',
  genres: 'Genre metadata',
  themes: 'Theme metadata',
  moods: 'Mood metadata',
};

function evidenceScoreForDimension(
  breakdown: MatchScoreBreakdown,
  dimension: MatchEvidenceDetail['dimension'],
): number {
  switch (dimension) {
    case 'premise': return breakdown.premiseSimilarity;
    case 'genre': return breakdown.genreAlignment;
    case 'narrative': return breakdown.narrativeSimilarity;
    case 'character': return breakdown.characterSimilarity;
    case 'mood': return breakdown.moodAtmosphere;
  }
}

function modelScoreForDimension(
  model: ModelEvidenceScores,
  dimension: MatchEvidenceDetail['dimension'],
): number | undefined {
  switch (dimension) {
    case 'premise': return model.premiseSimilarity;
    case 'genre': return model.genreAlignment;
    case 'narrative': return model.narrativeSimilarity;
    case 'character': return model.characterSimilarity;
    case 'mood': return model.moodAtmosphere;
  }
}

function maxScoreForDimension(dimension: MatchEvidenceDetail['dimension']): number {
  return dimension === 'premise' ? 25 : dimension === 'genre' || dimension === 'narrative' ? 20 : 15;
}

export function evidenceFitFactors(breakdown: MatchScoreBreakdown): string[] {
  return (breakdown.evidenceDetails || []).map((detail) =>
    `${EVIDENCE_LABELS[detail.dimension]} (+${evidenceScoreForDimension(breakdown, detail.dimension)}): ${EVIDENCE_SOURCE_LABELS[detail.source]} — “${detail.excerpt}”`,
  );
}

export function evidenceRationale(breakdown: MatchScoreBreakdown): string {
  const details = breakdown.evidenceDetails || [];
  if (details.length === 0) return 'Retrieved records do not contain enough specific evidence to explain a fit.';
  const reasons = details.map((detail) =>
    `${EVIDENCE_SOURCE_LABELS[detail.source]} evidence supports ${EVIDENCE_LABELS[detail.dimension].toLowerCase()}: “${detail.excerpt.replace(/[.!?]+$/, '')}”`,
  );
  return `Retrieved evidence: ${reasons.join('; ')}.`;
}
 
export type ModelEvidenceScores = Partial<
  Pick<
    MatchScoreBreakdown,
    'premiseSimilarity' | 'genreAlignment' | 'narrativeSimilarity' | 'characterSimilarity' | 'moodAtmosphere'
  >
>;

export function constrainModelScoresToEvidence(
  model: ModelEvidenceScores,
  evidence: MatchScoreBreakdown,
): MatchScoreBreakdown {
  const capToObserved = (proposed: number | undefined, observed: number, maximum: number): number => {
    const requested = typeof proposed === 'number' && Number.isFinite(proposed)
      ? Math.round(proposed)
      : observed;
    return Math.max(0, Math.min(maximum, observed, requested));
  };

  const breakdown: MatchScoreBreakdown = {
    premiseSimilarity: capToObserved(model.premiseSimilarity, evidence.premiseSimilarity, 25),
    genreAlignment: capToObserved(model.genreAlignment, evidence.genreAlignment, 20),
    narrativeSimilarity: capToObserved(model.narrativeSimilarity, evidence.narrativeSimilarity, 20),
    characterSimilarity: capToObserved(model.characterSimilarity, evidence.characterSimilarity, 15),
    moodAtmosphere: capToObserved(model.moodAtmosphere, evidence.moodAtmosphere, 15),
    // Personalization can adjust ranking, but never creates semantic evidence.
    userPreferences: evidence.userPreferences,
    confidence: 'insufficient',
    evidenceCount: 0,
    evidenceDetails: evidence.evidenceDetails?.filter((detail) =>
      capToObserved(
        modelScoreForDimension(model, detail.dimension),
        evidenceScoreForDimension(evidence, detail.dimension),
        maxScoreForDimension(detail.dimension),
      ) > 0,
    ),
  };

  breakdown.evidenceCount = [
    breakdown.premiseSimilarity > 0,
    breakdown.genreAlignment > 0,
    breakdown.narrativeSimilarity > 0,
    breakdown.characterSimilarity > 0,
    breakdown.moodAtmosphere > 0,
  ].filter(Boolean).length;

  const semanticEvidenceTotal =
    breakdown.premiseSimilarity +
    breakdown.genreAlignment +
    breakdown.narrativeSimilarity +
    breakdown.characterSimilarity +
    breakdown.moodAtmosphere;
  breakdown.confidence =
    semanticEvidenceTotal >= 62 && breakdown.evidenceCount >= 3
      ? 'high'
      : semanticEvidenceTotal >= 36 && breakdown.evidenceCount >= 2
        ? 'medium'
        : semanticEvidenceTotal >= 14 && breakdown.evidenceCount >= 1
          ? 'low'
          : 'insufficient';

  return breakdown;
}

export function deterministicScoreAndFormat(
  candidates: RawCandidate[],
  query: string,
  intent: InterpretedIntent,
  ctx: WorkspaceDiscoveryContext,
  filters: DiscoveryFilters,
  modeBoost: 'balanced' | 'obscurity' | 'mood' | 'serendipity' = 'balanced',
  limit = 8,
  similarityCues: SimilarityScoringCues = {},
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
    const total = sumMatchScoreBreakdown(breakdown);

    if (breakdown.confidence === 'insufficient' || total < 14) {
      continue;
    }

    const fitFactors = evidenceFitFactors(breakdown);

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
      moods: normalizedCandidate.moods.length ? normalizedCandidate.moods : intent.moods.slice(0, 6),
      themes: normalizedCandidate.themes,
      summary: normalizedCandidate.description || 'No synopsis was available from retrieved sources.',
      rationale: evidenceRationale(breakdown),
      fitFactors,
      obscurityLabel,
      availabilityHint: null,
      posterUrl: normalizedCandidate.posterUrl ?? null,
      sources: normalizedCandidate.sources,
      matchScore: total,
      confidence: breakdown.confidence,
      scoreBreakdown: breakdown,
      verifiedBySources: isCrediblyVerifiedBySources(
        normalizedCandidate.title,
        normalizedCandidate.categoryHint,
        normalizedCandidate.sources,
      ),
    });
  }

  scored.sort((a, b) => b.matchScore - a.matchScore);
  return scored.slice(0, limit);
}
