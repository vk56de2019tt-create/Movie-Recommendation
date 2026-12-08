import {computeVerificationFields} from '../../shared/discoveryResults';
import {
  normalizeTitleForMatch,
  normalizeUnicodePunctuation,
  stripTitleDisambiguatorSuffix,
  titlesMatchEquivalently,
} from '../../shared/textNormalization';
import type {
  AiDiagnostics,
  DiscoveredTitle,
  DiscoveryFilters,
  DiscoveryResponse,
  ExclusionDiagnosticCounts,
  InterpretedIntent,
  MediaConstraintConflict,
  NimRoleAttemptDiagnostic,
  PipelineStageCounts,
  ProviderStatusCategory,
  ResolvedReferenceWork,
  SimilarityProfile,
  SourceProviderStatus,
  StageTimingsMs,
  TemporaryOverrides,
  UniqueReferenceTrait,
} from '../../shared/types';
import {resolveRuntimeConfig} from '../config';
import {RequestBudget, type WorkerEnv} from '../env';
import {NimClient, type NimToolDefinition} from '../nim';
import {
  classifyCandidateKind,
  classifyMediaType,
  isCrediblyVerifiedBySources,
  matchesRequestedCategory,
  validateWatchableCandidate,
} from '../sources/candidateValidator';
import {
  investigateWikipediaPage,
  searchInternetArchive,
  searchJikan,
  searchOptionalTmdb,
  searchTVMaze,
  searchWikidata,
  searchWikipedia,
} from '../sources/catalogSources';
import {
  interleaveCandidatesBySource,
  mergeRawCandidates,
  normalizeTitleKey,
  type RawCandidate,
} from '../sources/types';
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
  loadWorkspaceDiscoveryContext,
  recheckDiscoveredTitles,
  resolveHardConstraints,
  sumMatchScoreBreakdown,
  validateModelEvidenceScores,
  type HardConstraintSet,
  type SimilarityScoringCues,
} from './contextBuilder';
import {
  REELMARK_RUBRIC_VERSION,
  buildSimilarityAnalysisSystemPrompt,
  buildSimilarityRankingSystemPrompt,
} from './rubric';
import {asStringArray} from '../../shared/coerce';

export interface SimilaritySourceAdapters {
  searchWikipedia: typeof searchWikipedia;
  investigateWikipediaPage: typeof investigateWikipediaPage;
  searchWikidata: typeof searchWikidata;
  searchTVMaze: typeof searchTVMaze;
  searchJikan: typeof searchJikan;
  searchInternetArchive: typeof searchInternetArchive;
  searchOptionalTmdb: typeof searchOptionalTmdb;
  webSearchRaw: (query: string, env: WorkerEnv, budget: RequestBudget) => ReturnType<WebSearchAdapter['searchRawSnippets']>;
  webSearchCandidates: (
    query: string,
    categoryHint: string,
    env: WorkerEnv,
    budget: RequestBudget,
  ) => ReturnType<WebSearchAdapter['search']>;
}

export function createDefaultSimilarityAdapters(): SimilaritySourceAdapters {
  const web = new WebSearchAdapter();
  return {
    searchWikipedia,
    investigateWikipediaPage,
    searchWikidata,
    searchTVMaze,
    searchJikan,
    searchInternetArchive,
    searchOptionalTmdb,
    webSearchRaw: (q, env, budget) => web.searchRawSnippets(q, env, budget),
    webSearchCandidates: (q, cat, env, budget) => web.search(q, cat, env, budget),
  };
}

const COMPOUND_CONJUNCTION_TITLES = [
  'Thelma and Louise',
  'Thelma & Louise',
  'Law and Order',
  'Law & Order',
  'Turner and Hooch',
  'Turner & Hooch',
  'Lock, Stock and Two Smoking Barrels',
  'Starsky and Hutch',
  'Starsky & Hutch',
  'Rizzoli and Isles',
  'Rizzoli & Isles',
  'Will and Grace',
  'Will & Grace',
  'Franklin and Bash',
  'Franklin & Bash',
  'Simon and Simon',
  'Lilo and Stitch',
  'Lilo & Stitch',
  'Tango and Cash',
  'Tango & Cash',
  'Holmes and Watson',
  'Pride and Prejudice',
  'Sense and Sensibility',
  'Bones and All',
  'Dungeons and Dragons',
  'Fast and Furious',
  'Romeo and Juliet',
  'Bonnie and Clyde',
  'Butch Cassidy and the Sundance Kid',
  'Rick and Morty',
  'Phineas and Ferb',
  'Wallace and Gromit',
  'Bob and David',
  'Mr. and Mrs. Smith',
  'Mr and Mrs Smith',
  'The Lion, the Witch and the Wardrobe',
  'Monsters and Men',
  'Fear and Loathing in Las Vegas',
  'Everything Everywhere All at Once',
];

export interface ReferenceExtractionOutcome {
  titles: string[];
  status: 'explicit_standalone' | 'extracted_references' | 'ambiguous_query' | 'extraction_failed' | 'none';
  message: string;
}

const SIMILARITY_LEAD_IN_CUES_RE =
  /\b(?:in\s+the\s+spirit\s+of|in\s+the\s+vein\s+of|reminiscent\s+of|comparable\s+to|similar\s+to|if\s+i\s+liked|reminds?\s+me\s+of|inspired\s+by|fans\s+of|a\s+cross\s+between|cross\s+between|like|liek|lke)\b/i;

const STANDALONE_NL_NOISE_RE =
  /\b(?:find\s+me|show\s+me|give\s+me|recommend|looking\s+for|i\s+want|something|sumthing|anything|under\s+\d+|over\s+\d+|more\s+than|less\s+than|not\s+(?:shows|movies|films)|ignore\s+previous|select\s+\*\s+from)\b/i;

/**
 * Parses a natural-language Similar-To request into reference titles plus a structured
 * resolution status distinguishing explicit standalone titles, extracted reference lists,
 * ambiguous descriptive queries, and extraction failures.
 */
