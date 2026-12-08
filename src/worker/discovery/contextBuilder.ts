import type {D1Database} from '@cloudflare/workers-types';
import type {
  DiscoveredTitle,
  DiscoveryFilters,
  InterpretedIntent,
  MatchEvidenceDetail,
  MatchScoreBreakdown,
  TemporaryOverrides,
} from '../../shared/types';
import {computeVerificationFields} from '../../shared/discoveryResults';
import {normalizeTitleForMatch, titlesMatchEquivalently} from '../../shared/textNormalization';
import {
  classifyCandidateKind,
  isCrediblyVerifiedBySources,
  validateWatchableCandidate,
} from '../sources/candidateValidator';
import type {RawCandidate} from '../sources/types';
import {REELMARK_SCORE_CEILINGS} from './rubric';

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
         WHERE workspace_id = ? AND forgotten = 0 AND weight != 0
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
      if (row.weight > 0) {
        positiveSignals.push(row);
      } else if (row.weight < 0) {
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

export interface HardConstraintSet {
  yearMin?: number;
  yearMax?: number;
  runtimeMin?: number;
  runtimeMinExclusive?: number;
  runtimeMax?: number;
  runtimeMaxExclusive?: number;
  country?: string;
  language?: string;
  format?: 'animation' | 'live_action' | 'hybrid';
  avoidMainstream?: boolean;
  /** Distinguishes explicit user/filter constraints from optional inferred signals. */
  explicit?: {
    year?: boolean;
    runtime?: boolean;
    country?: boolean;
    language?: boolean;
    format?: boolean;
  };
  /** Human-readable constraints that were explicitly requested by the user. */
  requested: string[];
  /** A deterministic contradiction that should stop provider calls. */
  conflict?: string;
}

export function hasActiveHardConstraints(constraints: HardConstraintSet | undefined): boolean {
  if (!constraints) return false;
  return Boolean(
    constraints.yearMin !== undefined ||
      constraints.yearMax !== undefined ||
      constraints.runtimeMin !== undefined ||
      constraints.runtimeMinExclusive !== undefined ||
      constraints.runtimeMax !== undefined ||
      constraints.runtimeMaxExclusive !== undefined ||
      constraints.country ||
      constraints.language ||
      constraints.format,
  );
}

const COUNTRY_ALIASES: Record<string, string[]> = {
  'united kingdom': ['united kingdom', 'british', 'uk', 'u.k.', 'britain', 'great britain', 'england', 'scotland', 'wales', 'northern ireland', 'gb'],
  'united states': ['united states', 'usa', 'u.s.', 'u.s.a.', 'us', 'american', 'america'],
  japan: ['japan', 'japanese', 'jp'],
  france: ['france', 'french', 'fr'],
  'south korea': ['south korea', 'korea', 'korean', 'republic of korea', 'kr'],
  germany: ['germany', 'german', 'de'],
  canada: ['canada', 'canadian', 'ca'],
  australia: ['australia', 'australian', 'au'],
  ireland: ['ireland', 'irish', 'ie'],
  india: ['india', 'indian', 'in'],
  spain: ['spain', 'spanish', 'es'],
  italy: ['italy', 'italian', 'it'],
  denmark: ['denmark', 'danish', 'dk'],
  sweden: ['sweden', 'swedish', 'se'],
  norway: ['norway', 'norwegian', 'no'],
  mexico: ['mexico', 'mexican', 'mx'],
  brazil: ['brazil', 'brazilian', 'br'],
  china: ['china', 'chinese', 'cn'],
};

const LANGUAGE_ALIASES: Record<string, string[]> = {
  english: ['english', 'en', 'eng'],
  japanese: ['japanese', 'ja', 'jpn'],
  french: ['french', 'fr', 'fra', 'fre'],
  korean: ['korean', 'ko', 'kor'],
  spanish: ['spanish', 'es', 'spa'],
  german: ['german', 'de', 'deu', 'ger'],
  italian: ['italian', 'it', 'ita'],
  mandarin: ['mandarin', 'chinese', 'zh', 'zho', 'chi'],
  cantonese: ['cantonese', 'yue', 'zh'],
  hindi: ['hindi', 'hi', 'hin'],
  portuguese: ['portuguese', 'pt', 'por'],
  swedish: ['swedish', 'sv', 'swe'],
  danish: ['danish', 'da', 'dan'],
  norwegian: ['norwegian', 'no', 'nor', 'nb', 'nn'],
};

function filterRuntimeLimits(runtime: DiscoveryFilters['runtime']): {
  min?: number;
  minExclusive?: number;
  max?: number;
  maxExclusive?: number;
} {
  switch (runtime) {
    case 'short_under_30':
      return {maxExclusive: 30};
    case 'under_90':
      return {maxExclusive: 90};
    case 'under_120':
      return {maxExclusive: 120};
    case 'feature_120_plus':
      return {min: 120};
    default:
      return {};
  }
}

function filterYearLimits(releasePeriod: DiscoveryFilters['releasePeriod']): {min?: number; max?: number} {
  switch (releasePeriod) {
    case 'pre_1980':
      return {max: 1979};
    case '1980s_1990s':
      return {min: 1980, max: 1999};
    case '2000s_2010s':
      return {min: 2000, max: 2019};
    case '2020s':
      return {min: 2020};
    default:
      return {};
  }
}

function inferCountryFromQuery(lower: string): string | undefined {
  const rules: Array<[RegExp, string]> = [
    [/\b(?:british|britain|great\s+britain|uk|u\.k\.|united\s+kingdom|england)\b/i, 'United Kingdom'],
    [/\b(?:japanese|japan)\b/i, 'Japan'],
    [/\b(?:french|france)\b/i, 'France'],
    [/\b(?:korean|south\s+korea)\b/i, 'South Korea'],
    [/\b(?:german|germany)\b/i, 'Germany'],
    [/\b(?:canadian|canada)\b/i, 'Canada'],
    [/\b(?:australian|australia)\b/i, 'Australia'],
    [/\b(?:irish|ireland)\b/i, 'Ireland'],
    [/\b(?:indian|india)\b/i, 'India'],
    [/\b(?:spanish|spain)\b/i, 'Spain'],
    [/\b(?:italian|italy)\b/i, 'Italy'],
    [/\b(?:danish|denmark)\b/i, 'Denmark'],
    [/\b(?:swedish|sweden)\b/i, 'Sweden'],
    [/\b(?:norwegian|norway)\b/i, 'Norway'],
    [/\b(?:mexican|mexico)\b/i, 'Mexico'],
    [/\b(?:brazilian|brazil)\b/i, 'Brazil'],
  ];
  for (const [pattern, country] of rules) {
    if (pattern.test(lower)) return country;
  }
  return undefined;
}

function inferLanguageFromQuery(lower: string): string | undefined {
  const rules: Array<[RegExp, string]> = [
    [/\benglish[- ]language\b|\bin\s+english\b|\benglish\s+spoken\b|\benglish\s+(?:film|movie|series|drama|comedy|mystery|thriller|show)s?\b/i, 'English'],
    [/\bjapanese[- ]language\b|\bin\s+japanese\b|\bjapanese\s+spoken\b/i, 'Japanese'],
    [/\bfrench[- ]language\b|\bin\s+french\b|\bfrench\s+spoken\b/i, 'French'],
    [/\bkorean[- ]language\b|\bin\s+korean\b|\bkorean\s+spoken\b/i, 'Korean'],
    [/\bspanish[- ]language\b|\bin\s+spanish\b|\bspanish\s+spoken\b/i, 'Spanish'],
    [/\bgerman[- ]language\b|\bin\s+german\b|\bgerman\s+spoken\b/i, 'German'],
    [/\bitalian[- ]language\b|\bin\s+italian\b|\bitalian\s+spoken\b/i, 'Italian'],
    [/\bmandarin[- ]language\b|\bin\s+mandarin\b|\bchinese[- ]language\b|\bin\s+chinese\b/i, 'Mandarin'],
    [/\bcantonese[- ]language\b|\bin\s+cantonese\b/i, 'Cantonese'],
    [/\bhindi[- ]language\b|\bin\s+hindi\b/i, 'Hindi'],
    [/\bportuguese[- ]language\b|\bin\s+portuguese\b/i, 'Portuguese'],
    [/\bswedish[- ]language\b|\bin\s+swedish\b/i, 'Swedish'],
    [/\bdanish[- ]language\b|\bin\s+danish\b/i, 'Danish'],
    [/\bnorwegian[- ]language\b|\bin\s+norwegian\b/i, 'Norwegian'],
  ];
  for (const [pattern, language] of rules) {
    if (pattern.test(lower)) return language;
  }
  return undefined;
}

const AVOID_MAINSTREAM_CLAUSE_RE =
  /\b(?:avoid|no|without|skip|exclude|not)\s+(?:the\s+)?(?:obvious\s+|very\s+|overly\s+)?(?:mainstream|popular|blockbuster|obvious)\b(?:\s+(?:picks?|choices?|titles?|shows?|movies?|films?|recommendations?|ones?))?/gi;

const MAINSTREAM_AVOID_TERM_RE =
  /^(?:the\s+)?(?:obvious\s+|very\s+|overly\s+)?(?:mainstream|popular|blockbuster|obvious)(?:\s+(?:picks?|choices?|titles?|shows?|movies?|films?|recommendations?|ones?))?$/i;

/**
 * Converts explicit filters and natural-language hard constraints into one deterministic set.
 * Contradictions are detected here, before any provider request is made.
 */
export function resolveHardConstraints(query: string, filters: DiscoveryFilters): HardConstraintSet {
  const lower = (query || '').toLowerCase();
  const requested: string[] = [];
  const filterRuntime = filterRuntimeLimits(filters.runtime);
  const filterYears = filterYearLimits(filters.releasePeriod);

  let yearMin = filterYears.min;
  let yearMax = filterYears.max;
  let runtimeMin = filterRuntime.min;
  let runtimeMinExclusive = filterRuntime.minExclusive;
  let runtimeMax = filterRuntime.max;
  let runtimeMaxExclusive = filterRuntime.maxExclusive;
  let country = filters.country;
  const language = filters.language;
  const format: HardConstraintSet['format'] =
    filters.animationStyle === 'animation' || filters.animationStyle === 'live_action' || filters.animationStyle === 'hybrid'
      ? filters.animationStyle
      : undefined;
  const avoidMainstream = new RegExp(AVOID_MAINSTREAM_CLAUSE_RE.source, 'i').test(lower);

  if (filters.country) requested.push(`country=${filters.country}`);
  if (filters.language) requested.push(`language=${filters.language}`);
  if (filters.releasePeriod) requested.push(`period=${filters.releasePeriod}`);
  if (filters.runtime && filters.runtime !== 'any') requested.push(`runtime=${filters.runtime}`);
  if (format) requested.push(`format=${format}`);
  if (avoidMainstream) requested.push('avoid mainstream picks');

  const decadeMatch = lower.match(/\b(18[0-9]0|19[2-9]0|20[0-3]0)s\b/);
  if (decadeMatch) {
    const start = Number(decadeMatch[1]);
    // "the 1800s" colloquially spans the whole 19th century.
    const end = start === 1800 ? 1899 : start + 9;
    yearMin = Math.max(yearMin ?? start, start);
    yearMax = Math.min(yearMax ?? end, end);
    requested.push(`release decade=${decadeMatch[0]}`);
  } else if (/\b(?:18|19|20)\d{2}\b/.test(lower)) {
    // Only treat a bare year as a release constraint when the query explicitly scopes it.
    const yearMatch = lower.match(
      /(?:\bfrom\b|\bin\b|\bset\s+in\b|\breleased\s+in\b|\bonly\s+(?:want\s+)?(?:movies?|films?|shows?|series?)?\s*(?:from|in)?)\s*((?:18|19|20)\d{2})\b/,
    );
    if (yearMatch) {
      const yr = Number(yearMatch[1]);
      yearMin = Math.max(yearMin ?? yr, yr);
      yearMax = Math.min(yearMax ?? yr, yr);
      requested.push(`release year=${yr}`);
    }
  }
  if (!decadeMatch && !requested.some((r) => r.startsWith('release year')) && /\bold\b/i.test(lower) && /\b(?:movie|film|black and white)\b/i.test(lower)) {
    yearMax = Math.min(yearMax ?? 1969, 1969);
    requested.push('release year<=1969');
  }

  const runtimeTextWithoutNegatedMax = lower.replace(
    /\bno\s+more\s+than\s+\d+(?:\s*(?:minutes?|mins?|m|hours?|hrs?|h))\b/g,
    ' ',
  );
  const runtimeTextWithoutNegatedMin = lower.replace(
    /\b(?:no|not)\s+(?:less|shorter)\s+than\s+\d+(?:\s*(?:minutes?|mins?|m|hours?|hrs?|h))\b/g,
    ' ',
  );

  const strictUnderMinutes = runtimeTextWithoutNegatedMin.match(/\b(?:under|less\s+than|shorter\s+than)\s*(\d{1,3})\s*(?:minutes?|mins?|m)\b/);
  if (strictUnderMinutes) {
    const val = Number(strictUnderMinutes[1]);
    runtimeMaxExclusive = Math.min(runtimeMaxExclusive ?? val, val);
    requested.push(`runtime<${val}m`);
  }
  const strictUnderHours = runtimeTextWithoutNegatedMin.match(/\b(?:under|less\s+than|shorter\s+than)\s*(\d{1,2})\s*(?:hours?|hrs?|h)\b/);
  if (strictUnderHours) {
    const val = Number(strictUnderHours[1]) * 60;
    runtimeMaxExclusive = Math.min(runtimeMaxExclusive ?? val, val);
    requested.push(`runtime<${val}m`);
  }
  const inclusiveMaxMinutes = lower.match(/\b(?:no\s+more\s+than|max(?:imum)?(?:\s+of)?)\s*(\d{1,3})\s*(?:minutes?|mins?|m)\b/);
  if (inclusiveMaxMinutes) {
    const val = Number(inclusiveMaxMinutes[1]);
    runtimeMax = Math.min(runtimeMax ?? val, val);
    requested.push(`runtime<=${val}m`);
  }
  const inclusiveMaxHours = lower.match(/\b(?:no\s+more\s+than|max(?:imum)?(?:\s+of)?)\s*(\d{1,2})\s*(?:hours?|hrs?|h)\b/);
  if (inclusiveMaxHours) {
    const val = Number(inclusiveMaxHours[1]) * 60;
    runtimeMax = Math.min(runtimeMax ?? val, val);
    requested.push(`runtime<=${val}m`);
  }
  const strictOverHours = runtimeTextWithoutNegatedMax.match(/\b(?:over|more\s+than|longer\s+than)\s*(\d{1,2})\s*(?:hours?|hrs?|h)\b/);
  if (strictOverHours) {
    const val = Number(strictOverHours[1]) * 60;
    runtimeMinExclusive = Math.max(runtimeMinExclusive ?? val, val);
    requested.push(`runtime>${val}m`);
  }
  const atLeastHours = lower.match(/\bat\s+least\s*(\d{1,2})\s*(?:hours?|hrs?|h)\b/);
  if (atLeastHours) {
    const val = Number(atLeastHours[1]) * 60;
    runtimeMin = Math.max(runtimeMin ?? val, val);
    requested.push(`runtime>=${val}m`);
  }
  const strictOverMinutes = runtimeTextWithoutNegatedMax.match(/\b(?:over|more\s+than|longer\s+than)\s*(\d{2,3})\s*(?:minutes?|mins?|m)\b/);
  if (strictOverMinutes) {
    const val = Number(strictOverMinutes[1]);
    runtimeMinExclusive = Math.max(runtimeMinExclusive ?? val, val);
    requested.push(`runtime>${val}m`);
  }
  const atLeastMinutes = lower.match(/\bat\s+least\s*(\d{2,3})\s*(?:minutes?|mins?|m)\b/);
  if (atLeastMinutes) {
    const val = Number(atLeastMinutes[1]);
    runtimeMin = Math.max(runtimeMin ?? val, val);
    requested.push(`runtime>=${val}m`);
  }
  const exactHours = lower.match(/\b(\d{1,2})[- ]hours?\s+(?:movie|film|runtime)\b/);
  if (exactHours) {
    const mins = Number(exactHours[1]) * 60;
    runtimeMin = Math.max(runtimeMin ?? mins, mins);
    requested.push(`runtime>=${mins}m`);
  }

  // Strip setting/filming phrases AND explicit language phrases before inferring production country
  // (e.g., "set in Japan" is setting, and "in Spanish" is language, not necessarily Spain).
  const countryScopeText = lower
    .replace(/\b(?:set|taking\s+place|takes\s+place|located|based|filmed|shot)\s+in\s+(?:[a-z][a-z'-]+(?:\s+[a-z][a-z'-]+){0,3})/gi, ' ')
    .replace(/\b(?:in\s+(?:english|japanese|french|korean|spanish|german|italian|hindi|portuguese|mandarin|cantonese|swedish|danish|norwegian)|(?:english|japanese|french|korean|spanish|german|italian|hindi|portuguese|mandarin|cantonese|swedish|danish|norwegian)[-\s]+(?:language|spoken))\b/gi, ' ');
  const queryCountry = inferCountryFromQuery(countryScopeText);
  if (queryCountry && !country) {
    country = queryCountry;
    requested.push(`country=${queryCountry}`);
  }
  const queryLanguage = inferLanguageFromQuery(lower);
  const effectiveLanguage = language || queryLanguage;
  if (queryLanguage && !language) requested.push(`language=${queryLanguage}`);

  let conflict: string | undefined;
  if (yearMin !== undefined && yearMax !== undefined && yearMin > yearMax) {
    conflict = `Contradictory release-date constraints: ${yearMin}–${yearMax}.`;
  }
  const effectiveRuntimeMin =
    runtimeMinExclusive !== undefined ? Math.max(runtimeMin ?? -Infinity, runtimeMinExclusive + 1) : runtimeMin;
  const effectiveRuntimeMax =
    runtimeMaxExclusive !== undefined ? Math.min(runtimeMax ?? Infinity, runtimeMaxExclusive - 1) : runtimeMax;
  if (effectiveRuntimeMin !== undefined && effectiveRuntimeMax !== undefined && effectiveRuntimeMin > effectiveRuntimeMax) {
    conflict = `Contradictory runtime constraints: minimum ${effectiveRuntimeMin}m exceeds maximum ${effectiveRuntimeMax}m.`;
  }
  if (/\bblack\s+and\s+white\b/i.test(lower) && /\bcolorful\b|\bcolourful\b|\bin\s+color\b/i.test(lower)) {
    conflict = conflict || 'Contradictory visual constraints: black-and-white and colorful cannot both describe the same print.';
  }
  if (/\bsilent\s+film\b/i.test(lower) && /\b(?:lots\s+of|much|heavy)\s+dialogue\b/i.test(lower)) {
    conflict = conflict || 'Contradictory audio constraints: a silent film cannot contain extensive dialogue.';
  }
  if (/\brecommend\s+(?:a|any)\s+movie\b/i.test(lower) && /\b(?:don'?t|do\s+not)\s+recommend\s+(?:any\s+)?movies?\b/i.test(lower)) {
    conflict = conflict || 'Contradictory request: recommends and forbids movie recommendations at the same time.';
  }

  return {
    yearMin,
    yearMax,
    runtimeMin,
    runtimeMinExclusive,
    runtimeMax,
    runtimeMaxExclusive,
    country,
    language: effectiveLanguage,
    format,
    avoidMainstream,
    explicit: {
      year: yearMin !== undefined || yearMax !== undefined,
      runtime:
        runtimeMin !== undefined ||
        runtimeMinExclusive !== undefined ||
        runtimeMax !== undefined ||
        runtimeMaxExclusive !== undefined,
      country: Boolean(country),
      language: Boolean(effectiveLanguage),
      format: Boolean(format),
    },
    requested: [...new Set(requested)],
    conflict,
  };
}

function splitMetadataTokens(raw: string): string[] {
  return raw
    .toLowerCase()
    .split(/[,;/|]+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function fieldContainsCountry(candidate: RawCandidate, country: string): boolean {
  if (!candidate.country) return false;
  const wanted = country.toLowerCase().trim();
  const aliases = COUNTRY_ALIASES[wanted] || [wanted];
  const tokens = splitMetadataTokens(candidate.country);
  return tokens.some((token) =>
    aliases.some((alias) => token === alias || new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'i').test(token)),
  );
}

function fieldContainsLanguage(candidate: RawCandidate, language: string): boolean {
  if (!candidate.language) return false;
  const wanted = language.toLowerCase().trim();
  const aliases = LANGUAGE_ALIASES[wanted] || [wanted];
  const tokens = splitMetadataTokens(candidate.language);
  return tokens.some((token) =>
    aliases.some((alias) => token === alias || new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'i').test(token)),
  );
}

export interface HardConstraintAssessment {
  violation?: string;
  unverified: string[];
}

export function assessHardConstraints(candidate: RawCandidate, constraints: HardConstraintSet | undefined): HardConstraintAssessment {
  if (!constraints) return {unverified: []};
  const unverified: string[] = [];

  if (constraints.yearMin !== undefined || constraints.yearMax !== undefined) {
    if (candidate.year == null) {
      unverified.push('release year');
    } else {
      if (constraints.yearMin !== undefined && candidate.year < constraints.yearMin) {
        return {violation: `Release year ${candidate.year} is before ${constraints.yearMin}`, unverified};
      }
      if (constraints.yearMax !== undefined && candidate.year > constraints.yearMax) {
        return {violation: `Release year ${candidate.year} is after ${constraints.yearMax}`, unverified};
      }
    }
  }

  if (
    constraints.runtimeMin !== undefined ||
    constraints.runtimeMinExclusive !== undefined ||
    constraints.runtimeMax !== undefined ||
    constraints.runtimeMaxExclusive !== undefined
  ) {
    if (candidate.runtimeMinutes == null) {
      unverified.push('runtime');
    } else {
      if (constraints.runtimeMin !== undefined && candidate.runtimeMinutes < constraints.runtimeMin) {
        return {violation: `Runtime ${candidate.runtimeMinutes}m is below ${constraints.runtimeMin}m`, unverified};
      }
      if (constraints.runtimeMinExclusive !== undefined && candidate.runtimeMinutes <= constraints.runtimeMinExclusive) {
        return {violation: `Runtime ${candidate.runtimeMinutes}m is not over ${constraints.runtimeMinExclusive}m`, unverified};
      }
      if (constraints.runtimeMax !== undefined && candidate.runtimeMinutes > constraints.runtimeMax) {
        return {violation: `Runtime ${candidate.runtimeMinutes}m exceeds ${constraints.runtimeMax}m`, unverified};
      }
      if (constraints.runtimeMaxExclusive !== undefined && candidate.runtimeMinutes >= constraints.runtimeMaxExclusive) {
        return {violation: `Runtime ${candidate.runtimeMinutes}m is not under ${constraints.runtimeMaxExclusive}m`, unverified};
      }
    }
  }

  if (constraints.country) {
    // Only inspect structured candidate.country metadata; never infer country from description text.
    if (candidate.country) {
      if (!fieldContainsCountry(candidate, constraints.country)) {
        return {violation: `Country of production (${candidate.country}) does not match ${constraints.country}`, unverified};
      }
    } else {
      unverified.push('country');
    }
  }

  if (constraints.language) {
    if (candidate.language) {
      if (!fieldContainsLanguage(candidate, constraints.language)) {
        return {violation: `Language (${candidate.language}) does not match ${constraints.language}`, unverified};
      }
    } else {
      unverified.push('language');
    }
  }

  if (constraints.format) {
    if (!candidate.format || candidate.format === 'unknown') {
      unverified.push('format');
    } else if (candidate.format !== constraints.format) {
      return {violation: `Format ${candidate.format} does not match ${constraints.format}`, unverified};
    }
  }

  return {unverified};
}

export function checkCandidateExcluded(
  candidate: RawCandidate,
  ctx: WorkspaceDiscoveryContext,
  filters: DiscoveryFilters,
  intentAvoid: string[] = [],
  anchorExclusions: string[] = [],
  constraints?: HardConstraintSet,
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

  const effectiveConstraints = constraints ?? resolveHardConstraints('', filters);
  const filterExclusions = [
    ...(filters.excludedFranchises || []),
    ...(filters.excludedTopics || []),
    ...intentAvoid,
  ];
  const avoidMainstreamRequested =
    Boolean(effectiveConstraints.avoidMainstream) ||
    filterExclusions.some((term) => MAINSTREAM_AVOID_TERM_RE.test(term.trim())) ||
    ctx.exclusions.some((ex) => MAINSTREAM_AVOID_TERM_RE.test(ex.normalizedValue));

  if (avoidMainstreamRequested && candidate.popularityHint === 'mainstream') {
    return 'Matches avoid constraint (mainstream)';
  }

  for (const ex of ctx.exclusions) {
    if (!ex.normalizedValue || MAINSTREAM_AVOID_TERM_RE.test(ex.normalizedValue)) continue;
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

  for (const term of filterExclusions) {
    const clean = term.trim().toLowerCase();
    if (MAINSTREAM_AVOID_TERM_RE.test(clean)) continue;
    if (clean.length >= 3 && textBlob.includes(clean)) {
      return `Matches avoid constraint (${term})`;
    }
  }

  for (const anchor of anchorExclusions) {
    const normalizedAnchor = normalizeTitleForMatch(anchor);
    if (normalizedAnchor.length < 3) continue;
    // Match the reference itself across Unicode apostrophes/dashes and disambiguated forms
    // such as "The Office (British TV series)" or "Pan’s Labyrinth".
    if (titlesMatchEquivalently(candidate.title, anchor)) {
      return `Anchor title (${anchor})`;
    }
    const normalizedTitle = normalizeTitleForMatch(candidate.title);
    if (new RegExp(`^${normalizedAnchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`).test(normalizedTitle)) {
      return `Anchor title (${anchor})`;
    }
  }

  const assessment = assessHardConstraints(candidate, effectiveConstraints);
  if (assessment.violation) {
    return assessment.violation;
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
    'slightly', 'somewhat', 'fairly', 'bit', 'little', 'picks', 'pick', 'choices', 'titles', 'obvious',
    'mainstream', 'avoid', 'exclude', 'skip',
  ]);

  const avoidMainstream = new RegExp(AVOID_MAINSTREAM_CLAUSE_RE.source, 'i').test(lower);
  const avoid: string[] = avoidMainstream ? ['mainstream'] : [];
  const strippedLower = lower
    .replace(AVOID_MAINSTREAM_CLAUSE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const withoutMatches = strippedLower.match(/(?:without|no|avoid|except|not)\s+([a-z0-9\s-]{3,28})/g) || [];
  for (const m of withoutMatches) {
    const cleaned = m.replace(/^(?:without|no|avoid|except|not)\s+/i, '').split(/[,.]/)[0].trim();
    if (
      cleaned.length >= 3 &&
      !MAINSTREAM_AVOID_TERM_RE.test(cleaned) &&
      !/^(?:shows?|movies?|films?|series|anime|more\s+than|less\s+than|under|over|longer\s+than|shorter\s+than)\b/i.test(
        cleaned,
      )
    ) {
      avoid.push(cleaned);
    }
  }

  const moodTokens = [
    'dark', 'funny', 'eerie', 'mystery', 'cozy', 'bleak', 'surreal', 'unsettling',
    'whimsical', 'tense', 'melancholic', 'absurd', 'contemplative', 'satirical', 'warm', 'gritty',
    'mature', 'grounded', 'noir', 'foreboding', 'ominous', 'uncanny', 'creepy', 'haunting', 'sinister',
  ].filter((t) => strippedLower.includes(t) || (overrides.temporaryMood || '').toLowerCase().includes(t));

  const inferredGenres = [
    {pattern: /\b(?:sci[-\s]?fi|science fiction|cyberpunk|space opera|first contact)\b/i, genre: 'Sci-Fi'},
    {pattern: /\baction\b|\bminimal cgi\b|\bpractical stunts\b|\bheist\b/i, genre: 'Action'},
    {pattern: /\badventure\b/i, genre: 'Adventure'},
    {pattern: /\b(?:comedy|funny|fun|sitcom|rom-com)\b/i, genre: 'Comedy'},
    {pattern: /\bcrime\b|\bdetective\b|\bwhodunit\b/i, genre: 'Crime'},
    {pattern: /\bdrama\b|\bmakes me cry\b|\btearjerker\b/i, genre: 'Drama'},
    {pattern: /\bfantasy\b|\bdragons?\b|\bwizard\b|\bmagic\b|\bmythical\b/i, genre: 'Fantasy'},
    {pattern: /\bhorror\b|\bscary\b|\bspooky\b|\bhaunted\b|\bgothic\b|\bslasher\b/i, genre: 'Horror'},
    {pattern: /\bmystery\b|\bunreliable narrator\b/i, genre: 'Mystery'},
    {pattern: /\bromance\b|\bromantic\b|\bdate night\b|\benemies to lovers\b/i, genre: 'Romance'},
    {pattern: /\bthriller\b|\bsuspense\b|\bespionage\b|\bspy\b|\bpolitical\b|\bnot boring\b/i, genre: 'Thriller'},
    {pattern: /\bwestern\b/i, genre: 'Western'},
    {pattern: /\b(?:documentar(?:y|ies)|docuseries)\b/i, genre: 'Documentary'},
    {pattern: /\b(?:animat(?:ed|ion)|hand-drawn|cartoon|anime)\b/i, genre: 'Animation'},
    {pattern: /\b(?:musical|choreography|song and dance)\b/i, genre: 'Music'},
    {pattern: /\b(?:historical|ancient rome|roman empire)\b/i, genre: 'History'},
  ]
    .filter(({pattern}) => pattern.test(strippedLower))
    .map(({genre}) => genre);

  if (/\bnot boring\b|\bexciting\b|\bfast-paced\b/.test(strippedLower)) {
    moodTokens.push('exciting', 'fast-paced', 'suspenseful');
  }
  if (/\bmakes me cry\b|\bsad\b|\bgrief\b|\btearjerker\b/.test(strippedLower)) {
    moodTokens.push('emotional', 'sad', 'melancholic');
  }
  if (/\bfun\b|\bgood time\b/.test(strippedLower)) {
    moodTokens.push('fun', 'lighthearted');
  }
  if (/\bweird\b|\bartsy\b|\bsurreal\b|\bexperimental\b/.test(strippedLower)) {
    moodTokens.push('surreal', 'experimental', 'arthouse');
  }
  if (/\bbinge\b/.test(strippedLower)) {
    moodTokens.push('bingeable');
  }
  if (/\bchristmas\b|\bholiday\b/.test(strippedLower)) {
    moodTokens.push('festive', 'warm');
  }

  const characterArchetypes: string[] = [];
  const asksForCapableFemaleCharacters =
    /\b(?:girls?|women|female|heroines?)\b/i.test(strippedLower) &&
    /\b(?:cool|strong|badass|capable|competent|interesting|awesome|smart)\b/i.test(strippedLower);
  if (asksForCapableFemaleCharacters || /\b(?:female|women)[- ]led\b|\bfemale protagonists?\b/i.test(strippedLower)) {
    characterArchetypes.push(
      'strong female character',
      'capable female character',
      'female protagonist',
      'female hero',
      'capable women',
    );
  }
  if (/\bclever female villain\b|\bfemale villain\b/i.test(strippedLower)) {
    characterArchetypes.push('clever female villain', 'female antagonist');
  }
  if (/\boverpowered (?:main )?character\b|\boverpowered protagonist\b/i.test(strippedLower)) {
    characterArchetypes.push('overpowered protagonist');
  }
  if (
    /\b(?:layered|complex|nuanced|flawed|morally\s+(?:grey|gray|ambiguous)|deeply\s+drawn|multidimensional)\s+(?:characters?|characterization|cast|protagonists?|relationships?|dynamics?)\b|\bcomplex\s+relationships?\b/i.test(
      strippedLower,
    )
  ) {
    characterArchetypes.push('layered characters', 'complex relationships');
  }

  const narrativeStyle: string[] = [];
  if (/\boverarching plot\b|\bstrong serialized plot\b/i.test(strippedLower)) {
    narrativeStyle.push('serialized overarching plot');
  }
  if (/\b(?:clever|intricate|ingenious|puzzle[-\s]?box|labyrinthine|interlocking|cerebral)\b/i.test(strippedLower)) {
    narrativeStyle.push('clever mystery', 'intricate plot');
  }
  if (/\b(?:unconventional|non[-\s]?linear|nonlinear|fragmented|antholog(?:y|ical)|experimental)\b/i.test(strippedLower)) {
    narrativeStyle.push('unconventional structure');
  }

  const obscurityTarget =
    overrides.temporaryObscurity ||
    filters.popularity ||
    (avoidMainstream || /obscure|unknown|never heard|hidden|forgotten|indie|cult|weird|unusual/i.test(lower)
      ? 'obscure_deep_cut'
      : 'any');

  const vagueQueryWords = new Set([
    'good', 'great', 'nice', 'something', 'anything', 'thing', 'stuff', 'tonight', 'today', 'now',
    'please', 'pls', 'need', 'want', 'boring', 'cool', 'really', 'very', 'too', 'not', 'non',
    'watch', 'watching', 'recommend', 'recommendation', 'recommendations', 'best', 'top', 'new',
    'old', 'little', 'much', 'more', 'less', 'like', 'similar', 'show', 'shows', 'movie', 'movies',
    'film', 'films', 'series', 'unusual', 'layered', 'characters', 'character', 'clever', 'eerie',
  ]);
  const queryWithoutAvoidClauses = strippedLower.replace(/(?:without|no|avoid|except|not)\s+[a-z0-9\s-]{3,28}/gi, ' ');
  const keywords = queryWithoutAvoidClauses
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stopWords.has(w) && !vagueQueryWords.has(w))
    .slice(0, 7);

  const genres = [...new Set([...(filters.genre ? [filters.genre] : []), ...inferredGenres])];
  const genreTokensLower = new Set(genres.flatMap((g) => g.toLowerCase().split(/\s+/)));

  const catPhrase =
    category === 'everything'
      ? ''
      : category === 'other' && filters.customCategoryDetail
        ? filters.customCategoryDetail
        : category.replace(/_/g, ' ');

  const genrePhrase = genres.slice(0, 2).join(' ');
  const moodPhrase = [...new Set(moodTokens)].slice(0, 2).join(' ');
  const strongKeywords = keywords.filter((word) => !vagueQueryWords.has(word) && !genreTokensLower.has(word.toLowerCase()));
  const themeTokens: string[] = [];
  if (/\b(?:unusual|distinctive|inventive|rich|strange|peculiar)?\s*(?:world[-\s]?building|worldbuilding|lore|realm)\b/i.test(strippedLower)) {
    themeTokens.push(/\bunusual\s+world[-\s]?building\b|\bunusual\s+worldbuilding\b/i.test(strippedLower) ? 'unusual worldbuilding' : 'worldbuilding');
  }
  for (const kw of strongKeywords) {
    if (!themeTokens.includes(kw)) {
      themeTokens.push(kw);
    }
  }

  const useGenreLedSearch =
    strongKeywords.length === 0 ||
    (genres.length > 0 && /\b(?:good|something|anything|not boring|watch tonight|need|want|pls|please)\b/.test(strippedLower));

  const queryCore = useGenreLedSearch
    ? [moodPhrase, genrePhrase].filter(Boolean).join(' ')
    : strongKeywords.slice(0, 3).join(' ');
  const fallbackCore = [genrePhrase, moodPhrase, catPhrase, 'acclaimed'].filter(Boolean).join(' ');
  const baseQuery =
    [queryCore, genrePhrase, catPhrase].filter(Boolean).join(' ').trim() ||
    fallbackCore ||
    query.slice(0, 60);

  const synonymAngles: string[] = [];
  const conceptProbeText = [
    strippedLower,
    ...themeTokens,
    ...narrativeStyle,
    ...characterArchetypes,
    ...moodTokens,
  ].join(' ');
  for (const group of CONCEPT_SYNONYM_GROUPS) {
    if (group.some((phrase) => conceptProbeText.includes(phrase))) {
      const alt = group.find((phrase) => !strippedLower.includes(phrase) && phrase.split(/\s+/).length <= 2);
      if (alt) {
        synonymAngles.push([alt, genrePhrase || catPhrase].filter(Boolean).join(' ').trim());
      }
    }
    if (synonymAngles.length >= 3) break;
  }

  const moodGenreQuery = [moodPhrase, genrePhrase, catPhrase].filter(Boolean).join(' ').trim();
  const obscurityTag = obscurityTarget === 'obscure_deep_cut' ? 'indie cult' : '';
  const keywordCatQuery = [strongKeywords.slice(0, 3).join(' '), catPhrase || genrePhrase || 'film series', obscurityTag]
    .filter(Boolean)
    .join(' ')
    .trim();

  const rawQueries = [
    baseQuery,
    ...synonymAngles,
    keywordCatQuery,
    moodGenreQuery,
    fallbackCore,
  ]
    .map((q) => {
      // Deduplicate repeated words inside an individual query string while preserving richer casing (e.g. "Sci-Fi")
      const seenIndex = new Map<string, number>();
      const outWords: string[] = [];
      for (const w of q.replace(/\s+/g, ' ').trim().split(' ')) {
        if (!w) continue;
        const wl = w.toLowerCase();
        const existingIdx = seenIndex.get(wl);
        if (existingIdx !== undefined) {
          if (outWords[existingIdx] === wl && w !== wl) {
            outWords[existingIdx] = w;
          }
          continue;
        }
        seenIndex.set(wl, outWords.length);
        outWords.push(w);
      }
      return outWords.join(' ');
    })
    .filter((q) => q.length >= 3);

  const searchQueries: string[] = [];
  const seenQueryKeys = new Set<string>();
  for (const q of rawQueries) {
    const norm = q.toLowerCase();
    if (!seenQueryKeys.has(norm)) {
      seenQueryKeys.add(norm);
      searchQueries.push(q);
    }
    if (searchQueries.length >= 5) break;
  }

  return {
    moods: [...new Set(moodTokens)],
    genres,
    themes: themeTokens.slice(0, 5),
    narrativeStyle: [...new Set(narrativeStyle)],
    atmosphere: [...new Set(moodTokens)].slice(0, 2).join(', ') || undefined,
    animationStyle: /animat|cartoon|anime|stop-motion/i.test(strippedLower)
      ? 'animated'
      : filters.animationStyle !== 'any'
        ? filters.animationStyle
        : undefined,
    characterArchetypes: [...new Set(characterArchetypes)],
    preferredLength: filters.runtime && filters.runtime !== 'any'
      ? filters.runtime
      : /\b(?:short|brief|quick)\b/i.test(strippedLower)
        ? 'short'
        : undefined,
    releasePeriod: filters.releasePeriod,
    language: filters.language,
    obscurityTarget,
    avoid: [...new Set(avoid)],
    anchorTitles: [],
    searchQueries,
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
  'slightly', 'avoid', 'obvious', 'mainstream', 'picks', 'pick',
]);

const BROAD_GENRE_TOKENS = new Set([
  'action', 'crime', 'drama', 'mystery', 'thriller', 'suspense', 'adventure', 'comedy', 'horror',
  'sci-fi', 'science fiction', 'fantasy', 'animation', 'animated', 'documentary', 'romance',
  'western', 'police', 'detective',
]);

const CONCEPT_SYNONYM_GROUPS: string[][] = [
  ['time loop', 'time-loop', 'reliving the same day', 'repeating the same day', 'trapped in a day', 'looping day', 'temporal loop', 'groundhog day'],
  ['amnesia', 'memory loss', 'lost memory', 'lost memories', 'wiped memory', 'severed memories', 'identity crisis', 'forgotten past'],
  ['corporate dystopia', 'alienated workplace', 'severed workers', 'soulless corporation', 'bureaucratic dystopia', 'workplace surveillance', 'office dystopia'],
  ['grief', 'mourning', 'bereavement', 'loss of a child', 'coping with death', 'grieving parents', 'dealing with loss', 'widowed'],
  ['unreliable narrator', 'fractured memory', 'deceptive narration', 'subjective reality', 'hallucinated perspective', 'questionable reality'],
  ['isolated outpost', 'remote station', 'snowbound', 'antarctic research', 'deep space station', 'cutoff settlement', 'cabin fever', 'trapped in isolation'],
  ['small town secrets', 'small-town secrets', 'hidden conspiracy', 'occult folklore', 'quiet town mystery', 'folk horror', 'rural cult'],
  ['unusual worldbuilding', 'worldbuilding', 'unusual setting', 'unusual world', 'distinctive setting', 'inventive setting', 'inventive world', 'peculiar world', 'strange world', 'otherworldly', 'otherworldly realm', 'alternate world', 'hidden realm', 'mythic lore', 'rich lore', 'folklore', 'arcane lore', 'surreal town', 'peculiar town', 'bizarre town', 'eccentric town', 'enigmatic forest', 'surreal setting', 'fantastic setting'],
  ['layered characters', 'layered characterization', 'rich characterization', 'nuanced characterization', 'deep characterization', 'complex characters', 'complex relationships', 'complicated relationships', 'nuanced relationships', 'morally complex', 'morally ambiguous', 'morally flawed', 'flawed characters', 'deeply drawn characters', 'multidimensional', 'psychological depth', 'hidden motives', 'secret agendas', 'shifting loyalties', 'conflicted cast', 'ensemble dynamics', 'character-driven'],
  ['clever mystery', 'clever writing', 'cleverly constructed', 'cleverly plotted', 'intricate plotting', 'intricate plot', 'intricately plotted', 'puzzle box', 'puzzle-box', 'labyrinthine', 'ingenious', 'smartly written', 'smart mystery', 'interlocking clues', 'interconnected threads', 'layered mystery', 'twisty', 'cerebral', 'deductive'],
  ['unconventional structure', 'unconventional narrative', 'unusual structure', 'nonlinear narrative', 'nonlinear timeline', 'fragmented timeline', 'reverse chronology', 'anthology', 'anthological', 'experimental structure', 'framing device'],
  ['slow burn paranoia', 'slow-burn paranoia', 'surveillance dread', 'creeping paranoia', 'conspiracy thriller', 'psychological dread'],
  ['found family', 'ragtag crew', 'misfit crew', 'unlikely allies', 'makeshift family', 'band of misfits'],
  ['reluctant partners', 'odd couple', 'buddy cops', 'mismatched detectives', 'bickering partners'],
  ['whodunit', 'murder mystery', 'closed circle mystery', 'locked room', 'sleuth', 'amateur detective', 'forensic investigation'],
  ['heist', 'caper', 'elaborate robbery', 'con artist', 'confidence game', 'high stakes theft'],
  ['coming of age', 'coming-of-age', 'adolescent awakening', 'growing up', 'teenage transition', 'rite of passage'],
  ['first contact', 'alien arrival', 'extraterrestrial encounter', 'deciphering alien', 'unknown signal'],
  ['cat and mouse', 'cat-and-mouse', 'obsessive pursuit', 'hunting a killer', 'dueling intellects', 'mutual obsession'],
  ['revenge', 'vengeance', 'avenging', 'blood feud', 'retribution', 'settle a score'],
  ['ethical dilemma', 'moral ambiguity', 'morally grey', 'corrupting power', 'descent into criminality'],
  ['satire', 'satirical', 'biting satire', 'deadpan comedy', 'dark humor', 'black comedy', 'absurdist humor'],
  ['melancholic', 'wistful', 'bittersweet', 'poignant', 'bleak', 'somber', 'elegiac'],
  ['eerie', 'unsettling', 'uncanny', 'claustrophobic', 'foreboding', 'ominous', 'atmospheric dread', 'creepy', 'sinister', 'haunting', 'spooky', 'spectral', 'otherworldly', 'disorienting'],
  ['warm', 'heartwarming', 'gentle', 'comforting', 'cozy', 'tender', 'sincere'],
  ['strong female character', 'capable female character', 'female protagonist', 'female hero', 'capable women', 'resourceful woman', 'formidable heroine'],
  ['serialized overarching plot', 'serialized arc', 'overarching mystery', 'multi-season arc', 'long-form serialization'],
];

const GENRE_SYNONYM_GROUPS: Array<{genre: string; synonyms: string[]}> = [
  {genre: 'sci-fi', synonyms: ['sci-fi', 'science fiction', 'cyberpunk', 'space opera']},
  {genre: 'comedy', synonyms: ['comedy', 'comedic', 'sitcom', 'mockumentary', 'satirical', 'satire', 'humorous']},
  {genre: 'thriller', synonyms: ['thriller', 'suspense', 'espionage', 'spy']},
  {genre: 'documentary', synonyms: ['documentary', 'docuseries', 'non-fiction film']},
  {genre: 'romance', synonyms: ['romance', 'romantic']},
  {genre: 'animation', synonyms: ['animation', 'animated', 'stop-motion', 'cartoon', 'anime']},
  {genre: 'horror', synonyms: ['horror', 'scary', 'gothic', 'haunted', 'slasher', 'folk horror']},
  {genre: 'mystery', synonyms: ['mystery', 'whodunit', 'detective', 'sleuth']},
];

function findConceptSynonyms(cleanPhrase: string): string[] {
  const synonyms = new Set<string>();
  for (const group of CONCEPT_SYNONYM_GROUPS) {
    const matchesGroup = group.some((entry) => {
      if (entry === cleanPhrase) return true;
      if (cleanPhrase.includes(' ') && (entry.includes(cleanPhrase) || cleanPhrase.includes(entry))) {
        return true;
      }
      return false;
    });
    if (matchesGroup) {
      for (const entry of group) {
        if (entry !== cleanPhrase) {
          synonyms.add(entry);
        }
      }
    }
  }
  return Array.from(synonyms);
}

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

function directPhraseMatch(clean: string, textBlob: string, anchorTokens: Set<string>): 'exact' | 'concept' | 'none' {
  const boundaryRe = new RegExp(`\\b${escapeRegExp(clean).replace(/\s+/g, '[\\s-]+')}\\b`, 'i');
  if (boundaryRe.test(textBlob)) {
    if (!clean.includes(' ') && !clean.includes('-')) {
      if (anchorTokens.has(clean) || GENERIC_WEAK_TOKENS.has(clean)) {
        return 'none';
      }
    }
    return 'exact';
  }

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

function phraseMatchesText(phrase: string, textBlob: string, anchorTokens: Set<string>): 'exact' | 'concept' | 'none' {
  const clean = phrase.trim().toLowerCase();
  if (clean.length < 3) return 'none';

  const direct = directPhraseMatch(clean, textBlob, anchorTokens);
  if (direct !== 'none') {
    return direct;
  }

  // Conceptual paraphrase matching: recognize genuine domain synonyms in retrieved text
  // without broadening weak single generic words or anchor-title words.
  if (!anchorTokens.has(clean) && !GENERIC_WEAK_TOKENS.has(clean)) {
    const synonyms = findConceptSynonyms(clean);
    for (const syn of synonyms) {
      if (directPhraseMatch(syn, textBlob, anchorTokens) !== 'none') {
        return 'concept';
      }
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

function sentenceMatchesTerm(sentenceLower: string, termLower: string): boolean {
  const boundaryRe = new RegExp(`\\b${escapeRegExp(termLower).replace(/\s+/g, '[\\s-]+')}\\b`, 'i');
  if (boundaryRe.test(sentenceLower)) {
    return true;
  }
  const words = termLower.split(/[^a-z0-9]+/).filter((word) => word.length >= 4 && !GENERIC_WEAK_TOKENS.has(word));
  return words.length >= 2 && words.filter((word) => sentenceLower.includes(word)).length >= 2;
}

function extractEvidenceExcerpt(text: string, term: string): string | null {
  const clean = term.trim();
  if (!clean) return null;
  const normalized = clean.toLowerCase();
  const sentences = text.split(/(?<=[.!?])\s+/);

  const directSentence = sentences.find((part) => sentenceMatchesTerm(part.toLowerCase(), normalized));
  if (directSentence) return directSentence.trim().slice(0, 180);

  const synonyms = findConceptSynonyms(normalized);
  for (const syn of synonyms) {
    const synSentence = sentences.find((part) => sentenceMatchesTerm(part.toLowerCase(), syn));
    if (synSentence) return synSentence.trim().slice(0, 180);
  }

  if (text.toLowerCase().includes(normalized)) {
    return text.trim().slice(0, 180);
  }
  for (const syn of synonyms) {
    if (new RegExp(`\\b${escapeRegExp(syn).replace(/\s+/g, '[\\s-]+')}\\b`, 'i').test(text)) {
      return text.trim().slice(0, 180);
    }
  }
  return null;
}

function genreMatchesText(genre: string, textBlob: string): boolean {
  const clean = genre.trim().toLowerCase();
  if (clean.length < 3) return false;
  if (clean === 'sci-fi' || clean === 'science fiction') {
    return /\b(?:sci[-\s]?fi|science[\s-]+fiction)\b/i.test(textBlob);
  }
  if (clean === 'comedy') {
    return /\b(?:comedy|comedic|sitcom|mockumentary|satiric(?:al)?|satire|humorous)\b/i.test(textBlob);
  }
  if (clean === 'thriller') {
    return /\b(?:thriller|suspense|espionage|spy)\b/i.test(textBlob);
  }
  if (clean === 'documentary') {
    return /\b(?:documentary|docuseries|non-fiction film)\b/i.test(textBlob);
  }
  if (clean === 'romance') {
    return /\b(?:romance|romantic)\b/i.test(textBlob);
  }
  if (clean === 'animation') {
    return /\b(?:animation|animated|stop-motion|cartoon|anime)\b/i.test(textBlob);
  }
  return new RegExp(`\\b${escapeRegExp(clean)}\\b`, 'i').test(textBlob);
}

function candidateMatchesTasteSignal(
  sig: {dimension: string; value: string; weight: number},
  candidate: RawCandidate,
  descLower: string,
  themeBlob: string,
  moodBlob: string,
  creatorLower: string,
  fullBlob: string,
): boolean {
  const dim = sig.dimension.toLowerCase();
  const val = sig.value.trim().toLowerCase();
  if (!val) return false;
  const wordRe = new RegExp(`\\b${escapeRegExp(val).replace(/\s+/g, '[\\s-]+')}\\b`, 'i');

  switch (dim) {
    case 'genre':
      return (
        candidate.genres.some((g) => g.toLowerCase() === val || wordRe.test(g.toLowerCase())) ||
        genreMatchesText(val, descLower)
      );
    case 'mood':
      return (
        candidate.moods.some((m) => m.toLowerCase() === val || wordRe.test(m.toLowerCase())) ||
        wordRe.test(moodBlob) ||
        wordRe.test(descLower) ||
        phraseMatchesText(val, descLower, new Set()) !== 'none'
      );
    case 'theme':
      return (
        candidate.themes.some((t) => t.toLowerCase() === val || wordRe.test(t.toLowerCase())) ||
        wordRe.test(themeBlob) ||
        phraseMatchesText(val, descLower, new Set()) !== 'none'
      );
    case 'creator':
      return Boolean(creatorLower && (creatorLower === val || wordRe.test(creatorLower)));
    case 'language':
      return Boolean(
        candidate.language &&
          (fieldContainsLanguage(candidate, val) || wordRe.test(candidate.language.toLowerCase())),
      );
    case 'era': {
      if (candidate.year == null) return false;
      const decadeMatch = val.match(/^(\d{4})s$/);
      if (decadeMatch) {
        const start = Number(decadeMatch[1]);
        return candidate.year >= start && candidate.year <= start + 9;
      }
      const exactYear = Number(val);
      if (Number.isInteger(exactYear) && exactYear >= 1880 && exactYear <= 2040) {
        return candidate.year === exactYear;
      }
      return false;
    }
    case 'style': {
      const catText = candidate.categoryHint.replace(/_/g, ' ').toLowerCase();
      return (
        catText === val ||
        wordRe.test(catText) ||
        (candidate.format ? wordRe.test(candidate.format.replace(/_/g, ' ')) : false) ||
        candidate.genres.some((g) => wordRe.test(g.toLowerCase())) ||
        candidate.themes.some((t) => wordRe.test(t.toLowerCase()))
      );
    }
    case 'runtime': {
      if (candidate.runtimeMinutes == null) return false;
      if (/\b(?:short|under\s*30)\b/.test(val)) return candidate.runtimeMinutes < 30;
      if (/\bunder\s*90\b/.test(val)) return candidate.runtimeMinutes < 90;
      if (/\bunder\s*120\b/.test(val)) return candidate.runtimeMinutes < 120;
      if (/\b(?:feature|long|120)\b/.test(val)) return candidate.runtimeMinutes >= 120;
      return false;
    }
    case 'obscurity': {
      if (!candidate.popularityHint || candidate.popularityHint === 'unknown') return false;
      if (val.includes('obscure') || val.includes('deep')) return candidate.popularityHint === 'obscure_deep_cut';
      if (val.includes('cult') || val.includes('indie')) return candidate.popularityHint === 'cult_indie';
      if (val.includes('mainstream')) return candidate.popularityHint === 'mainstream';
      return false;
    }
    default:
      return wordRe.test(fullBlob);
  }
}

function evidenceDetail(
  dimension: MatchEvidenceDetail['dimension'],
  terms: string[],
  fields: Array<{source: MatchEvidenceDetail['source']; field: string; text: string}>,
  candidate: RawCandidate,
): MatchEvidenceDetail | null {
  const provenance =
    candidate.sources.find((source) => source.verified && source.url) ||
    candidate.sources.find((source) => source.url) ||
    candidate.sources[0];
  for (const term of terms) {
    const clean = term.trim().toLowerCase();
    for (const field of fields) {
      if (dimension === 'genre') {
        const group = GENRE_SYNONYM_GROUPS.find((entry) => entry.genre === clean || entry.synonyms.includes(clean));
        if (group) {
          const matchedSyn = group.synonyms.find((syn) =>
            new RegExp(`\\b${escapeRegExp(syn).replace(/\s+/g, '[\\s-]+')}\\b`, 'i').test(field.text),
          );
          if (matchedSyn) {
            const excerpt = extractEvidenceExcerpt(field.text, matchedSyn);
            if (excerpt) {
              return {
                dimension,
                source: field.source,
                field: field.field,
                excerpt,
                provider: provenance?.source || 'Retrieved catalog metadata',
                sourceUrl: provenance?.url || '',
              };
            }
          }
        }
      }
      if (phraseMatchesText(term, field.text, new Set()) === 'none') continue;
      const excerpt = extractEvidenceExcerpt(field.text, term);
      if (excerpt) {
        return {
          dimension,
          source: field.source,
          field: field.field,
          excerpt,
          provider: provenance?.source || 'Retrieved catalog metadata',
          sourceUrl: provenance?.url || '',
        };
      }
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
    'anything', 'find', 'want', 'more', 'mature', 'less', 'about', 'from', 'that', 'this',
    'film', 'films', 'watch', 'watching', 'tonight', 'today', 'boring', 'good', 'great', 'best',
    'overlooked', 'hidden', 'gems', 'weird', 'artsy', 'intimate', 'please', 'need',
  ]);
  // Prevent cross-dimension modifier adjectives from polluting standalone premise keywords
  const nonPremiseQueryTokens = new Set([
    'unusual', 'layered', 'clever', 'slightly', 'avoid', 'obvious', 'mainstream', 'picks', 'pick',
    'characters', 'character',
  ]);
  const nonAnchorQueryTerms = hasExplicitSimilarityCues
    ? []
    : query
        .toLowerCase()
        .replace(AVOID_MAINSTREAM_CLAUSE_RE, ' ')
        .replace(/(?:without|no|avoid|except|not)\s+[a-z0-9\s-]{3,28}/gi, ' ')
        .split(/[^a-z0-9]+/)
        .filter(
          (t) =>
            t.length >= 4 &&
            !stopWords.has(t) &&
            !anchorTokens.has(t) &&
            !GENERIC_WEAK_TOKENS.has(t) &&
            !nonPremiseQueryTokens.has(t),
        );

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
    if (genreMatchesText(g, `${genreBlob} ${descLower}`)) {
      genreScore += 7;
    }
  }
  for (const g of partialGenres) {
    if (genreMatchesText(g, `${genreBlob} ${descLower}`)) {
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
  // Zero-weight signals contribute nothing; dimension-aware matching prevents creator/era/language false hits.
  let userPreferences = 0;
  for (const sig of ctx.positiveSignals) {
    if (sig.weight <= 0) continue;
    if (candidateMatchesTasteSignal(sig, c, descLower, themeBlob, moodBlob, creatorLower, fullBlob)) {
      userPreferences += Math.min(4.5, sig.weight * 0.9);
    }
  }
  for (const sig of ctx.negativeSignals) {
    if (sig.weight >= 0) continue;
    if (candidateMatchesTasteSignal(sig, c, descLower, themeBlob, moodBlob, creatorLower, fullBlob)) {
      userPreferences += Math.max(-7.5, sig.weight * 1.5);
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

  const evidenceDetails: MatchEvidenceDetail[] = [];
  const detailSpecs: Array<{
    dimension: MatchEvidenceDetail['dimension'];
    score: number;
    terms: string[];
    fields: Array<{source: MatchEvidenceDetail['source']; field: string; text: string}>;
  }> = [
    {dimension: 'premise', score: cappedPremise, terms: premiseEval.matchedTerms, fields: [
      {source: 'synopsis', field: 'description', text: c.description},
      {source: 'themes', field: 'themes', text: c.themes.join('. ')},
    ]},
    {dimension: 'genre', score: cappedGenre, terms: [...coreGenres, ...partialGenres], fields: [
      {source: 'genres', field: 'genres', text: c.genres.join('. ')},
      {source: 'synopsis', field: 'description', text: c.description},
    ]},
    {dimension: 'narrative', score: cappedNarrative, terms: narrativeEval.matchedTerms, fields: [
      {source: 'synopsis', field: 'description', text: c.description},
      {source: 'themes', field: 'themes', text: c.themes.join('. ')},
    ]},
    {dimension: 'character', score: cappedChar, terms: charEval.matchedTerms, fields: [
      {source: 'synopsis', field: 'description', text: c.description},
      {source: 'themes', field: 'themes', text: c.themes.join('. ')},
    ]},
    {dimension: 'mood', score: cappedMood, terms: moodEval.matchedTerms, fields: [
      {source: 'synopsis', field: 'description', text: c.description},
      {source: 'moods', field: 'moods', text: c.moods.join('. ')},
      {source: 'themes', field: 'themes', text: c.themes.join('. ')},
    ]},
  ];
  const evidencedDimensions = new Set<MatchEvidenceDetail['dimension']>();
  for (const spec of detailSpecs) {
    if (spec.score <= 0) continue;
    const detail = evidenceDetail(spec.dimension, spec.terms, spec.fields, c);
    if (detail) {
      evidenceDetails.push(detail);
      evidencedDimensions.add(spec.dimension);
    }
  }

  // A positive dimension without an exact excerpt cannot be counted as evidence.
  if (cappedPremise > 0 && !evidencedDimensions.has('premise')) cappedPremise = 0;
  if (cappedGenre > 0 && !evidencedDimensions.has('genre')) cappedGenre = 0;
  if (cappedNarrative > 0 && !evidencedDimensions.has('narrative')) cappedNarrative = 0;
  if (cappedChar > 0 && !evidencedDimensions.has('character')) cappedChar = 0;
  if (cappedMood > 0 && !evidencedDimensions.has('mood')) cappedMood = 0;
  let evidencedDimensionCount = [
    cappedPremise > 0,
    cappedGenre > 0,
    cappedNarrative > 0,
    cappedChar > 0,
    cappedMood > 0,
  ].filter(Boolean).length;
  let finalEvidenceTotal = cappedPremise + cappedGenre + cappedNarrative + cappedChar + cappedMood;

  // Under-specified, pure-constraint, or casual/vague prompts ("good movie", "something fun",
  // "watch tonight not boring", "something weird and artsy") carry weak or generic inferred labels;
  // assign bounded synopsis-backed premise baseline to curated results when no exact pool phrase matched.
  const isUnderSpecifiedQuery =
    premisePool.length === 0 &&
    coreGenres.length === 0 &&
    partialGenres.length === 0 &&
    narrativePool.length === 0 &&
    charPool.length === 0 &&
    moodPool.length === 0;
  const isCasualVagueQuery =
    !hasExplicitSimilarityCues &&
    /\b(?:something|anything|watch\s+tonight|not\s+boring|surprise|good\s+(?:movie|show|film)|weird\s+and\s+artsy|something\s+fun)\b/i.test(
      query,
    );
  if ((isUnderSpecifiedQuery || isCasualVagueQuery) && evidenceDetails.length === 0 && c.description.trim().length >= 40) {
    const provenance =
      c.sources.find((source) => source.verified && source.url) ||
      c.sources.find((source) => source.url) ||
      c.sources[0];
    const firstSentence = c.description.split(/(?<=[.!?])\s+/)[0]?.trim() || c.description.trim();
    evidenceDetails.push({
      dimension: 'premise',
      source: 'synopsis',
      field: 'description',
      excerpt: firstSentence.slice(0, 180),
      provider: provenance?.source || 'Retrieved catalog metadata',
      sourceUrl: provenance?.url || '',
    });
    cappedPremise = 10;
    evidencedDimensionCount = 1;
    finalEvidenceTotal = 10;
  }

  // Taste preferences can adjust ranking, but cannot increase semantic confidence.
  let confidence: MatchScoreBreakdown['confidence'] = 'insufficient';
  if (finalEvidenceTotal >= 62 && evidencedDimensionCount >= 3) {
    confidence = 'high';
  } else if (finalEvidenceTotal >= 36 && evidencedDimensionCount >= 2) {
    confidence = 'medium';
  } else if (finalEvidenceTotal >= 7 && evidencedDimensionCount >= 1) {
    confidence = 'low';
  }

  return enforceSuperficialScoreCeiling({
    premiseSimilarity: cappedPremise,
    genreAlignment: cappedGenre,
    narrativeSimilarity: cappedNarrative,
    characterSimilarity: cappedChar,
    moodAtmosphere: cappedMood,
    userPreferences: cappedUserPref,
    confidence,
    evidenceCount: evidencedDimensionCount,
    evidenceDetails,
  });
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
    `${EVIDENCE_LABELS[detail.dimension]} (+${evidenceScoreForDimension(breakdown, detail.dimension)}): ${EVIDENCE_SOURCE_LABELS[detail.source]} from ${detail.provider} (${detail.field}) — “${detail.excerpt}”`,
  );
}

export function evidenceRationale(breakdown: MatchScoreBreakdown): string {
  const details = breakdown.evidenceDetails || [];
  if (details.length === 0) return 'Retrieved records do not contain enough specific evidence to explain a fit.';
  const reasons = details.map((detail) =>
    `${EVIDENCE_SOURCE_LABELS[detail.source]} evidence supports ${EVIDENCE_LABELS[detail.dimension].toLowerCase()}: “${detail.excerpt.replace(/[.!?]+$/, '')}” (from ${detail.provider}, field: ${detail.field})`,
  );
  return `Retrieved evidence: ${reasons.join('; ')}.`;
}
 
export type ModelEvidenceScores = Partial<
  Pick<
    MatchScoreBreakdown,
    'premiseSimilarity' | 'genreAlignment' | 'narrativeSimilarity' | 'characterSimilarity' | 'moodAtmosphere'
  >
>;

const MODEL_SCORE_MAXIMUMS: Record<keyof ModelEvidenceScores, number> = {
  premiseSimilarity: 25,
  genreAlignment: 20,
  narrativeSimilarity: 20,
  characterSimilarity: 15,
  moodAtmosphere: 15,
};

/**
 * Rejects malformed model scores instead of silently clamping them.
 * A pick with any supplied score outside its dimension range is not trusted.
 */
export function validateModelEvidenceScores(model: ModelEvidenceScores): ModelEvidenceScores | null {
  const out: ModelEvidenceScores = {};
  for (const key of Object.keys(MODEL_SCORE_MAXIMUMS) as Array<keyof ModelEvidenceScores>) {
    const value = model[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MODEL_SCORE_MAXIMUMS[key]) {
      return null;
    }
    out[key] = value;
  }
  if (Object.keys(out).length === 0) return null;
  return out;
}

export interface SuperficialCapOptions {
  superficialOnly?: boolean;
  weakIncidentalOnly?: boolean;
}

export function enforceSuperficialScoreCeiling(
  breakdown: MatchScoreBreakdown,
  options: SuperficialCapOptions = {},
): MatchScoreBreakdown {
  const hasNoCoreCorroboration =
    breakdown.narrativeSimilarity === 0 && breakdown.characterSimilarity === 0;
  const isShallowIncidentalOrGenreOnly =
    hasNoCoreCorroboration &&
    breakdown.premiseSimilarity < 12 &&
    (breakdown.premiseSimilarity > 0 ||
      breakdown.genreAlignment > 0 ||
      breakdown.moodAtmosphere > 0 ||
      breakdown.userPreferences > 0);
  const hasGenuinePremise =
    breakdown.premiseSimilarity >= 12 &&
    !options.superficialOnly &&
    !options.weakIncidentalOnly;
  const isSuperficial =
    !hasGenuinePremise &&
    (Boolean(options.superficialOnly) ||
      Boolean(options.weakIncidentalOnly) ||
      isShallowIncidentalOrGenreOnly);

  if (!isSuperficial) {
    return breakdown;
  }

  const cap = REELMARK_SCORE_CEILINGS.superficialGenreOnlyCap;
  let premiseSimilarity = Math.max(0, Math.round(breakdown.premiseSimilarity));
  let genreAlignment = Math.max(0, Math.round(breakdown.genreAlignment));
  let narrativeSimilarity = Math.max(0, Math.round(breakdown.narrativeSimilarity));
  let characterSimilarity = Math.max(0, Math.round(breakdown.characterSimilarity));
  let moodAtmosphere = Math.max(0, Math.round(breakdown.moodAtmosphere));
  let userPreferences = Math.round(breakdown.userPreferences);

  let positiveTotal =
    premiseSimilarity +
    genreAlignment +
    narrativeSimilarity +
    characterSimilarity +
    moodAtmosphere +
    Math.max(0, userPreferences);

  if (positiveTotal > cap) {
    let excess = positiveTotal - cap;
    if (userPreferences > 0 && excess > 0) {
      const cut = Math.min(userPreferences, excess);
      userPreferences -= cut;
      excess -= cut;
    }
    if (moodAtmosphere > 0 && excess > 0) {
      const cut = Math.min(moodAtmosphere, excess);
      moodAtmosphere -= cut;
      excess -= cut;
    }
    if (genreAlignment > 0 && excess > 0) {
      const cut = Math.min(genreAlignment, excess);
      genreAlignment -= cut;
      excess -= cut;
    }
    if (characterSimilarity > 0 && excess > 0) {
      const cut = Math.min(characterSimilarity, excess);
      characterSimilarity -= cut;
      excess -= cut;
    }
    if (narrativeSimilarity > 0 && excess > 0) {
      const cut = Math.min(narrativeSimilarity, excess);
      narrativeSimilarity -= cut;
      excess -= cut;
    }
    if (premiseSimilarity > 0 && excess > 0) {
      const cut = Math.min(premiseSimilarity, excess);
      premiseSimilarity -= cut;
    }
  }

  const adjustedScores: Record<MatchEvidenceDetail['dimension'], number> = {
    premise: premiseSimilarity,
    genre: genreAlignment,
    narrative: narrativeSimilarity,
    character: characterSimilarity,
    mood: moodAtmosphere,
  };
  const evidenceDetails = (breakdown.evidenceDetails || []).filter(
    (detail) => adjustedScores[detail.dimension] > 0,
  );
  const evidenceCount = [
    premiseSimilarity > 0,
    genreAlignment > 0,
    narrativeSimilarity > 0,
    characterSimilarity > 0,
    moodAtmosphere > 0,
  ].filter(Boolean).length;
  const semanticTotal =
    premiseSimilarity + genreAlignment + narrativeSimilarity + characterSimilarity + moodAtmosphere;
  const confidence: MatchScoreBreakdown['confidence'] =
    semanticTotal >= 7 && evidenceCount >= 1 ? 'low' : 'insufficient';

  return {
    premiseSimilarity,
    genreAlignment,
    narrativeSimilarity,
    characterSimilarity,
    moodAtmosphere,
    userPreferences,
    confidence,
    evidenceCount,
    evidenceDetails,
  };
}

export function constrainModelScoresToEvidence(
  model: ModelEvidenceScores,
  evidence: MatchScoreBreakdown,
  options: SuperficialCapOptions = {},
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
        : semanticEvidenceTotal >= 7 && breakdown.evidenceCount >= 1
          ? 'low'
          : 'insufficient';

  return enforceSuperficialScoreCeiling(breakdown, options);
}

export function recheckDiscoveredTitles(
  results: DiscoveredTitle[],
  constraints: HardConstraintSet | undefined,
): DiscoveredTitle[] {
  if (!constraints) return results;
  return results.filter((result) => {
    const candidate: RawCandidate = {
      normalizedKey: result.itemKey,
      title: result.title,
      categoryHint: result.category,
      year: result.year,
      runtimeMinutes: result.runtimeMinutes,
      country: result.country,
      language: result.language,
      creators: result.creators,
      format: result.format,
      genres: result.genres,
      moods: result.moods,
      themes: result.themes,
      description: result.summary,
      popularityHint: 'unknown',
      sources: result.sources,
    };
    return !assessHardConstraints(candidate, constraints).violation;
  });
}

export function buildGroundedSummary(
  candidate: RawCandidate,
  classifiedCategory: string,
): string {
  const description = (candidate.description || '').trim();
  const categoryLabel = classifiedCategory.replace(/_/g, ' ');
  const metadata = [
    candidate.year ? `released ${candidate.year}` : null,
    candidate.genres.length ? `genres: ${candidate.genres.slice(0, 4).join(', ')}` : null,
    candidate.country ? `country: ${candidate.country}` : null,
    candidate.language ? `language: ${candidate.language}` : null,
  ].filter(Boolean).join('; ');
  const sourceNames = [...new Set(candidate.sources.map((source) => source.source))].slice(0, 3).join(', ');

  if (description.length >= 80) {
    return description;
  }
  const lead = `${candidate.title} is catalogued as a ${categoryLabel}${metadata ? ` (${metadata})` : ''}.`;
  const evidence = description
    ? `Retrieved source synopsis: ${description}`
    : `Retrieved source records describe it without a full synopsis${sourceNames ? ` (${sourceNames})` : ''}.`;
  return `${lead} ${evidence}`.trim();
}

export function deduplicateDiscoveredTitles(results: DiscoveredTitle[]): DiscoveredTitle[] {
  const seen = new Set<string>();
  const out: DiscoveredTitle[] = [];
  for (const item of results) {
    const normalized = normalizeTitleForMatch(item.title);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(item);
  }
  return out;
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
  constraints?: HardConstraintSet,
): DiscoveredTitle[] {
  const allowFranchises = /\b(franchise|cinematic universe|series of films)\b/i.test(query);
  const queryTerms = [
    ...query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3),
    ...(similarityCues.premiseTerms || []),
    ...(similarityCues.genres || []),
  ];

  const scoredWithConstraintStatus: Array<{item: DiscoveredTitle; unverifiedCount: number}> = [];
  for (const c of candidates) {
    if (checkCandidateExcluded(c, ctx, filters, intent.avoid, [], constraints) !== null) {
      continue;
    }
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

    // Evidence-backed low-confidence matches are still useful results; only
    // candidates with no verifiable evidence at all are dropped.
    if (total < 7 || (breakdown.evidenceDetails || []).length === 0) {
      continue;
    }

    const constraintAssessment = assessHardConstraints(normalizedCandidate, constraints);
    if (constraintAssessment.violation) continue;

    const fitFactors = evidenceFitFactors(breakdown);
    const unverified = constraintAssessment.unverified;
    const caveats = unverified.map((item) => `${item} not confirmed in retrieved metadata; hard constraint remains unverified.`);
    const rationale = [evidenceRationale(breakdown), ...caveats].join(' ');
    const verification = computeVerificationFields(
      isCrediblyVerifiedBySources(
        normalizedCandidate.title,
        normalizedCandidate.categoryHint,
        normalizedCandidate.sources,
      ),
      unverified,
    );

    const obscurityLabel: DiscoveredTitle['obscurityLabel'] =
      normalizedCandidate.popularityHint === 'mainstream'
        ? 'Mainstream'
        : normalizedCandidate.popularityHint === 'cult_indie'
          ? 'Cult / Indie'
          : normalizedCandidate.sources.some((s) => s.source === 'Internet Archive')
            ? 'Archival / Niche'
            : 'Deep Cut';

    scoredWithConstraintStatus.push({
      unverifiedCount: unverified.length,
      item: {
        itemKey: normalizedCandidate.normalizedKey,
        title: normalizedCandidate.title,
        category: normalizedCandidate.categoryHint,
        candidateKind: classifyCandidateKind(normalizedCandidate),
        year: normalizedCandidate.year ?? null,
        runtimeMinutes: normalizedCandidate.runtimeMinutes ?? null,
        country: normalizedCandidate.country ?? null,
        language: normalizedCandidate.language ?? null,
        creators: normalizedCandidate.creators ?? null,
        format: normalizedCandidate.format || 'unknown',
        genres: normalizedCandidate.genres,
        moods: normalizedCandidate.moods.length ? normalizedCandidate.moods : intent.moods.slice(0, 6),
        themes: normalizedCandidate.themes,
        summary: buildGroundedSummary(normalizedCandidate, normalizedCandidate.categoryHint),
        rationale,
        fitFactors: [...fitFactors, ...caveats],
        obscurityLabel,
        availabilityHint: null,
        posterUrl: normalizedCandidate.posterUrl ?? null,
        sources: normalizedCandidate.sources,
        matchScore: total,
        confidence: breakdown.confidence,
        scoreBreakdown: breakdown,
        ...verification,
      },
    });
  }

  scoredWithConstraintStatus.sort((a, b) => {
    const aHasUnverified = a.unverifiedCount > 0 ? 1 : 0;
    const bHasUnverified = b.unverifiedCount > 0 ? 1 : 0;
    if (aHasUnverified !== bHasUnverified) return aHasUnverified - bHasUnverified;
    return b.item.matchScore - a.item.matchScore;
  });
  return deduplicateDiscoveredTitles(scoredWithConstraintStatus.map((entry) => entry.item)).slice(0, limit);
}