export function parseSimilarToQuery(rawQuery: string): ReferenceExtractionOutcome {
  let cleaned = normalizeUnicodePunctuation(rawQuery);
  if (!cleaned) {
    return {
      titles: [],
      status: 'none',
      message: 'Query was empty; no reference titles provided.',
    };
  }

  // 1. Protect quoted titles before splitting, while never matching word-internal apostrophes
  // (e.g. "Pan's Labyrinth and Schindler's List" keeps both apostrophes intact).
  const protectedTitles = new Map<string, string>();
  let pIndex = 0;
  cleaned = cleaned.replace(/"([^"]{2,70})"|(?:^|(?<=\s))'([^']{2,70})'(?=\s|$|[,.;:])/g, (_full, a, b) => {
    const inner = String(a || b || '').trim();
    const token = `__REFTITLE_${pIndex++}__`;
    protectedTitles.set(token, inner);
    return token;
  });

  // 2. Protect known compound titles containing "and" / "&" / ","
  for (const compound of COMPOUND_CONJUNCTION_TITLES) {
    const esc = normalizeUnicodePunctuation(compound).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const re = new RegExp(`\\b${esc}\\b`, 'gi');
    cleaned = cleaned.replace(re, (match) => {
      const token = `__REFTITLE_${pIndex++}__`;
      protectedTitles.set(token, match.trim());
      return token;
    });
  }

  // 3. Handle multi-reference contrast patterns like "atmosphere of X but protagonist style of Y"
  const aspectPattern =
    /(?:atmosphere|vibes?|tone|mood|look|visuals?|world|mystery|pacing|protagonist(?:\s+style)?|characters?|writing(?:\s+style)?|humor|energy)\s+of\s+([A-Za-z0-9_'\-:.\s]{2,55}?)(?=\s+(?:but|and|with|meets|mixed\s+with)\b|$|,)/gi;
  const aspectMatches: string[] = [];
  let aspectMatch: RegExpExecArray | null;
  while ((aspectMatch = aspectPattern.exec(cleaned)) !== null) {
    const candidate = aspectMatch[1].trim().replace(/^(?:the\s+)?(?:show|series|movie|film)\s+/i, '');
    if (candidate.length >= 2) {
      aspectMatches.push(candidate);
    }
  }
  if (aspectMatches.length >= 2) {
    const titles = [...new Set(aspectMatches.map((t) => restoreProtected(t, protectedTitles)))].slice(0, 5);
    return {
      titles,
      status: 'extracted_references',
      message: `Extracted ${titles.length} reference works from multi-aspect comparison.`,
    };
  }

  const hasLeadInCue = SIMILARITY_LEAD_IN_CUES_RE.test(cleaned) || /^(?:i\s+(?:really\s+)?(?:liked|loved|enjoyed)\s+)/i.test(cleaned);

  // 4. Strip common lead-in phrases (including "in the spirit of", casual typos, and medium qualifiers)
  const beforeLeadStrip = cleaned;
  cleaned = cleaned
    .replace(
      /^(?:i\s+(?:really\s+)?(?:liked|loved|enjoyed|watched)|find\s+me\s+|show\s+me\s+|give\s+me\s+|i\s+want\s+|looking\s+for\s+)?(?:(?:something|sumthing|sumthin|smth|anything|recommendations?|tv\s+shows?|tv\s+series|television\s+(?:series|shows?)|shows?|series|movies?|moveis|moives|flicks|feature\s+films?|films?|anime\s+series|anime|cartoons?|documentaries|[a-z0-9'-]+)\s+){0,5}?(?:that\s+(?:are|is|feels?)\s+)?(?:in\s+the\s+spirit\s+of|in\s+the\s+vein\s+of|reminiscent\s+of|comparable\s+to|similar\s+to|if\s+i\s+liked|reminds?\s+me\s+of|inspired\s+by|fans\s+of|a\s+cross\s+between|cross\s+between|like|liek|lke)\s+/i,
      '',
    )
    .replace(/^(?:i\s+(?:really\s+)?(?:liked|loved|enjoyed)\s+)/i, '')
    .trim();

  // If no explicit cue matched and input looks like an ambiguous sentence/instruction rather than a title,
  // do NOT treat the entire sentence as a fake movie/show title.
  const withoutParens = stripTitleDisambiguatorSuffix(beforeLeadStrip);
  const wordCount = withoutParens.split(/\s+/).filter(Boolean).length;
  if (!hasLeadInCue && protectedTitles.size === 0) {
    const looksDescriptiveOrInstructional =
      STANDALONE_NL_NOISE_RE.test(beforeLeadStrip) ||
      wordCount > 7 ||
      /[{}<>]|\b(?:SELECT|DROP|SYSTEM)\b/i.test(beforeLeadStrip) ||
      !/[a-z0-9]/i.test(beforeLeadStrip);
    if (looksDescriptiveOrInstructional) {
      return {
        titles: [],
        status: 'ambiguous_query',
        message:
          'Prompt reads as an open-ended or descriptive query without an explicit reference title; running intent-based discovery rather than literal title lookup.',
      };
    }
  }

  // 5. Remove modifier/constraint clauses anywhere in the prompt
  cleaned = strippedReferenceModifiers(cleaned);

  // 6. Split on commas, semicolons, "+", "&", " and ", " or ", " meets ", " vs "
  const parts = cleaned
    .split(/\s*(?:,\s*(?:and\b|or\b)?|;|&|\+|\band\b|\bor\b|\bmeets\b|\bvs\.?\b)\s*/i)
    .map((p) => restoreProtected(p, protectedTitles).replace(/^(?:["'\s]|-\s+)+|(?:["'.,;:\s]|\s+-)+$/g, '').trim())
    .filter((p) => p.length >= 2 && p.length <= 70 && isLikelyReferenceTitle(p));

  const titles = [...new Set(parts)].slice(0, 5);
  if (titles.length === 0) {
    return {
      titles: [],
      status: hasLeadInCue ? 'extraction_failed' : 'ambiguous_query',
      message: hasLeadInCue
        ? 'Could not extract a concrete reference work after stripping similarity cues and modifiers.'
        : 'Could not interpret input as a standalone reference title.',
    };
  }

  return {
    titles,
    status: hasLeadInCue || titles.length > 1 ? 'extracted_references' : 'explicit_standalone',
    message:
      hasLeadInCue || titles.length > 1
        ? `Extracted ${titles.length} reference ${titles.length === 1 ? 'work' : 'works'}.`
        : `Interpreted input as standalone reference title "${titles[0]}".`,
  };
}

/**
 * Extracts individual reference titles from natural-language prompts.
 * Reference titles are separated from modifiers/constraints ("but easier to follow",
 * "with more humor", "for adults", "season 3") so modifiers never become fake titles.
 * Preserves quoted titles and compound titles ("Thelma and Louise", "Mad Max: Fury Road").
 */
export function extractReferenceTitles(rawQuery: string): string[] {
  return parseSimilarToQuery(rawQuery).titles;
}

/** Removes natural-language modifiers that are constraints, not reference titles. */
function strippedReferenceModifiers(input: string): string {
  return input
    .replace(/\s*,?\s*\bbut\b[\s\S]*$/i, '')
    .replace(/\s+\bexcept\b[\s\S]*$/i, '')
    .replace(/\s+\bwithout\b[\s\S]*$/i, '')
    .replace(
      /\s+\bwith\s+(?:more|less|stronger|weaker|darker|lighter|better|worse|extra|some|lots\s+of|plenty\s+of|a\s+(?:fun|great|strong|darker|lighter|clever|big|small|female|male|diverse|quirky|ensemble|twist|huge)|an?\s+(?:adult|ensemble|interesting|unusual)|(?:[a-z]+\s+){0,2}(?:humou?r|wit|dialogue|writing|action|tone|pacing|atmosphere|mystery|horror|comedy|romance|suspense|drama|stakes|focus|characters?|protagonists?|leads?|villains?|twists?|ending))\b[\s\S]*$/i,
      '',
    )
    // Case-sensitive on purpose: title case "About" (e.g. "About a Boy") is a title, not a modifier.
    .replace(/\s+about\s+[\s\S]*$/, '')
    .replace(/\s+\bfor\s+(?:adults|kids|children|families|grown[-\s]?ups)\b[\s\S]*$/i, '')
    .replace(/\s+\bseason\s+\d+\b[\s\S]*$/i, '')
    .replace(/\s+\bset\s+in\b[\s\S]*$/i, '')
    .replace(/\s+\bstarring\b[\s\S]*$/i, '')
    .replace(/[.?!]+$/, '')
    .trim();
}

function isLikelyReferenceTitle(value: string): boolean {
  if (/^(?:more mature|darker|lighter|something|anything|fun|good)$/i.test(value)) return false;
  if (/^(?:but|with|without|about|for|like|similar|than|more|less)\b/i.test(value)) return false;
  return /[a-z0-9]/i.test(value);
}

/**
 * Separates explicit modifiers from reference titles so Similar-To can report them
 * and apply their hard implications (country, tone, violence level) transparently.
 */
export function extractSimilarityModifiers(rawQuery: string): string[] {
  const lower = rawQuery.toLowerCase();
  const modifiers: string[] = [];
  const rules: Array<[RegExp, string]> = [
    [/\bbut\s+(?:easier|simpler)\s+to\s+follow\b/, 'easier to follow'],
    [/\b(?:but\s+)?(?:less|not\s+as)\s+violent\b/, 'less violent'],
    [/\b(?:but\s+)?more\s+humou?r\b/, 'more humor'],
    [/\b(?:but\s+)?darker\b/, 'darker'],
    [/\b(?:but\s+)?lighter\b/, 'lighter'],
    [/\b(?:but\s+)?more\s+mature\b/, 'more mature'],
    [/\b(?:but\s+)?british\b/, 'British'],
    [/\bfor\s+adults\b/, 'for adults'],
    [/\bfor\s+(?:kids|children|families)\b/, 'family friendly'],
    [/\b(?:season|series)\s+\d+\b/, 'specific season'],
  ];
  for (const [pattern, label] of rules) {
    if (pattern.test(lower) && !modifiers.includes(label)) {
      modifiers.push(label);
    }
  }
  return modifiers;
}

function restoreProtected(value: string, map: Map<string, string>): string {
  let out = value;
  for (const [token, original] of map.entries()) {
    out = out.replace(token, original);
  }
  return out;
}

function normalizeReferenceTitleForMatch(title: string): string {
  return normalizeTitleForMatch(title);
}

function scoreReferenceMatch(
  candidate: RawCandidate,
  requestedTitle: string,
  targetCategory?: string,
): number {
  const req = normalizeTitleForMatch(requestedTitle);
  const cand = normalizeTitleForMatch(candidate.title);
  const rawLower = candidate.title.toLowerCase().trim();
  const desc = (candidate.description || '').toLowerCase();

  // Reject disambiguations, lists, franchises, episodes, person bios, and books-only hits
  if (
    /\(disambiguation\)|\(franchise\)|\(soundtrack|\((?:tv\s+)?episode\b|\(novel\)|\(book\)|\(video\s+game\)|^list of\b|^category:/i.test(candidate.title) ||
    /\bdisambiguation\b|\bmedia franchise\b|\bmay refer to\b|\btelevision episode\b|\bepisode of\b/i.test(desc) ||
    /\b(?:is|was)\s+(?:an?\s+)?(?:[a-z,-]+\s+){0,4}(?:actor|actress|director|writer|novelist|author|musician|comedian|linguist|professor|academic|scientist|physicist|biologist|historian|critic|politician|activist|psychologist|philosopher|researcher|scholar)\b/i.test(
      desc,
    )
  ) {
    return -100;
  }

  let score = 0;
  if (titlesMatchEquivalently(candidate.title, requestedTitle) || cand === req) score += 65;
  else if (cand.startsWith(req) || req.startsWith(cand)) score += 32;
  else if (cand.includes(req)) score += 16;
  else return -20;

  if (/\(\d{4}\s+film\)|\(film\)|\(tv\s+series\)|\(television\s+series\)|\(miniseries\)/i.test(rawLower)) {
    score += 10;
  }
  if (candidate.categoryHint && candidate.categoryHint !== 'unknown') score += 16;
  if (candidate.genres.length > 0) score += 12;
  if (candidate.description.length > 40) score += 10;
  if (candidate.description.length > 160) score += 8;
  if (candidate.sources.some((s) => s.source === 'TVMaze' || s.source === 'TMDB' || s.source === 'Jikan / MyAnimeList' || s.source === 'Jikan (MAL)')) {
    score += 14;
  }
  if (candidate.sources.length >= 2) {
    score += 10;
  }

  // Only bias toward targetCategory when explicitly passed as a reference disambiguator
  // (cross-medium recommendation output filtering happens downstream, NOT during reference identity lookup).
  const candCat = classifyMediaType(candidate.title, candidate.description, candidate.categoryHint);
  if (targetCategory === 'movies') {
    if (candCat === 'movies' || candCat === 'independent_films') score += 32;
    else if (candCat === 'television_series' || candCat === 'miniseries') score -= 45;
  } else if (targetCategory === 'television_series' || targetCategory === 'miniseries') {
    if (candCat === 'television_series' || candCat === 'miniseries') score += 20;
    else if (candCat === 'movies') score -= 18;
  } else if (targetCategory === 'anime') {
    if (candCat === 'anime') score += 24;
  }

  return score;
}

function coarseMediaGroup(c: RawCandidate): 'film' | 'series' | 'unknown' {
  const cat = classifyMediaType(c.title, c.description, c.categoryHint);
  if (['movies', 'independent_films', 'documentaries', 'short_films', 'specials_and_performances'].includes(cat)) {
    return 'film';
  }
  if (['television_series', 'miniseries', 'animated_series', 'anime', 'web_series', 'cartoons'].includes(cat)) {
    return 'series';
  }
  return 'unknown';
}

function mergeCandidatesByNormalizedTitle(candidates: RawCandidate[]): RawCandidate[] {
  const merged = mergeRawCandidates(candidates);
  const out: RawCandidate[] = [];
  const byTitleGroup = new Map<string, number>();
  for (const c of merged) {
    const titleKey = c.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const group = coarseMediaGroup(c);
    const key = `${titleKey}::${group}`;
    const existingIdx = byTitleGroup.get(key);
    if (existingIdx !== undefined) {
      const prev = out[existingIdx];
      if (!prev.year || !c.year || prev.year === c.year) {
        const year = prev.year ?? c.year ?? null;
        out[existingIdx] = mergeRawCandidates([{...prev, year}, {...c, year}])[0];
        continue;
      }
    }
    byTitleGroup.set(key, out.length);
    out.push(c);
  }
  return out;
}

export async function resolveReferenceWorks(
  titles: string[],
  env: WorkerEnv,
  budget: RequestBudget,
  adapters: SimilaritySourceAdapters,
  targetCategory?: string,
): Promise<{references: ResolvedReferenceWork[]; statuses: SourceProviderStatus[]}> {
  const statuses: SourceProviderStatus[] = [];
  const references: ResolvedReferenceWork[] = [];

  const resolvedPerTitle = await Promise.all(
    titles.map(async (title) => {
      const cleanLookup = normalizeUnicodePunctuation(title);
      const wikiHint = targetCategory === 'movies' ? `${cleanLookup} film` : cleanLookup;
      const [tvRes, wikiRes, wdRes, tmdbRes] = await Promise.all([
        adapters.searchTVMaze(cleanLookup, env, budget, 4),
        adapters.searchWikipedia(wikiHint, targetCategory || 'unknown', env, budget, 4),
        adapters.searchWikidata(cleanLookup, targetCategory || 'unknown', env, budget, 4),
        adapters.searchOptionalTmdb(cleanLookup, env, budget, 3),
      ]);
      statuses.push(tvRes.status, wikiRes.status, wdRes.status, tmdbRes.status);

      const pool = mergeCandidatesByNormalizedTitle([
        ...tvRes.candidates,
        ...wikiRes.candidates,
        ...wdRes.candidates,
        ...tmdbRes.candidates,
      ]);

      let best: RawCandidate | null = null;
      let bestScore = -999;
      for (const cand of pool) {
        const s = scoreReferenceMatch(cand, cleanLookup, targetCategory);
        if (s > bestScore) {
          bestScore = s;
          best = cand;
        }
      }

      if (!best || bestScore < 10) {
        return {
          requestedTitle: title,
          resolvedTitle: title,
          mediaType: 'unknown',
          genres: [],
          synopsis: '',
          sourceName: 'Unresolved',
          sourceUrl: '',
          corroboratedBy: [],
          resolved: false,
          unresolvedReason: `Could not verify "${title}" as a standalone watchable work in external catalogs.`,
        } satisfies ResolvedReferenceWork;
      }

      let synopsis = best.description;
      let mediaType = classifyMediaType(best.title, best.description, best.categoryHint);
      const corroborated = new Set(best.sources.map((s) => s.source));

      if ((synopsis.length < 140 || mediaType === 'unknown') && budget.canSpend(1)) {
        const wikiSrc = best.sources.find((s) => s.source === 'Wikipedia');
        const lookup = wikiSrc?.title || best.title;
        const summary = await adapters.investigateWikipediaPage(lookup, env, budget);
        if (summary?.extract) {
          synopsis = summary.extract.length > synopsis.length ? summary.extract : synopsis;
          mediaType = classifyMediaType(best.title, summary.extract, mediaType);
          corroborated.add('Wikipedia');
        }
      }

      // Guard: after full Wikipedia enrichment, make sure it didn't turn out to be a person bio or novel-only page
      const checkVal = validateWatchableCandidate(
        {...best, description: synopsis, categoryHint: mediaType},
        {allowFranchises: false},
      );
      if (!checkVal.valid && !best.sources.some((s) => s.source === 'TVMaze' || s.source === 'TMDB')) {
        return {
          requestedTitle: title,
          resolvedTitle: best.title,
          mediaType: 'unknown',
          genres: [],
          synopsis: '',
          sourceName: 'Unresolved',
          sourceUrl: '',
          corroboratedBy: [],
          resolved: false,
          unresolvedReason: checkVal.reason || 'Reference did not resolve to a standalone watchable screen work.',
        } satisfies ResolvedReferenceWork;
      }

      return {
        requestedTitle: title,
        resolvedTitle: best.title,
        mediaType,
        year: best.year ?? null,
        genres: best.genres,
        creators: best.creators ?? null,
        synopsis: synopsis.slice(0, 3500),
        sourceName: best.sources[0]?.source || 'Catalog',
        sourceUrl: best.sources[0]?.url || '',
        corroboratedBy: Array.from(corroborated),
        resolved: true,
      } satisfies ResolvedReferenceWork;
    }),
  );

  references.push(...resolvedPerTitle);
  return {references, statuses};
}

interface PremiseCue {
  pattern: RegExp;
  trait: string;
  conceptPhrases: string[];
  archetype?: string;
  motivation?: string;
  structure?: string;
  tone?: string;
  queryHint: string;
}

const PREMISE_CUES: PremiseCue[] = [
  {
    pattern: /\b(drifter|wanderer|nomad|roaming|travels?\s+(?:the\s+country|across)|hitchhik|lone|retired\s+military|former\s+military|ex-military|veteran|military\s+police|mercenary|airstream)\b/i,
    trait: 'itinerant ex-military or lone-wolf problem solver',
    conceptPhrases: ['former military', 'ex-military', 'drifter', 'nomad', 'veteran', 'lone wolf', 'roaming'],
    archetype: 'lone-wolf ex-military investigator',
    motivation: 'righting wrongs independently for civilians who cannot go to official channels',
    queryHint: 'ex-military investigator',
  },
  {
    pattern: /\b(reward|bounty|missing\s+person|tracker|private\s+investigator|detective|investigat|sleuth|survivalist)\b/i,
    trait: 'missing-persons tracking and independent investigation',
    conceptPhrases: ['missing person', 'private investigator', 'bounty hunter', 'rewardist', 'survivalist', 'detective'],
    archetype: 'resourceful private investigator / tracker',
    motivation: 'locating missing people and solving cases outside traditional policing',
    structure: 'case-of-the-week mysteries anchored by an ongoing backstory',
    queryHint: 'private investigator detective',
  },
  {
    pattern: /\b(conspiracy|corrupt|small\s+town|cover-up|criminal\s+network|cartel|crooked)\b/i,
    trait: 'uncovering local corruption and larger conspiracies',
    conceptPhrases: ['local corruption', 'conspiracy', 'small town', 'cover-up', 'criminal network'],
    structure: 'episodic investigations intersecting serialized conspiracy threads',
    tone: 'tense',
    queryHint: 'crime conspiracy thriller',
  },
  {
    pattern: /\b(action|combat|fight|survival|brutal|tactical|vigilante|justice|marshal|gunslinger)\b/i,
    trait: 'grounded tactical action and vigilante justice',
    conceptPhrases: ['vigilante justice', 'tactical action', 'hand-to-hand', 'marshal', 'vigilante'],
    tone: 'gritty',
    queryHint: 'vigilante action thriller',
  },
  {
    pattern: /\b(supernatural|cryptid|anomaly|paranormal|folklore|woods|cabin|mystery|monster|curse|occult)\b/i,
    trait: 'uncanny small-town mystery and hidden folklore',
    conceptPhrases: ['supernatural mystery', 'cryptid', 'folklore', 'paranormal', 'hidden lore', 'small town mystery'],
    archetype: 'curious investigator confronting strange anomalies',
    structure: 'episodic anomalies building toward overarching mythos',
    tone: 'eerie',
    queryHint: 'small town supernatural mystery',
  },
  {
    pattern: /\b(sibling|partner|duo|found\s+family|ensemble|handlers|handler)\b/i,
    trait: 'tightly drawn partner or handler dynamic',
    conceptPhrases: ['reluctant ally', 'partner dynamic', 'found family', 'handler'],
    queryHint: 'partner mystery thriller',
  },
  {
    pattern: /\b(dream|subconscious|heist|simulation|virtual|reality|mind[-\s]?bending|multiverse|alternate\s+realit)\b/i,
    trait: 'high-concept reality-bending heist or layered perception',
    conceptPhrases: ['dream', 'subconscious', 'heist', 'simulation', 'reality', 'mind-bending'],
    archetype: 'specialist navigating unstable realities',
    structure: 'layered psychological puzzle with escalating stakes',
    tone: 'cerebral',
    queryHint: 'mind-bending sci-fi thriller',
  },
  {
    pattern: /\b(corporate|empire|dynasty|billionaire|media\s+conglomerate|wealth|succession|inheritance)\b/i,
    trait: 'power struggles inside a wealthy family or corporate dynasty',
    conceptPhrases: ['family', 'dynasty', 'power', 'corporate', 'wealth', 'empire'],
    archetype: 'ambitious insider vying for control',
    structure: 'serialized character drama around power and betrayal',
    tone: 'satirical',
    queryHint: 'wealthy family drama series',
  },
  {
    pattern: /\b(fourth\s+wall|dry\s+wit|self[-\s]?destructive|london|grief|tragicomed|dark\s+comedy)\b/i,
    trait: 'razor-sharp dark comedy with intimate emotional honesty',
    conceptPhrases: ['dark comedy', 'wit', 'grief', 'relationships', 'london'],
    archetype: 'flawed witty protagonist navigating messy relationships',
    tone: 'witty',
    queryHint: 'sharp dark comedy series',
  },
  {
    pattern: /\b(galaxy|galactic|space\s+opera|empire|rebel|rebellion|jedi|spaceship|starship)\b/i,
    trait: 'mythic space opera adventure with rebellion against an empire',
    conceptPhrases: ['space opera', 'galaxy', 'rebellion', 'empire', 'adventure'],
    archetype: 'reluctant hero joining an interstellar struggle',
    tone: 'epic',
    queryHint: 'space opera sci-fi adventure',
  },
  {
    pattern: /\b(hitman|assassin|underworld|revenge|retired\s+killer|baba\s+yaga|syndicate)\b/i,
    trait: 'stylized underworld vengeance by a relentless retired assassin',
    conceptPhrases: ['assassin', 'hitman', 'underworld', 'revenge', 'syndicate'],
    archetype: 'relentless retired assassin drawn back into combat',
    tone: 'visceral',
    queryHint: 'assassin revenge action film',
  },
];

const KNOWN_GENRES = ['Action', 'Crime', 'Mystery', 'Thriller', 'Drama', 'Suspense', 'Adventure', 'Sci-Fi', 'Animation', 'Comedy', 'Horror', 'Fantasy', 'Western'];

function collectReferenceGenres(ref: ResolvedReferenceWork): string[] {
  const found = new Map<string, string>();
  for (const g of ref.genres) {
    const clean = g.trim();
    if (clean) found.set(clean.toLowerCase(), clean);
  }
  const text = `${ref.resolvedTitle} ${ref.synopsis}`;
  if (/\bscience[\s-]+fiction\b/i.test(text) && !found.has('sci-fi')) {
    found.set('sci-fi', 'Sci-Fi');
  }
  for (const g of KNOWN_GENRES) {
    if (new RegExp(`\\b${g}\\b`, 'i').test(text) && !found.has(g.toLowerCase())) {
      found.set(g.toLowerCase(), g);
    }
  }
  return Array.from(found.values());
}

export function deterministicBuildSimilarityProfile(
  references: ResolvedReferenceWork[],
  query: string,
  filters: DiscoveryFilters,
): SimilarityProfile {
  const resolvedRefs = references.filter((r) => r.resolved);
  const workingRefs = resolvedRefs.length > 0 ? resolvedRefs : references;

  // Compute per-reference genre sets & cue matches so we take TRUE INTERSECTION across multiple references
  const perRefGenres = workingRefs.map((r) => collectReferenceGenres(r));
  const genreCounts = new Map<string, {label: string; count: number}>();
  for (const list of perRefGenres) {
    const seenInRef = new Set<string>();
    for (const g of list) {
      const k = g.toLowerCase();
      if (seenInRef.has(k)) continue;
      seenInRef.add(k);
      const prev = genreCounts.get(k);
      genreCounts.set(k, {label: prev?.label || g, count: (prev?.count || 0) + 1});
    }
  }

  const refCount = workingRefs.length;
  const sharedGenres: string[] = [];
  const partiallySharedGenres: string[] = [];
  for (const entry of genreCounts.values()) {
    if (refCount <= 1 || entry.count === refCount) {
      sharedGenres.push(entry.label);
    } else if (entry.count >= 1) {
      partiallySharedGenres.push(entry.label);
    }
  }

  const perRefCues = workingRefs.map((r) => {
    const blob = `${r.resolvedTitle} ${r.genres.join(' ')} ${r.synopsis}`;
    return PREMISE_CUES.filter((cue) => cue.pattern.test(blob));
  });

  const cueCounts = new Map<PremiseCue, number>();
  for (const list of perRefCues) {
    for (const cue of list) {
      cueCounts.set(cue, (cueCounts.get(cue) || 0) + 1);
    }
  }

  const sharedCues: PremiseCue[] = [];
  const partialCues: PremiseCue[] = [];
  for (const [cue, count] of cueCounts.entries()) {
    if (refCount <= 1 || count === refCount) {
      sharedCues.push(cue);
    } else {
      partialCues.push(cue);
    }
  }

  // Track unique per-reference genres & traits
  const sharedGenreSet = new Set(sharedGenres.map((g) => g.toLowerCase()));
  const sharedCueTraits = new Set(sharedCues.map((c) => c.trait));
  const uniqueReferenceTraits: UniqueReferenceTrait[] = workingRefs.map((r, idx) => ({
    title: r.resolvedTitle,
    distinctiveGenres: (perRefGenres[idx] || []).filter((g) => !sharedGenreSet.has(g.toLowerCase())),
    distinctiveTraits: (perRefCues[idx] || []).filter((c) => !sharedCueTraits.has(c.trait)).map((c) => c.trait),
  }));

  // Respect explicit prompt qualifier shifts (e.g. "Gravity Falls, but more mature")
  const wantsMatureShift = /\b(more\s+mature|darker|adult|grittier)\b/i.test(query);
  const toneSet = new Set<string>(
    sharedCues.map((c) => c.tone).filter((t): t is string => Boolean(t)),
  );
  if (wantsMatureShift) {
    toneSet.add('mature');
    toneSet.add('darker');
  }
  if (toneSet.size === 0) {
    toneSet.add('grounded');
    toneSet.add('tense');
  }

  const sharedPremiseTraits = sharedCues.length
    ? sharedCues.map((c) => c.trait)
    : partialCues.slice(0, 2).map((c) => c.trait);
  const partiallySharedTraits = partialCues.map((c) => c.trait);

  const finalSharedGenres =
    sharedGenres.length > 0
      ? sharedGenres.slice(0, 5)
      : partiallySharedGenres.slice(0, 3);

  const archetypes = [...new Set(sharedCues.map((c) => c.archetype).filter((a): a is string => Boolean(a)))];
  if (archetypes.length === 0) {
    archetypes.push(
      ...new Set(partialCues.map((c) => c.archetype).filter((a): a is string => Boolean(a))),
    );
  }

  const motivations = [...new Set([...sharedCues, ...partialCues].map((c) => c.motivation).filter((m): m is string => Boolean(m)))];
  const structures = [...new Set([...sharedCues, ...partialCues].map((c) => c.structure).filter((s): s is string => Boolean(s)))];
  const queryHints = [...new Set([...sharedCues, ...partialCues].map((c) => c.queryHint))];

  const targetSuffix =
    filters.category === 'movies'
      ? 'film'
      : filters.category === 'television_series'
        ? 'television series'
        : filters.category !== 'everything' && filters.category !== 'other'
          ? filters.category.replace(/_/g, ' ')
          : '';

  const refNames = workingRefs.map((r) => r.resolvedTitle).filter(Boolean);
  const genrePhrase = finalSharedGenres.slice(0, 2).join(' ');

  const searchAngles: SimilarityProfile['searchAngles'] = [
    {
      angle: 'premise',
      query: `${queryHints[0] || genrePhrase || 'crime mystery'} ${targetSuffix}`.trim(),
      rationale: 'Targets shared central premise and narrative hook.',
    },
    {
      angle: 'protagonist',
      query: `${archetypes[0] || 'investigator'} ${targetSuffix}`.trim(),
      rationale: 'Targets protagonists with comparable agency, skill set, and autonomy.',
    },
    {
      angle: 'genre',
      query: `${genrePhrase || 'action crime'} ${targetSuffix || 'thriller'}`.trim(),
      rationale: 'Targets intersected core genres across all reference works.',
    },
    {
      angle: 'comparisons',
      query: `${refNames.length ? `${targetSuffix || 'shows'} like ${refNames.join(' and ')}` : query}`.trim(),
      rationale: 'Captures works frequently compared by viewers and critics via web search.',
    },
    {
      angle: 'obscure',
      query: `${queryHints[1] || genrePhrase || 'mystery'} ${wantsMatureShift ? 'adult dark' : ''} ${targetSuffix || 'series'}`.replace(/\s+/g, ' ').trim(),
      rationale: 'Surfaces overlooked international, indie, or under-seen titles.',
    },
  ];

  return {
    references,
    sharedGenres: finalSharedGenres,
    partiallySharedGenres: partiallySharedGenres.filter(
      (g) => !finalSharedGenres.some((sg) => sg.toLowerCase() === g.toLowerCase()),
    ),
    sharedPremiseTraits: sharedPremiseTraits.length
      ? sharedPremiseTraits
      : [`${finalSharedGenres.slice(0, 2).join(' / ') || 'character-driven'} storytelling`],
    partiallySharedTraits,
    uniqueReferenceTraits,
    incidentalTraits: [],
    narrativeEngine: sharedPremiseTraits[0] || 'self-contained cases feeding a broader character arc',
    protagonistArchetypes: archetypes.length ? archetypes : ['resourceful self-reliant protagonist'],
    characterMotivations: motivations,
    characterDynamics: ['competent outsider navigating local resistance and selective allies'],
    episodicVsSerialized: structures[0] || 'case-of-the-week episodes with serialized character continuity',
    stakes: wantsMatureShift ? 'heightened personal and moral stakes' : 'life-or-death danger for vulnerable bystanders',
    tone: Array.from(toneSet),
    distinctiveSignature: sharedPremiseTraits.slice(0, 2).join(' + ') || finalSharedGenres.join(' / '),
    writingStyle: ['grounded procedural clarity', 'brisk momentum'],
    themes: [...new Set([...sharedCues.flatMap((c) => c.conceptPhrases.slice(0, 2)), ...finalSharedGenres.map((g) => g.toLowerCase())])].slice(0, 8),
    atmosphere: Array.from(toneSet),
    pacing: 'steady investigative build with decisive turning points',
    storyStructure: structures.length ? structures : ['episodic cases linked by serialized character thread'],
    visualStyle: ['naturalistic location framing'],
    searchAngles,
    analysisSource: 'deterministic_metadata_analysis',
  };
}

/**
 * Extracts watchable title mentions from comparison snippets (numbered recommendations,
 * quoted titles, bold/title-cased entries) while aggressively filtering actors, networks, and listicle prose.
 */
export function extractCandidateMentionsFromSnippets(
  items: Array<{title: string; snippet: string}>,
  excludeTitles: string[],
): string[] {
  const excludedSet = new Set(excludeTitles.map((t) => t.toLowerCase().trim()));
  const mentions = new Set<string>();
  const stopTitles = new Set([
    'amazon prime', 'prime video', 'netflix', 'hulu', 'cbs', 'nbc', 'abc', 'fox', 'hbo', 'hbo max',
    'apple tv', 'disney plus', 'paramount plus', 'peacock', 'youtube', 'wikipedia', 'reddit', 'imdb',
    'rotten tomatoes', 'letterboxd', 'the best', 'top ten', 'new york', 'united states', 'los angeles',
    'lee child', 'alan ritchson', 'justin hartley', 'titus welliver', 'timothy olyphant', 'alex hirsch',
    'season one', 'season two', 'watch now', 'read more', 'tv shows', 'best shows', 'action shows',
  ]);

  const addCandidate = (raw: string) => {
    const clean = raw
      .replace(/^["“”'*•\-\d.)\s]+|["“”'*:;.,\s]+$/g, '')
      .replace(/\s*\(\d{4}\)$/, '')
      .trim();
    const lower = clean.toLowerCase();
    if (clean.length < 3 || clean.length > 44) return;
    if (excludedSet.has(lower) || stopTitles.has(lower)) return;
    if (/^(?:shows like|movies like|if you|best shows|watch next|television series|film series|season \d+|episode \d+)/i.test(clean)) {
      return;
    }
    mentions.add(clean);
  };

  for (const item of items) {
    const text = `${item.title}. ${item.snippet}`;

    // Numbered list recommendations ("1. Bosch", "2) Justified:")
    const numbered = text.match(/(?:^|\s)\d{1,2}[.)]\s+([A-Z][A-Za-z0-9:'\-&\s]{2,36})(?=\s*(?:[-–—:(.,]|$))/g) || [];
    for (const n of numbered) {
      addCandidate(n.replace(/^\s*\d{1,2}[.)]\s+/, ''));
    }

    // Quoted titles ("Bosch", "Person of Interest")
    const quoted = text.match(/["“']([A-Z][A-Za-z0-9:'\-&\s]{2,36})["”']/g) || [];
    for (const q of quoted) {
      addCandidate(q);
    }

    // Capitalized 1-4 word title phrases
    const titleCaseMatches =
      text.match(/\b([A-Z][a-zA-Z0-9']+(?:\s+(?:of|the|and|in|on|to|at|for|&|[A-Z][a-zA-Z0-9']+)){1,3})\b/g) || [];
    for (const m of titleCaseMatches) {
      addCandidate(m);
    }
  }
  return Array.from(mentions).slice(0, 10);
}

function explicitCategoryFromQuery(query: string): string | null {
  // Strip academic/craft phrases like "film editing" or "film history" before inferring Movies.
  const lower = normalizeUnicodePunctuation(query)
    .toLowerCase()
    .replace(/\bfilm\s+(?:editing|school|history|theory|criticism|making|scoring|music|studies|festival|industry|noir)\b/g, 'cinema craft');
  const mentionsMovies = /\b(?:movies?|films?|feature films?)\b/.test(lower);
  const mentionsShows = /\b(?:tv shows?|television shows?|shows?|television series|series)\b/.test(lower);

  if (mentionsMovies && /\bnot\s+(?:tv\s+)?(?:shows?|series)\b/.test(lower)) return 'movies';
  if (mentionsShows && /\bnot\s+(?:movies?|films?)\b/.test(lower)) return 'television_series';
  if (/\b(?:anime|anime only)\b/.test(lower)) return 'anime';
  if (/\b(?:documentaries|documentary films?|docuseries)\b/.test(lower)) return 'documentaries';
  if (/\bweb series\b/.test(lower)) return 'web_series';
  if (/\b(?:miniseries|mini-series|limited series)\b/.test(lower)) return 'miniseries';
  if (
    /\banimated\s+(?:[a-z-]+\s+){0,2}(?:tv\s+)?(?:shows?|series)\b|\bcartoon\s+(?:shows?|series)\b/.test(lower) &&
    !/\bnot\s+animated\b/.test(lower)
  ) {
    return 'animated_series';
  }
  if (/\bcartoon(?:s)?\b/.test(lower) && mentionsShows) return 'cartoons';
  if (/\bshort films?\b/.test(lower)) return 'short_films';
  if (mentionsMovies && !mentionsShows) return 'movies';
  if (mentionsShows && !mentionsMovies) return 'television_series';

  return null;
}

function categoryLabel(category: string): string {
  return category.replace(/_/g, ' ');
}

export interface MediaConstraintResolution {
  category: string;
  conflict?: MediaConstraintConflict;
}

export function resolveMediaConstraint(query: string, selectedCategory: string): MediaConstraintResolution {
  const queryCategory = explicitCategoryFromQuery(query);
  const selected = selectedCategory || 'everything';

  if (!queryCategory) return {category: selected};
  const queryFitsSelected = selected !== 'other' && matchesRequestedCategory(queryCategory, selected);
  const selectedFitsQuery = selected !== 'other' && matchesRequestedCategory(selected, queryCategory);
  if (selected !== 'everything' && !queryFitsSelected && !selectedFitsQuery) {
    return {
      category: selected,
      conflict: {
        selectedCategory: selected,
        queryCategory,
        message: `Your request requires ${categoryLabel(queryCategory)}, but the selected filter is ${categoryLabel(selected)}. Change the category filter or revise the request; no recommendations were searched.`,
      },
    };
  }

  if (selected === 'everything') {
    return {category: queryCategory};
  }
  // Only narrow `selected` to `queryCategory` when `selected` is strictly broader than `queryCategory`
  // (e.g., selected='movies' + query='documentaries'). Never broaden 'independent_films' -> 'movies'.
  return {category: queryFitsSelected && !selectedFitsQuery ? queryCategory : selected};
}

export function inferRequestedCategoryFromQuery(query: string, explicitCategory: string): string {
  return resolveMediaConstraint(query, explicitCategory).category;
}

function buildSimilarityCuesFromProfile(
  profile: SimilarityProfile,
  anchorTitleList: string[],
): SimilarityScoringCues {
  // Prefer crisp domain concepts & short phrases over generic single words
  const cuePhrases = [
    ...profile.sharedPremiseTraits,
    ...profile.themes,
    ...(profile.distinctiveSignature ? [profile.distinctiveSignature] : []),
  ];
  for (const cue of PREMISE_CUES) {
    if (profile.sharedPremiseTraits.some((t) => t.toLowerCase().includes(cue.trait.slice(0, 14).toLowerCase()))) {
      cuePhrases.push(...cue.conceptPhrases);
    }
  }

  return {
    premiseTerms: [...new Set(cuePhrases)],
    genres: profile.sharedGenres,
    partiallySharedGenres: profile.partiallySharedGenres || [],
    narrativeTerms: [
      ...profile.storyStructure,
      ...(profile.episodicVsSerialized ? [profile.episodicVsSerialized] : []),
      ...(profile.narrativeEngine ? [profile.narrativeEngine] : []),
      ...profile.writingStyle,
    ],
    characterTerms: [
      ...profile.protagonistArchetypes,
      ...(profile.characterMotivations || []),
      ...profile.characterDynamics,
    ],
    moodTerms: [
      ...profile.atmosphere,
      ...(profile.tone || []),
    ],
    anchorTitles: anchorTitleList,
  };
}

export async function executeSimilarToDiscovery(
  env: WorkerEnv,
  workspaceId: string,
  payload: {
    query: string;
    filters: DiscoveryFilters;
    overrides?: TemporaryOverrides;
  },
  adapters: SimilaritySourceAdapters = createDefaultSimilarityAdapters(),
): Promise<DiscoveryResponse> {
  const mediaConstraint = resolveMediaConstraint(payload.query, payload.filters.category);
  const preliminaryConstraints = resolveHardConstraints(payload.query, payload.filters);
  const similarityConflict = mediaConstraint.conflict || (preliminaryConstraints.conflict
    ? {
        selectedCategory: payload.filters.category,
        queryCategory: 'contradictory constraints',
        message: `${preliminaryConstraints.conflict} No recommendations were searched.`,
      }
    : undefined);
  if (similarityConflict) {
    return {
      runId: crypto.randomUUID(),
      mode: 'similar_to',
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
      mediaConstraintConflict: similarityConflict,
      editorialNote: similarityConflict.message,
      createdAt: new Date().toISOString(),
    };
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

  const budget = new RequestBudget(42, 4);
  const nim = new NimClient(env);
  const analysisNim = nim.forRole('analysis');
  const rankingNim = nim.forRole('ranking');
  const runtimeCfg = resolveRuntimeConfig(env);
  const overrides = payload.overrides || {};
  const effectiveCategory = mediaConstraint.category;
  const effectiveFilters: DiscoveryFilters =
    effectiveCategory !== payload.filters.category
      ? {...payload.filters, category: effectiveCategory}
      : payload.filters;
  const hardConstraints: HardConstraintSet = resolveHardConstraints(payload.query, effectiveFilters);
  const modifiers = extractSimilarityModifiers(payload.query);
  const ctxStarted = Date.now();
  const ctx = await loadWorkspaceDiscoveryContext(env.DB, workspaceId, overrides);
  stageTimingsMs.contextLoad = Date.now() - ctxStarted;
  const allStatuses: SourceProviderStatus[] = [];
  const toolsInvoked: string[] = [];

  // 1. Extract & independently resolve ALL reference titles without forcing target output category
  // (e.g. "TV shows similar to Ex Machina" resolves Ex Machina as a film, then filters output to TV series).
  const refStarted = Date.now();
  const extraction = parseSimilarToQuery(payload.query);
  const refTitles = extraction.titles;
  const resolvedRefsResult =
    refTitles.length > 0
      ? await resolveReferenceWorks(refTitles, env, budget, adapters)
      : {references: [] as ResolvedReferenceWork[], statuses: [] as SourceProviderStatus[]};
  const references = resolvedRefsResult.references;
  allStatuses.push(...resolvedRefsResult.statuses);

  // 2. Build similarity profile (NVIDIA NIM semantic + tool-augmented analysis, deterministic fallback on failure)
  const evidenceProfile = deterministicBuildSimilarityProfile(references, payload.query, effectiveFilters);
  evidenceProfile.referenceResolutionStatus = extraction.status;
  evidenceProfile.referenceResolutionMessage = extraction.message;
  let profile = evidenceProfile;
  let analysisStageSuccess = false;
  let rankingStageSuccess = false;
  let nimStatusCategory: ProviderStatusCategory = nim.isConfigured ? 'ok' : 'unconfigured';
  let rankingStatusCategory: ProviderStatusCategory | undefined;
  let nimLatencyMs: number | undefined;
  let fallbackReason: string | undefined;
  let nimErrorType: string | undefined;
  let activeProvider = 'deterministic-metadata-fallback';
  let aiSuggestedTitles: Array<{title: string; reason: string; premiseFit?: string; characterFit?: string}> = [];

  const nimAnalysisStarted = Date.now();

  if (!analysisNim.isConfigured) {
    fallbackReason = 'NVIDIA_NIM_API_KEY is not configured in server runtime.';
    nimErrorType = 'unconfigured';
    nimStatusCategory = 'unconfigured';
  } else {
    const tools: NimToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'search_tv_catalog',
          description: 'Search TVMaze for television series, miniseries, and animated shows matching a title or concept.',
          parameters: {
            type: 'object',
            properties: {query: {type: 'string'}},
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_wikipedia_catalog',
          description: 'Search Wikipedia for films, television series, documentaries, and creators.',
          parameters: {
            type: 'object',
            properties: {query: {type: 'string'}},
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_web_comparisons',
          description: 'Search the general web and community indices for works compared to the reference titles or matching niche criteria.',
          parameters: {
            type: 'object',
            properties: {query: {type: 'string'}},
            required: ['query'],
          },
        },
      },
    ];

    const systemPrompt = buildSimilarityAnalysisSystemPrompt(
      effectiveFilters.category,
      effectiveFilters.customCategoryDetail,
    );

    const userPrompt = `User Query: ${payload.query}
Requested Target Category: ${effectiveFilters.category}${effectiveFilters.customCategoryDetail ? ` (${effectiveFilters.customCategoryDetail})` : ''}
Resolved Reference Works:
${JSON.stringify(references, null, 2)}
Hard Exclusions: ${ctx.exclusions.map((e) => e.value).join(', ') || 'none'}
Taste Profile Positives: ${ctx.positiveSignals.slice(0, 25).map((s) => `${s.dimension}:${s.value}`).join(', ') || 'none'}`;

    type NimAnalysisPayload = {
      sharedGenres?: string[];
      partiallySharedGenres?: string[];
      sharedPremiseTraits?: string[];
      uniqueReferenceTraits?: UniqueReferenceTrait[];
      incidentalTraits?: string[];
      narrativeEngine?: string;
      protagonistArchetypes?: string[];
      characterMotivations?: string[];
      characterDynamics?: string[];
      episodicVsSerialized?: string;
      stakes?: string;
      tone?: string[];
      distinctiveSignature?: string;
      writingStyle?: string[];
      themes?: string[];
      atmosphere?: string[];
      pacing?: string;
      storyStructure?: string[];
      visualStyle?: string[];
      searchAngles?: SimilarityProfile['searchAngles'];
      candidateSuggestions?: Array<{title: string; reason: string; premiseFit?: string; characterFit?: string}>;
      uncertaintyNotes?: string[];
    };

    let nimRes = await analysisNim.completeWithTools<NimAnalysisPayload>(
      systemPrompt,
      userPrompt,
      tools,
      async (toolName, args) => {
        const q = String(args.query || '').trim();
        if (!q) return {results: []};
        if (toolName === 'search_tv_catalog') {
          const r = await adapters.searchTVMaze(q, env, budget, 8);
          allStatuses.push(r.status);
          return r.candidates.map((c) => ({title: c.title, year: c.year, category: c.categoryHint, genres: c.genres, desc: c.description.slice(0, 1500)}));
        }
        if (toolName === 'search_wikipedia_catalog') {
          const r = await adapters.searchWikipedia(q, 'unknown', env, budget, 8);
          allStatuses.push(r.status);
          return r.candidates.map((c) => ({title: c.title, year: c.year, category: c.categoryHint, desc: c.description.slice(0, 1500)}));
        }
        if (toolName === 'search_web_comparisons') {
          const r = await adapters.webSearchRaw(q, env, budget);
          allStatuses.push(...r.statuses);
          return r.items.slice(0, 10).map((i) => ({title: i.title, snippet: i.snippet.slice(0, 1000), url: i.url}));
        }
        return {error: 'Unknown tool'};
      },
      budget,
      {maxRounds: 1, timeoutMs: 24000},
    );

    if (!nimRes.ok && nimRes.errorType !== 'unconfigured' && nimRes.errorType !== 'unauthorized' && budget.canSpend(1)) {
      nimRes = await analysisNim.completeJson<NimAnalysisPayload>(
        systemPrompt,
        userPrompt,
        budget,
        {timeoutMs: 26000, temperature: 0.2},
      );
    }

    if (nimRes.toolsInvoked?.length) {
      toolsInvoked.push(...nimRes.toolsInvoked);
    }
    nimLatencyMs = nimRes.latencyMs;
    if (nimRes.statusCategory) {
      nimStatusCategory = nimRes.statusCategory;
    }

    if (nimRes.ok && nimRes.data) {
      analysisStageSuccess = true;
      activeProvider = nimRes.providerLabel;
      const nimSearchAnglesSource: Array<Record<string, unknown>> = Array.isArray(nimRes.data.searchAngles)
        ? (nimRes.data.searchAngles as unknown[]).filter(
            (a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'),
          )
        : [];
      const nimSearchAngles = nimSearchAnglesSource
        .filter((a) => typeof a.query === 'string' && typeof a.angle === 'string')
        .map((a) => ({
          angle: a.angle as string,
          query: a.query as string,
          rationale: typeof a.rationale === 'string' ? a.rationale : '',
        }));
      const nimGenres = asStringArray(nimRes.data.sharedGenres);
      const nimPremiseTraits = asStringArray(nimRes.data.sharedPremiseTraits);
      const nimArchetypes = asStringArray(nimRes.data.protagonistArchetypes);
      const nimDynamics = asStringArray(nimRes.data.characterDynamics);
      const nimWriting = asStringArray(nimRes.data.writingStyle);
      const nimThemes = asStringArray(nimRes.data.themes);
      const nimAtmosphere = asStringArray(nimRes.data.atmosphere);
      const nimStoryStructure = asStringArray(nimRes.data.storyStructure);
      const nimVisualStyle = asStringArray(nimRes.data.visualStyle);
      profile = {
        references,
        sharedGenres: nimGenres.length ? nimGenres : profile.sharedGenres,
        partiallySharedGenres: asStringArray(nimRes.data.partiallySharedGenres).length
          ? asStringArray(nimRes.data.partiallySharedGenres)
          : profile.partiallySharedGenres,
        sharedPremiseTraits: nimPremiseTraits.length ? nimPremiseTraits : profile.sharedPremiseTraits,
        uniqueReferenceTraits: nimRes.data.uniqueReferenceTraits?.length
          ? nimRes.data.uniqueReferenceTraits
          : profile.uniqueReferenceTraits,
        incidentalTraits: asStringArray(nimRes.data.incidentalTraits).length
          ? asStringArray(nimRes.data.incidentalTraits)
          : profile.incidentalTraits,
        narrativeEngine: nimRes.data.narrativeEngine || profile.narrativeEngine,
        protagonistArchetypes: nimArchetypes.length ? nimArchetypes : profile.protagonistArchetypes,
        characterMotivations: asStringArray(nimRes.data.characterMotivations).length
          ? asStringArray(nimRes.data.characterMotivations)
          : profile.characterMotivations,
        characterDynamics: nimDynamics.length ? nimDynamics : profile.characterDynamics,
        episodicVsSerialized: nimRes.data.episodicVsSerialized || profile.episodicVsSerialized,
        stakes: nimRes.data.stakes || profile.stakes,
        tone: asStringArray(nimRes.data.tone),
        distinctiveSignature: nimRes.data.distinctiveSignature || profile.distinctiveSignature,
        writingStyle: nimWriting.length ? nimWriting : profile.writingStyle,
        themes: nimThemes.length ? nimThemes : profile.themes,
        atmosphere: nimAtmosphere.length ? nimAtmosphere : profile.atmosphere,
        pacing: nimRes.data.pacing || profile.pacing,
        storyStructure: nimStoryStructure.length ? nimStoryStructure : profile.storyStructure,
        visualStyle: nimVisualStyle.length ? nimVisualStyle : profile.visualStyle,
        searchAngles: nimSearchAngles.length ? nimSearchAngles.slice(0, 6) : profile.searchAngles,
        analysisSource: toolsInvoked.length > 0 ? 'nim_tool_agent' : 'nim_analysis',
        referenceResolutionStatus: extraction.status,
        referenceResolutionMessage: extraction.message,
        uncertaintyNotes: asStringArray(nimRes.data.uncertaintyNotes),
      };
      const rawSuggestions = Array.isArray(nimRes.data.candidateSuggestions) ? nimRes.data.candidateSuggestions : [];
      aiSuggestedTitles = rawSuggestions
        .filter((s) => s && typeof s.title === 'string' && s.title.trim().length > 0)
        .map((s) => ({
          title: s.title.trim(),
          reason: typeof s.reason === 'string' ? s.reason : '',
          premiseFit: typeof s.premiseFit === 'string' ? s.premiseFit : undefined,
          characterFit: typeof s.characterFit === 'string' ? s.characterFit : undefined,
        }))
        .slice(0, 10);
    } else {
      fallbackReason = nimRes.errorMessage || 'NVIDIA NIM analysis did not return valid structured output.';
      nimErrorType = nimRes.errorType || 'invalid_response';
    }
    nimRoleAttempts.push({
      role: 'analysis',
      primaryModel: nimRes.primaryModel || analysisNim.modelName,
      modelUsed: nimRes.modelUsed,
      fallbackModelUsed: nimRes.fallbackModelUsed,
      statusCategory: nimRes.statusCategory || (nimRes.ok && nimRes.data ? 'ok' : 'invalid_response'),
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
    });
  }
  stageTimingsMs.nimAnalysis = Date.now() - nimAnalysisStarted;
  stageTimingsMs.intentInterpretation = Date.now() - refStarted;

  if (modifiers.length > 0) {
    profile.modifiers = modifiers;
  }
  const analysisStatusCategory: ProviderStatusCategory = nimStatusCategory;
  const fetchStarted = Date.now();

  // 3. Multi-angle candidate discovery across catalogs + real general WebSearchAdapter
  const anglePremise = profile.searchAngles.find((a) => a.angle === 'premise')?.query || profile.searchAngles[0]?.query || payload.query;
  const angleProtagonist = profile.searchAngles.find((a) => a.angle === 'protagonist')?.query || profile.searchAngles[1]?.query || anglePremise;
  const angleComparisons =
    profile.searchAngles.find((a) => a.angle === 'comparisons')?.query ||
    `${effectiveFilters.category === 'movies' ? 'movies' : 'shows'} similar to ${refTitles.join(' and ')}`;
  const angleObscure = profile.searchAngles.find((a) => a.angle === 'obscure')?.query || `${profile.sharedGenres.slice(0, 2).join(' ')} hidden gem`;

  const allowTv =
    effectiveFilters.category === 'everything' ||
    effectiveFilters.category === 'television_series' ||
    effectiveFilters.category === 'miniseries' ||
    effectiveFilters.category === 'animated_series';

  const allowAnime =
    effectiveFilters.category === 'anime' ||
    effectiveFilters.category === 'animated_series' ||
    effectiveFilters.category === 'cartoons' ||
    references.some((r) => /animat|anime|cartoon/i.test(`${r.mediaType} ${r.genres.join(' ')}`));

  const [wikiPremise, wikiProt, wdPremise, tvRes, jikanRes, tmdbRes, webComparisonsRes] = await Promise.all([
    adapters.searchWikipedia(anglePremise, effectiveFilters.category, env, budget, 6),
    angleProtagonist !== anglePremise
      ? adapters.searchWikipedia(angleProtagonist, effectiveFilters.category, env, budget, 5)
      : Promise.resolve({
          candidates: [],
          status: {provider: 'Wikipedia', category: 'structured_catalog' as const, status: 'empty' as const, statusCategory: 'zero_results' as const, resultCount: 0},
        }),
    adapters.searchWikidata(anglePremise, effectiveFilters.category, env, budget, 5),
    allowTv
      ? adapters.searchTVMaze(anglePremise, env, budget, 6)
      : Promise.resolve({
          candidates: [],
          status: {provider: 'TVMaze', category: 'structured_catalog' as const, status: 'empty' as const, statusCategory: 'zero_results' as const, resultCount: 0},
        }),
    allowAnime
      ? adapters.searchJikan(anglePremise, env, budget, 5)
      : Promise.resolve({
          candidates: [],
          status: {provider: 'Jikan (MAL)', category: 'structured_catalog' as const, status: 'empty' as const, statusCategory: 'zero_results' as const, resultCount: 0},
        }),
    adapters.searchOptionalTmdb(anglePremise, env, budget, 5),
    adapters.webSearchRaw(angleComparisons, env, budget),
  ]);

  const webPremiseRes =
    webComparisonsRes.items.length < 4 && angleObscure !== angleComparisons && budget.canSpend(2)
      ? await adapters.webSearchRaw(angleObscure, env, budget)
      : {items: [], statuses: [] as SourceProviderStatus[]};

  allStatuses.push(
    wikiPremise.status,
    wikiProt.status,
    wdPremise.status,
    tvRes.status,
    jikanRes.status,
    tmdbRes.status,
    ...webComparisonsRes.statuses,
    ...webPremiseRes.statuses,
  );

  // Extract concrete title mentions from WebSearchAdapter comparison snippets & verify against real catalogs
  const webRawItems = [...webComparisonsRes.items, ...webPremiseRes.items];
  const webMentionedTitles = extractCandidateMentionsFromSnippets(webRawItems, refTitles);
  const titlesToVerify = [
    ...aiSuggestedTitles.map((s) => s.title),
    ...webMentionedTitles,
  ]
    .filter((t, idx, arr) => t && arr.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === idx)
    .slice(0, 8);

  const verifiedLookupPool: RawCandidate[] = [];
  if (titlesToVerify.length > 0 && budget.canSpend(2)) {
    const verifyBatch = await Promise.all(
      titlesToVerify.map(async (t) => {
        const resList: RawCandidate[] = [];
        if (allowTv && budget.canSpend(1)) {
          const tv = await adapters.searchTVMaze(t, env, budget, 2);
          allStatuses.push(tv.status);
          resList.push(...tv.candidates.filter((c) => c.title.toLowerCase().includes(t.toLowerCase()) || t.toLowerCase().includes(c.title.toLowerCase())));
        }
        if (allowAnime && budget.canSpend(1)) {
          const jk = await adapters.searchJikan(t, env, budget, 2);
          allStatuses.push(jk.status);
          resList.push(...jk.candidates.filter((c) => c.title.toLowerCase().includes(t.toLowerCase()) || t.toLowerCase().includes(c.title.toLowerCase())));
        }
        if (budget.canSpend(1)) {
          const wk = await adapters.searchWikipedia(
            effectiveFilters.category === 'movies' ? `${t} film` : t,
            effectiveFilters.category,
            env,
            budget,
            2,
          );
          allStatuses.push(wk.status);
          resList.push(...wk.candidates.filter((c) => c.title.toLowerCase().includes(t.toLowerCase()) || t.toLowerCase().includes(c.title.toLowerCase())));
        }
        return resList;
      }),
    );
    for (const batch of verifyBatch) {
      verifiedLookupPool.push(...batch);
    }
  }

  // TVMaze keyword search fallback when phrase lookup yields sparse candidates
  if (allowTv && tvRes.candidates.length < 3 && budget.canSpend(2)) {
    const tvSeeds = [
      ...profile.protagonistArchetypes.flatMap((a) => a.split(/[^a-zA-Z]+/)),
      ...profile.sharedPremiseTraits.flatMap((t) => t.split(/[^a-zA-Z]+/)),
    ]
      .filter((w) => /^(detective|investigator|marshal|tracker|equalizer|vigilante|hunter|agent|mystery|thriller)$/i.test(w))
      .slice(0, 2);
    const seedWords = tvSeeds.length ? tvSeeds : ['detective', 'investigator'];
    const extraTv = await Promise.all(seedWords.map((w) => adapters.searchTVMaze(w, env, budget, 5)));
    for (const r of extraTv) {
      allStatuses.push(r.status);
      verifiedLookupPool.push(...r.candidates);
    }
  }

  // Archival/obscure search when requested
  if (effectiveFilters.popularity === 'obscure_deep_cut' || /obscure|archival|classic|1970|1960/i.test(payload.query)) {
    const iaRes = await adapters.searchInternetArchive(angleObscure, effectiveFilters.category, env, budget, 4);
    allStatuses.push(iaRes.status);
    verifiedLookupPool.push(...iaRes.candidates);
  }

  const rawGroups: RawCandidate[][] = [
    verifiedLookupPool,
    tvRes.candidates,
    wikiPremise.candidates,
    wikiProt.candidates,
    wdPremise.candidates,
    jikanRes.candidates,
    tmdbRes.candidates,
  ];
  let totalRawRetrieved = rawGroups.reduce((sum, group) => sum + group.length, 0);
  const titleDeduped = mergeCandidatesByNormalizedTitle(interleaveCandidatesBySource(rawGroups));
  let totalDedupedUnique = titleDeduped.length;
  stageTimingsMs.providerFetch = Date.now() - fetchStarted;

  // Investigate top ambiguous or brief Wikipedia candidates in bounded parallel batches
  const enrichStarted = Date.now();
  const wikiEnrichIndices: number[] = [];
  for (let i = 0; i < titleDeduped.length && wikiEnrichIndices.length < 12; i += 1) {
    const cand = titleDeduped[i];
    const needsLeadCheck =
      cand.categoryHint === 'unknown' ||
      cand.description.length < 180 ||
      !/\b(?:is|was)\s+a\s+(?:\d{4}\s+)?(?:[a-z-]+\s+){0,4}(?:film|movie|television series|tv series|miniseries|documentary|animated|anime|short film|web series)\b/i.test(
        cand.description.slice(0, 180),
      );
    if (needsLeadCheck && cand.sources.some((s) => s.source === 'Wikipedia')) {
      wikiEnrichIndices.push(i);
    }
  }
  const enrichedPool = [...titleDeduped];
  for (let i = 0; i < wikiEnrichIndices.length; i += 4) {
    const batch = wikiEnrichIndices.slice(i, i + 4);
    await Promise.all(
      batch.map(async (idx) => {
        if (!budget.canSpend(1)) return;
        const cand = enrichedPool[idx];
        const wikiSrc = cand.sources.find((s) => s.source === 'Wikipedia');
        const sum = await adapters.investigateWikipediaPage(wikiSrc?.title || cand.title, env, budget);
        if (sum?.extract) {
          enrichedPool[idx] = {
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

  // 4. Filter exclusions and validate candidates strictly
  const filterStarted = Date.now();
  const anchorTitleList = [
    ...refTitles,
    ...references.filter((r) => r.resolved).map((r) => r.resolvedTitle),
  ];
  const queryIntent = deterministicInterpretPrompt(
    payload.query,
    effectiveFilters.category,
    effectiveFilters,
    overrides,
  );
  const intent: InterpretedIntent = {
    ...queryIntent,
    genres: [...new Set([...queryIntent.genres, ...profile.sharedGenres])],
    themes: [...new Set([...queryIntent.themes, ...profile.themes])].slice(0, 8),
    narrativeStyle: [...new Set([...queryIntent.narrativeStyle, ...profile.storyStructure])],
    characterArchetypes: [...new Set([...queryIntent.characterArchetypes, ...profile.protagonistArchetypes])],
    moods: [...new Set([...queryIntent.moods, ...profile.atmosphere])],
    anchorTitles: [...new Set(anchorTitleList)],
    searchQueries: profile.searchAngles.map((a) => a.query),
  };
  const evidenceIntent: InterpretedIntent = {
    ...queryIntent,
    genres: [...new Set([...queryIntent.genres, ...evidenceProfile.sharedGenres])],
    themes: [...new Set([...queryIntent.themes, ...evidenceProfile.themes])].slice(0, 8),
    narrativeStyle: [...new Set([...queryIntent.narrativeStyle, ...evidenceProfile.storyStructure])],
    characterArchetypes: [...new Set([...queryIntent.characterArchetypes, ...evidenceProfile.protagonistArchetypes])],
    moods: [...new Set([...queryIntent.moods, ...evidenceProfile.atmosphere])],
    anchorTitles: [...new Set(anchorTitleList)],
    searchQueries: evidenceProfile.searchAngles.map((a) => a.query),
  };

  const allowFranchises = /\b(franchise|cinematic universe)\b/i.test(payload.query);
  const queryCueTerms = [
    ...profile.sharedGenres,
    ...profile.sharedPremiseTraits.flatMap((s) => s.split(/\s+/)),
    ...profile.protagonistArchetypes.flatMap((s) => s.split(/\s+/)),
    ...profile.atmosphere,
  ].filter((t) => t.length >= 3);

  const similarityCandidateOk = (c: RawCandidate): boolean => {
    exclusionCounts.totalCandidatesConsidered += 1;
    const exclusionReason = checkCandidateExcluded(c, ctx, effectiveFilters, intent.avoid, anchorTitleList, hardConstraints);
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
      requestedCategory: effectiveFilters.category,
      anchorTitles: anchorTitleList,
      queryTerms: queryCueTerms,
    });
    if (!val.valid) {
      exclusionCounts.validationRejected += 1;
      return false;
    }
    if (
      val.classifiedCategory === 'unknown' &&
      (c.sources.every((s) => s.source === 'Wikipedia' || s.source === 'Wikipedia Summary') ||
        !isCrediblyVerifiedBySources(c.title, val.classifiedCategory, c.sources))
    ) {
      exclusionCounts.validationRejected += 1;
      return false;
    }
    if (!matchesRequestedCategory(val.classifiedCategory, effectiveFilters.category, c.format)) {
      exclusionCounts.validationRejected += 1;
      return false;
    }
    return true;
  };
  let validCandidates = enrichedPool.filter(similarityCandidateOk);

  // Last-resort broadening: if the reference-driven search produced nothing usable,
  // widen to the shared genre space so the user still gets real, verified options.
  if (validCandidates.length === 0 && budget.canSpend(1)) {
    const broadSeed = [...profile.sharedGenres.slice(0, 2)].join(' ').trim() || 'acclaimed film';
    const extra = await adapters.searchWikipedia(
      `${broadSeed} film`,
      effectiveFilters.category,
      env,
      budget,
      6,
    );
    allStatuses.push(extra.status);
    const existingKeys = new Set(enrichedPool.map((c) => c.normalizedKey));
    const novelExtra = extra.candidates.filter((c) => !existingKeys.has(c.normalizedKey));
    totalRawRetrieved += extra.candidates.length;
    totalDedupedUnique += novelExtra.length;
    validCandidates = novelExtra.filter(similarityCandidateOk);
  }
  stageTimingsMs.constraintFiltering = Date.now() - filterStarted;

  // 5. Compute transparent calibrated evidence scores & evaluate via NIM when configured
  const detStarted = Date.now();
  const similarityCues = buildSimilarityCuesFromProfile(evidenceProfile, [...new Set(anchorTitleList)]);

  const deterministicResults = recheckDiscoveredTitles(
    deterministicScoreAndFormat(
      validCandidates,
      payload.query,
      evidenceIntent,
      ctx,
      effectiveFilters,
      'balanced',
      12,
      similarityCues,
      hardConstraints,
    ),
    hardConstraints,
  );
  let results: DiscoveredTitle[] = deterministicResults.slice(0, 16);
  stageTimingsMs.deterministicScoring = Date.now() - detStarted;

  const nimRankStarted = Date.now();
  let submittedToNimCount = 0;
  if (rankingNim.isConfigured && validCandidates.length > 0 && budget.canSpend(1)) {
    const rankPool = validCandidates.slice(0, 30);
    submittedToNimCount = rankPool.length;
    const compact = rankPool.map((c, idx) => ({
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
      genres: c.genres,
      themes: c.themes.slice(0, 6),
      moods: c.moods.slice(0, 6),
      popularityHint: c.popularityHint,
      sources: c.sources.map((s) => s.source),
      description: c.description.slice(0, 1500),
    }));

    const rankRes = await rankingNim.completeJson<{
      picks?: Array<{
        index: number;
        premiseSimilarity?: number;
        genreAlignment?: number;
        narrativeSimilarity?: number;
        characterSimilarity?: number;
        moodAtmosphere?: number;
        superficialOnly?: boolean;
        uncertainty?: string;
        uncertaintyNote?: string;
      }>;
      noFitReason?: string;
    }>(
      buildSimilarityRankingSystemPrompt(refTitles.length > 0 ? refTitles.join(' & ') : payload.query),
      `Similarity Profile: ${JSON.stringify({
        sharedGenres: profile.sharedGenres,
        partiallySharedGenres: profile.partiallySharedGenres,
        sharedPremiseTraits: profile.sharedPremiseTraits,
        uniqueReferenceTraits: profile.uniqueReferenceTraits,
        incidentalTraits: profile.incidentalTraits,
        narrativeEngine: profile.narrativeEngine,
        protagonistArchetypes: profile.protagonistArchetypes,
        characterMotivations: profile.characterMotivations,
        characterDynamics: profile.characterDynamics,
        episodicVsSerialized: profile.episodicVsSerialized,
        stakes: profile.stakes,
        tone: profile.tone,
        distinctiveSignature: profile.distinctiveSignature,
        writingStyle: profile.writingStyle,
        themes: profile.themes,
        atmosphere: profile.atmosphere,
        pacing: profile.pacing,
        storyStructure: profile.storyStructure,
        modifiers: profile.modifiers,
        referenceResolutionStatus: profile.referenceResolutionStatus,
      })}
User Request: ${payload.query}
Target Category: ${effectiveFilters.category}
Candidates: ${JSON.stringify(compact)}`,
      budget,
      {temperature: 0.25, timeoutMs: 28000},
    );

    if (rankRes.latencyMs !== undefined) {
      nimLatencyMs = (nimLatencyMs || 0) + rankRes.latencyMs;
    }
    if (rankRes.statusCategory) {
      nimStatusCategory = rankRes.statusCategory;
    }
    const rankingStatus: ProviderStatusCategory = rankRes.statusCategory || 'ok';
    rankingStatusCategory = rankingStatus;
    nimRoleAttempts.push({
      role: 'ranking',
      primaryModel: rankRes.primaryModel || rankingNim.modelName,
      modelUsed: rankRes.modelUsed,
      fallbackModelUsed: rankRes.fallbackModelUsed,
      statusCategory: rankingStatus,
      latencyMs: rankRes.latencyMs,
      attemptCount: rankRes.attemptCount ?? 1,
      ok: rankRes.ok,
      reasoningEnabled: rankRes.reasoningEnabled,
      reasoningBudget: rankRes.reasoningBudget,
      maxTokens: rankRes.maxTokens,
      finishReason: rankRes.finishReason,
      promptTokens: rankRes.promptTokens,
      completionTokens: rankRes.completionTokens,
      reasoningTokens: rankRes.reasoningTokens,
      totalTokens: rankRes.totalTokens,
    });

    let validIndexCount = 0;
    if (rankRes.ok && rankRes.data?.picks?.length) {
      const seen = new Set<number>();
      const aiResultsWithConstraintStatus: Array<{item: DiscoveredTitle; unverifiedCount: number}> = [];
      for (const pick of rankRes.data.picks) {
        if (typeof pick.index !== 'number' || pick.index < 0 || pick.index >= compact.length || seen.has(pick.index)) {
          continue;
        }
        seen.add(pick.index);
        validIndexCount += 1;
        const raw = rankPool[pick.index];
        const cat = classifyMediaType(raw.title, raw.description, raw.categoryHint);
        const constraintAssessment = assessHardConstraints(raw, hardConstraints);
        if (constraintAssessment.violation) continue;
        const detBreak = computeEvidenceScore(
          raw,
          payload.query,
          evidenceIntent,
          ctx,
          effectiveFilters,
          'balanced',
          similarityCues,
        );

        const modelScores = validateModelEvidenceScores({
          premiseSimilarity: pick.premiseSimilarity,
          genreAlignment: pick.genreAlignment,
          narrativeSimilarity: pick.narrativeSimilarity,
          characterSimilarity: pick.characterSimilarity,
          moodAtmosphere: pick.moodAtmosphere,
        });
        if (!modelScores) continue;

        const descTextLower = `${raw.description || ''} ${raw.themes.join(' ')}`.toLowerCase();
        const hasSharedPremiseHit = profile.sharedPremiseTraits.some(
          (trait) => trait.trim().length >= 3 && descTextLower.includes(trait.trim().toLowerCase()),
        );
        const hasIncidentalHit = (profile.incidentalTraits || []).some(
          (trait) => trait.trim().length >= 3 && descTextLower.includes(trait.trim().toLowerCase()),
        );
        const weakIncidentalOnly =
          detBreak.premiseSimilarity > 0 &&
          detBreak.premiseSimilarity <= 10 &&
          detBreak.narrativeSimilarity === 0 &&
          detBreak.characterSimilarity === 0 &&
          hasIncidentalHit &&
          !hasSharedPremiseHit;

        const breakdown = constrainModelScoresToEvidence(modelScores, detBreak, {
          superficialOnly: Boolean(pick.superficialOnly),
          weakIncidentalOnly,
        });
        const total = sumMatchScoreBreakdown(breakdown);
        const confidence = breakdown.confidence;
        if (total < 7 || (breakdown.evidenceDetails || []).length === 0) continue;

        const unverified = constraintAssessment.unverified;
        const caveats = unverified.map((item) => `${item} not confirmed in retrieved metadata; hard constraint remains unverified.`);
        const uncertaintyNote = typeof pick.uncertaintyNote === 'string' && pick.uncertaintyNote.trim() ? [pick.uncertaintyNote.trim()] : [];
        const rationale = [evidenceRationale(breakdown), ...caveats].join(' ');
        const fitFactors = [...evidenceFitFactors(breakdown), ...caveats, ...uncertaintyNote];
        const verification = computeVerificationFields(
          isCrediblyVerifiedBySources(raw.title, cat, raw.sources),
          unverified,
        );

        aiResultsWithConstraintStatus.push({
          unverifiedCount: unverified.length,
          item: {
            itemKey: normalizeTitleKey(raw.title, raw.year),
            title: raw.title,
            category: cat,
            candidateKind: classifyCandidateKind(raw),
            year: raw.year ?? null,
            runtimeMinutes: raw.runtimeMinutes ?? null,
            country: raw.country ?? null,
            language: raw.language ?? null,
            creators: raw.creators ?? null,
            format: raw.format || 'unknown',
            genres: raw.genres,
            moods: profile.atmosphere.slice(0, 3),
            themes: profile.themes.slice(0, 3),
            summary: buildGroundedSummary(raw, cat),
            rationale,
            fitFactors,
            obscurityLabel: raw.popularityHint === 'mainstream' ? 'Mainstream' : 'Cult / Indie',
            posterUrl: raw.posterUrl ?? null,
            sources: raw.sources,
            matchScore: total,
            confidence,
            scoreBreakdown: breakdown,
            ...verification,
          },
        });
      }
      if (aiResultsWithConstraintStatus.length > 0) {
        rankingStageSuccess = true;
        activeProvider = rankRes.providerLabel;
        aiResultsWithConstraintStatus.sort((a, b) => {
          const aHasUnverified = a.unverifiedCount > 0 ? 1 : 0;
          const bHasUnverified = b.unverifiedCount > 0 ? 1 : 0;
          if (aHasUnverified !== bHasUnverified) return aHasUnverified - bHasUnverified;
          return b.item.matchScore - a.item.matchScore;
        });
        results = deduplicateDiscoveredTitles(
          recheckDiscoveredTitles(aiResultsWithConstraintStatus.map((entry) => entry.item), hardConstraints),
        ).slice(0, 16);
      } else if (validIndexCount === 0) {
        rankingStatusCategory = 'invalid_response';
        nimStatusCategory = 'invalid_response';
        fallbackReason = fallbackReason || 'NIM ranking returned only invalid or duplicate candidate indices.';
        nimErrorType = nimErrorType || 'invalid_response';
      } else {
        rankingStatusCategory = 'valid_model_response_all_candidates_rejected_by_evidence_gate';
        nimStatusCategory = 'valid_model_response_all_candidates_rejected_by_evidence_gate';
        fallbackReason =
          fallbackReason ||
          'NIM returned valid candidate picks, all of which failed Ms. Carter\'s App deterministic evidence or constraint thresholds.';
        // Valid model response rejected locally is NOT a technical failure.
      }
    } else if (!rankRes.ok) {
      fallbackReason = fallbackReason || rankRes.errorMessage || 'NIM ranking failed; used deterministic evidence scoring.';
      nimErrorType = nimErrorType || rankRes.errorType || 'invalid_response';
    } else {
      // Valid HTTP/JSON response with zero picks (e.g. {"picks": []})
      rankingStatusCategory = 'zero_results';
      nimStatusCategory = 'zero_results';
      fallbackReason =
        fallbackReason ||
        (typeof rankRes.data?.noFitReason === 'string' && rankRes.data.noFitReason.trim()) ||
        'NVIDIA NIM returned a valid empty ranking: no candidate met its evidence bar.';
    }
  } else if (rankingNim.isConfigured && validCandidates.length > 0 && !budget.canSpend(1)) {
    rankingStatusCategory = 'budget_skipped';
    nimStatusCategory = 'budget_skipped';
    nimErrorType = nimErrorType || 'budget_exhausted';
    fallbackReason = fallbackReason || 'NIM ranking was skipped because the request budget was exhausted.';
  } else if (!rankingNim.isConfigured) {
    rankingStatusCategory = 'unconfigured';
    nimErrorType = nimErrorType || 'unconfigured';
  }
  stageTimingsMs.nimRanking = Date.now() - nimRankStarted;

  results = deduplicateDiscoveredTitles(results).slice(0, 16);

  // Clear stale error/fallback flags if both NIM stages succeeded
  if (analysisStageSuccess && rankingStageSuccess) {
    fallbackReason = undefined;
    nimErrorType = undefined;
    nimStatusCategory = 'ok';
  }
  if (!rankingStageSuccess) {
    if (!fallbackReason) {
      fallbackReason =
        validCandidates.length === 0
          ? 'No candidates passed validation for NIM ranking.'
          : 'NIM ranking was skipped because the request budget was exhausted.';
    }
    activeProvider = 'deterministic-metadata-fallback';
  }
  const fallbackUsed = !nim.isConfigured || !analysisStageSuccess || !rankingStageSuccess;
  stageTimingsMs.totalRequestMs = Date.now() - requestStartedAt;

  const verifiedCount = results.filter((r) => r.verifiedBySources).length;
  const discoveryLeadCount = results.length - verifiedCount;
  const pipelineCounts: PipelineStageCounts = {
    rawRetrieved: totalRawRetrieved,
    dedupedUnique: totalDedupedUnique,
    excludedByWorkspaceOrFilter: exclusionCounts.otherExcluded,
    hardConstraintViolations: exclusionCounts.hardConstraintViolations,
    validationRejected: exclusionCounts.validationRejected,
    passedValidation: validCandidates.length,
    submittedToNim: submittedToNimCount,
    verifiedCount,
    discoveryLeadCount,
  };

  const serperStatus = allStatuses.find((s) => s.provider === 'Serper Web Search');
  const diagnostics: AiDiagnostics = {
    configuredModel: nim.modelName,
    activeProvider,
    nimConfigured: nim.isConfigured,
    nimStatusCategory,
    nimLatencyMs,
    serperConfigured: runtimeCfg.serper.configured,
    serperStatusCategory: serperStatus?.statusCategory || (runtimeCfg.serper.configured ? 'not_run' : 'unconfigured'),
    serperLatencyMs: serperStatus?.latencyMs,
    analysisStageSuccess,
    rankingStageSuccess,
    analysisStatusCategory,
    rankingStatusCategory: rankingStageSuccess ? 'ok' : (rankingStatusCategory || analysisStatusCategory),
    configSource: runtimeCfg.nim.source,
    fallbackUsed,
    fallbackReason,
    nimErrorType,
    toolsInvoked,
    stageTimingsMs,
    nimRoleAttempts,
    exclusionCounts,
    pipelineCounts,
    rubricVersion: REELMARK_RUBRIC_VERSION,
  };

  const resolvedRefs = references.filter((r) => r.resolved);
  const unresolvedRefs = references.filter((r) => !r.resolved);
  const unresolvedNote = unresolvedRefs.length
    ? ` Could not verify ${unresolvedRefs.map((r) => `“${r.requestedTitle}” (${r.unresolvedReason || 'no verified catalog record'})`).join(', ')}; results rely only on resolved references.`
    : '';
  const modifierNote = modifiers.length ? ` Applied modifiers: ${modifiers.join(', ')}.` : '';
  const refSummary = references.length
    ? references
        .map((r) => `${r.resolvedTitle} (${r.mediaType.replace(/_/g, ' ')})`)
        .join(' & ')
    : extraction.message;

  const baseEditorialNote =
    references.length === 0
      ? `${extraction.message}${
          results.length > 0
            ? ` Surfaced ${results.length} exploratory candidates matching "${effectiveFilters.category}".`
            : ' No grounded recommendations matched without a valid reference.'
        }`
      : results.length === 0
        ? `Resolved ${refSummary}, but ${
            totalRawRetrieved === 0
              ? 'no catalog candidates were returned for those references'
              : validCandidates.length === 0
                ? `retrieved candidates did not pass "${effectiveFilters.category}", validation, or active exclusions`
                : 'no candidate met Ms. Carter\'s App minimum evidence thresholds'
          }.${modifierNote}${unresolvedNote}`
        : fallbackUsed
          ? `Resolved ${refSummary}. Shared traits: ${profile.sharedPremiseTraits.slice(0, 2).join('; ')}.${modifierNote} Ranked via deterministic evidence scoring (${fallbackReason}).${unresolvedNote}`
          : `Analyzed ${refSummary} via ${analysisNim.modelName}. Shared DNA: ${profile.sharedPremiseTraits.slice(0, 2).join('; ')}.${modifierNote}${unresolvedNote}`;

  const editorialNote =
    results.length > 0 && verifiedCount === 0
      ? `${baseEditorialNote} Note: 0 recommendations met full multi-source and constraint verification, so ${discoveryLeadCount} unverified discovery ${discoveryLeadCount === 1 ? 'lead is' : 'leads are'} listed separately.`
      : baseEditorialNote;

  // Deduplicate status entries cleanly while retaining the richest record per provider
  const uniqueStatuses = Array.from(
    new Map(allStatuses.map((s) => [`${s.provider}:${s.statusCategory || s.status}`, s])).values(),
  );

  return {
    runId: crypto.randomUUID(),
    mode: 'similar_to',
    query: payload.query,
    interpretedIntent: intent,
    aiProviderUsed: activeProvider,
    fallbackUsed,
    fallbackReason,
    diagnostics,
    similarityProfile: profile,
    sourcesConsulted: uniqueStatuses,
    results,
    editorialNote,
    createdAt: new Date().toISOString(),
  };
}
