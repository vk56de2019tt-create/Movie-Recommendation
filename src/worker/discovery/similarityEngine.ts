import type {
  AiDiagnostics,
  DiscoveredTitle,
  DiscoveryFilters,
  DiscoveryResponse,
  InterpretedIntent,
  ResolvedReferenceWork,
  SimilarityProfile,
  SourceProviderStatus,
  TemporaryOverrides,
} from '../../shared/types';
import {RequestBudget, type WorkerEnv} from '../env';
import {NimClient, type NimToolDefinition} from '../nim';
import {
  classifyMediaType,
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
import {mergeRawCandidates, normalizeTitleKey, type RawCandidate} from '../sources/types';
import {WebSearchAdapter} from '../sources/webSearchAdapter';
import {
  checkCandidateExcluded,
  computeEvidenceScore,
  deterministicInterpretPrompt,
  deterministicScoreAndFormat,
  loadWorkspaceDiscoveryContext,
  type WorkspaceDiscoveryContext,
} from './contextBuilder';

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

/**
 * Extracts individual reference titles from natural-language prompts.
 * Never passes an entire sentence like "Something similar to Reacher and Tracker" as a single lookup title.
 */
export function extractReferenceTitles(rawQuery: string): string[] {
  let cleaned = rawQuery.trim();
  if (!cleaned) return [];

  // Remove qualifier clauses like ", but more mature" or "without romance"
  cleaned = cleaned
    .replace(/,?\s+\b(but|except|without|with less|more mature|darker|lighter|under \d+.*)\b.*$/i, '')
    .trim();

  // Strip common lead-in phrases
  cleaned = cleaned
    .replace(
      /^(?:find\s+me\s+|show\s+me\s+|i\s+want\s+|looking\s+for\s+)?(?:something|anything|shows?|series|movies?|films?|anime|cartoons?|documentaries)?\s*(?:similar\s+to|like|in\s+the\s+vein\s+of|reminiscent\s+of|comparable\s+to)\s+/i,
      '',
    )
    .trim();

  // Split on commas, semicolons, "+", "&", " and ", " or "
  const parts = cleaned
    .split(/\s*(?:,|;|&|\+|\band\b|\bor\b)\s*/i)
    .map((p) => p.replace(/^["'“”]+|["'“”]+$/g, '').trim())
    .filter((p) => p.length >= 2 && p.length <= 70);

  return [...new Set(parts)].slice(0, 5);
}

function scoreReferenceMatch(candidate: RawCandidate, requestedTitle: string): number {
  const req = requestedTitle.toLowerCase().trim();
  const cand = candidate.title.toLowerCase().trim();
  const desc = (candidate.description || '').toLowerCase();

  // Reject disambiguations, lists, and franchises as reference anchors
  if (
    /\(disambiguation\)|^list of\b|^category:/i.test(candidate.title) ||
    /\bdisambiguation\b|\bmedia franchise\b|\bmay refer to\b/i.test(desc)
  ) {
    return -100;
  }

  let score = 0;
  if (cand === req) score += 60;
  else if (cand.startsWith(req) || req.startsWith(cand)) score += 30;
  else if (cand.includes(req)) score += 15;
  else return -20;

  if (candidate.categoryHint && candidate.categoryHint !== 'unknown') score += 15;
  if (candidate.genres.length > 0) score += 10;
  if (candidate.description.length > 40) score += 10;
  if (candidate.sources.some((s) => s.source === 'TVMaze' || s.source === 'TMDB' || s.source === 'Jikan (MAL)')) {
    score += 12;
  }
  return score;
}

export async function resolveReferenceWorks(
  titles: string[],
  env: WorkerEnv,
  budget: RequestBudget,
  adapters: SimilaritySourceAdapters,
): Promise<{references: ResolvedReferenceWork[]; statuses: SourceProviderStatus[]}> {
  const statuses: SourceProviderStatus[] = [];
  const references: ResolvedReferenceWork[] = [];

  const resolvedPerTitle = await Promise.all(
    titles.map(async (title) => {
      const [tvRes, wikiRes, wdRes, tmdbRes] = await Promise.all([
        adapters.searchTVMaze(title, env, budget, 4),
        adapters.searchWikipedia(title, 'unknown', env, budget, 4),
        adapters.searchWikidata(title, 'unknown', env, budget, 4),
        adapters.searchOptionalTmdb(title, env, budget, 3),
      ]);
      statuses.push(tvRes.status, wikiRes.status, wdRes.status, tmdbRes.status);

      const pool = mergeRawCandidates([
        ...tvRes.candidates,
        ...wikiRes.candidates,
        ...wdRes.candidates,
        ...tmdbRes.candidates,
      ]);

      let best: RawCandidate | null = null;
      let bestScore = -999;
      for (const cand of pool) {
        const s = scoreReferenceMatch(cand, title);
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
          resolved: false,
        } satisfies ResolvedReferenceWork;
      }

      // Enrich Wikipedia synopsis if description is short or mediaType is unknown
      let synopsis = best.description;
      let mediaType = classifyMediaType(best.title, best.description, best.categoryHint);
      if ((synopsis.length < 140 || mediaType === 'unknown') && budget.canSpend(1)) {
        const wikiSrc = best.sources.find((s) => s.source === 'Wikipedia');
        const lookup = wikiSrc?.title || best.title;
        const summary = await adapters.investigateWikipediaPage(lookup, env, budget);
        if (summary?.extract) {
          synopsis = summary.extract;
          mediaType = classifyMediaType(best.title, summary.extract, mediaType);
        }
      }

      return {
        requestedTitle: title,
        resolvedTitle: best.title,
        mediaType,
        year: best.year ?? null,
        genres: best.genres,
        creators: best.creators ?? null,
        synopsis: synopsis.slice(0, 600),
        sourceName: best.sources[0]?.source || 'Catalog',
        sourceUrl: best.sources[0]?.url || '',
        resolved: true,
      } satisfies ResolvedReferenceWork;
    }),
  );

  references.push(...resolvedPerTitle);
  return {references, statuses};
}

const PREMISE_CUES: Array<{pattern: RegExp; trait: string; archetype?: string; structure?: string; queryHint: string}> = [
  {
    pattern: /\b(drifter|wanderer|nomad|roaming|travels?\s+across|hitchhik|lone|former\s+military|ex-military|veteran|mercenary)\b/i,
    trait: 'itinerant lone-wolf problem solver',
    archetype: 'lone investigator veteran',
    queryHint: 'ex-military investigator',
  },
  {
    pattern: /\b(reward|bounty|missing\s+person|tracker|private\s+investigator|detective|investigat|solve|sleuth)\b/i,
    trait: 'investigative tracking and deductive problem-solving',
    archetype: 'private detective tracker',
    structure: 'case-of-the-week mystery with serialized backdrop',
    queryHint: 'private investigator detective',
  },
  {
    pattern: /\b(conspiracy|corrupt|small\s+town|cover-up|criminal\s+network|cartel)\b/i,
    trait: 'uncovering local corruption and larger conspiracies',
    structure: 'serialized conspiracy arc',
    queryHint: 'crime conspiracy thriller',
  },
  {
    pattern: /\b(action|combat|fight|survival|brutal|tactical|vigilante|justice)\b/i,
    trait: 'grounded tactical action and vigilante justice',
    queryHint: 'vigilante action thriller',
  },
  {
    pattern: /\b(supernatural|cryptid|anomaly|paranormal|folklore|woods|cabin|mystery)\b/i,
    trait: 'uncanny small-town mystery and hidden lore',
    structure: 'episodic mystery clues building toward overarching mythos',
    queryHint: 'small town mystery',
  },
  {
    pattern: /\b(sibling|partner|duo|found\s+family|ensemble|handlers)\b/i,
    trait: 'tightly drawn partner or reluctant ally dynamic',
    queryHint: 'partner mystery thriller',
  },
];

export function deterministicBuildSimilarityProfile(
  references: ResolvedReferenceWork[],
  query: string,
  filters: DiscoveryFilters,
): SimilarityProfile {
  const combinedText = `${query} ${references.map((r) => `${r.resolvedTitle} ${r.genres.join(' ')} ${r.synopsis}`).join(' ')}`;
  const sharedGenres = [
    ...new Set(
      references
        .flatMap((r) => r.genres)
        .map((g) => g.trim())
        .filter(Boolean),
    ),
  ];

  // Infer genres from synopses if structured genres were sparse
  const fallbackGenres = ['Action', 'Crime', 'Mystery', 'Thriller', 'Drama', 'Suspense', 'Adventure', 'Sci-Fi', 'Animation']
    .filter((g) => new RegExp(`\\b${g}\\b`, 'i').test(combinedText));
  const finalGenres = [...new Set([...sharedGenres, ...fallbackGenres])].slice(0, 6);

  const premiseTraits: string[] = [];
  const archetypes: string[] = [];
  const structures: string[] = [];
  const queryHints: string[] = [];

  for (const cue of PREMISE_CUES) {
    if (cue.pattern.test(combinedText)) {
      premiseTraits.push(cue.trait);
      if (cue.archetype) archetypes.push(cue.archetype);
      if (cue.structure) structures.push(cue.structure);
      queryHints.push(cue.queryHint);
    }
  }

  if (premiseTraits.length === 0) {
    premiseTraits.push(`${finalGenres.slice(0, 2).join(' / ') || 'character-driven'} storytelling`);
  }

  const targetSuffix =
    filters.category === 'movies'
      ? 'film'
      : filters.category === 'television_series'
        ? 'television series'
        : filters.category !== 'everything' && filters.category !== 'other'
          ? filters.category.replace(/_/g, ' ')
          : '';

  const refNames = references.map((r) => r.resolvedTitle).filter(Boolean);
  const genrePhrase = finalGenres.slice(0, 2).join(' ');

  const searchAngles: SimilarityProfile['searchAngles'] = [
    {
      angle: 'premise',
      query: `${queryHints[0] || genrePhrase || 'crime mystery'} ${targetSuffix}`.trim(),
      rationale: 'Targets shared central premise and investigative hook.',
    },
    {
      angle: 'protagonist',
      query: `${archetypes[0] || 'detective investigator'} ${targetSuffix}`.trim(),
      rationale: 'Targets protagonists with comparable agency and competence.',
    },
    {
      angle: 'genre',
      query: `${genrePhrase || 'action crime'} ${targetSuffix || 'thriller'}`.trim(),
      rationale: 'Targets overlapping genre and subgenre alignment.',
    },
    {
      angle: 'comparisons',
      query: `${refNames.length ? `${targetSuffix || 'shows'} like ${refNames.join(' and ')}` : query}`.trim(),
      rationale: 'Captures works frequently compared by viewers and critics via web search.',
    },
    {
      angle: 'obscure',
      query: `${queryHints[1] || genrePhrase || 'crime mystery'} ${targetSuffix || 'series'}`.trim(),
      rationale: 'Surfaces overlooked international, indie, or under-seen titles.',
    },
  ];

  return {
    references,
    sharedGenres: finalGenres,
    sharedPremiseTraits: [...new Set(premiseTraits)],
    protagonistArchetypes: [...new Set(archetypes)],
    characterDynamics: ['competent protagonist navigating local resistance and reluctant allies'],
    writingStyle: ['grounded procedural clarity', 'brisk investigative momentum'],
    themes: finalGenres.map((g) => g.toLowerCase()),
    atmosphere: ['tense', 'investigative', 'grounded'],
    pacing: 'steady investigative build with decisive action beats',
    storyStructure: structures.length ? [...new Set(structures)] : ['episodic cases linked by serialized character thread'],
    visualStyle: ['naturalistic location framing'],
    searchAngles,
    analysisSource: 'deterministic_metadata_analysis',
  };
}

/**
 * Extracts quoted or Title-Cased watchable title mentions from comparison snippets
 * so web comparison results feed concrete candidate lookups rather than raw blog URLs.
 */
export function extractCandidateMentionsFromSnippets(
  items: Array<{title: string; snippet: string}>,
  excludeTitles: string[],
): string[] {
  const excludedSet = new Set(excludeTitles.map((t) => t.toLowerCase().trim()));
  const mentions = new Set<string>();
  const stopTitles = new Set([
    'Amazon Prime',
    'Prime Video',
    'Netflix',
    'Hulu',
    'CBS',
    'HBO',
    'YouTube',
    'Wikipedia',
    'Reddit',
    'The Best',
    'Top Ten',
    'New York',
    'United States',
    'Lee Child',
    'Alan Ritchson',
    'Justin Hartley',
  ]);

  for (const item of items) {
    const text = `${item.title}. ${item.snippet}`;
    // Match capitalized multi-word titles or quoted titles
    const quoted = text.match(/["“']([A-Z][A-Za-z0-9:'\-\s]{2,36})["”']/g) || [];
    for (const q of quoted) {
      const clean = q.replace(/["“”']/g, '').trim();
      if (!excludedSet.has(clean.toLowerCase()) && !stopTitles.has(clean)) {
        mentions.add(clean);
      }
    }

    const titleCaseMatches = text.match(/\b([A-Z][a-zA-Z0-9']+(?:\s+(?:of|the|and|in|on|to|at|for|[A-Z][a-zA-Z0-9']+)){1,3})\b/g) || [];
    for (const m of titleCaseMatches) {
      const clean = m.trim();
      if (
        clean.length >= 4 &&
        clean.length <= 40 &&
        !excludedSet.has(clean.toLowerCase()) &&
        !stopTitles.has(clean) &&
        !/^(Shows Like|Movies Like|If You|Best Shows|Watch Next|Television Series|Film Series)/i.test(clean)
      ) {
        mentions.add(clean);
      }
    }
  }
  return Array.from(mentions).slice(0, 6);
}

function inferRequestedCategoryFromQuery(query: string, explicitCategory: string): string {
  if (explicitCategory && explicitCategory !== 'everything') {
    return explicitCategory;
  }
  const lower = query.trim().toLowerCase();
  if (/^(?:find\s+me\s+|show\s+me\s+|looking\s+for\s+)?(?:movies?|films?|feature\s+films?)\s+(?:similar\s+to|like|in\s+the\s+vein\s+of)\b/i.test(lower)) {
    return 'movies';
  }
  if (/^(?:find\s+me\s+|show\s+me\s+|looking\s+for\s+)?(?:tv\s+shows?|shows?|television\s+series|series)\s+(?:similar\s+to|like|in\s+the\s+vein\s+of)\b/i.test(lower)) {
    return 'television_series';
  }
  if (/^(?:find\s+me\s+|show\s+me\s+|looking\s+for\s+)?(?:documentaries|docs)\s+(?:similar\s+to|like)\b/i.test(lower)) {
    return 'documentaries';
  }
  if (/^(?:find\s+me\s+|show\s+me\s+|looking\s+for\s+)?(?:anime)\s+(?:similar\s+to|like)\b/i.test(lower)) {
    return 'anime';
  }
  return explicitCategory || 'everything';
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
  const budget = new RequestBudget(36, 4);
  const nim = new NimClient(env);
  const overrides = payload.overrides || {};
  const effectiveCategory = inferRequestedCategoryFromQuery(payload.query, payload.filters.category);
  const effectiveFilters: DiscoveryFilters =
    effectiveCategory !== payload.filters.category
      ? {...payload.filters, category: effectiveCategory}
      : payload.filters;
  const ctx = await loadWorkspaceDiscoveryContext(env.DB, workspaceId, overrides);
  const allStatuses: SourceProviderStatus[] = [];
  const toolsInvoked: string[] = [];

  // 1. Extract & independently resolve ALL reference titles
  const extractedTitles = extractReferenceTitles(payload.query);
  const refTitles = extractedTitles.length > 0 ? extractedTitles : [payload.query.trim()];
  const {references, statuses: refStatuses} = await resolveReferenceWorks(refTitles, env, budget, adapters);
  allStatuses.push(...refStatuses);

  // 2. Build similarity profile (using Nemotron 3 Omni tool-calling agent when configured, else deterministic fallback)
  let profile = deterministicBuildSimilarityProfile(references, payload.query, effectiveFilters);
  let fallbackReason: string | undefined;
  let nimErrorType: string | undefined;
  let activeProvider = 'deterministic-metadata-fallback';
  let aiSuggestedTitles: Array<{title: string; reason: string; premiseFit?: string; characterFit?: string}> = [];

  if (!nim.isConfigured) {
    fallbackReason = 'NVIDIA_NIM_API_KEY is not configured in Worker secrets.';
    nimErrorType = 'unconfigured';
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

    const systemPrompt = `You are Reelmark's Similar-To Intelligence Analyst powered by NVIDIA Nemotron.
Given resolved metadata for one or more reference works, derive WHY a viewer likes them together and plan multi-angle searches across structured catalogs and web search.
You have tools to verify titles and run comparison searches. Use tools if helpful, then return ONLY valid JSON:
{
  "sharedGenres": string[],
  "sharedPremiseTraits": string[],
  "protagonistArchetypes": string[],
  "characterDynamics": string[],
  "writingStyle": string[],
  "themes": string[],
  "atmosphere": string[],
  "pacing": string,
  "storyStructure": string[],
  "visualStyle": string[],
  "searchAngles": [
    { "angle": "premise"|"protagonist"|"structure"|"genre"|"dynamics"|"comparisons"|"obscure", "query": string, "rationale": string }
  ],
  "candidateSuggestions": [
    { "title": string, "reason": string, "premiseFit": string, "characterFit": string }
  ]
}
CRITICAL RULES:
- Target media category requested by user: "${effectiveFilters.category}" (if "movies", suggest and search for MOVIES even if references are TV series!).
- NEVER suggest franchises, disambiguation pages, or the reference titles themselves.
- Keep searchAngles concise (3–6 words per query) suitable for TVMaze, Wikipedia, and Web Search.`;

    const userPrompt = `User Query: ${payload.query}
Requested Target Category: ${effectiveFilters.category}${effectiveFilters.customCategoryDetail ? ` (${effectiveFilters.customCategoryDetail})` : ''}
Resolved Reference Works:
${JSON.stringify(references, null, 2)}
Hard Exclusions: ${ctx.exclusions.map((e) => e.value).join(', ') || 'none'}
Taste Profile Positives: ${ctx.positiveSignals.slice(0, 6).map((s) => `${s.dimension}:${s.value}`).join(', ') || 'none'}`;

    let nimRes = await nim.completeWithTools<{
      sharedGenres?: string[];
      sharedPremiseTraits?: string[];
      protagonistArchetypes?: string[];
      characterDynamics?: string[];
      writingStyle?: string[];
      themes?: string[];
      atmosphere?: string[];
      pacing?: string;
      storyStructure?: string[];
      visualStyle?: string[];
      searchAngles?: SimilarityProfile['searchAngles'];
      candidateSuggestions?: Array<{title: string; reason: string; premiseFit?: string; characterFit?: string}>;
    }>(
      systemPrompt,
      userPrompt,
      tools,
      async (toolName, args) => {
        const q = String(args.query || '').trim();
        if (!q) return {results: []};
        if (toolName === 'search_tv_catalog') {
          const r = await adapters.searchTVMaze(q, env, budget, 5);
          allStatuses.push(r.status);
          return r.candidates.map((c) => ({title: c.title, year: c.year, category: c.categoryHint, genres: c.genres, desc: c.description.slice(0, 180)}));
        }
        if (toolName === 'search_wikipedia_catalog') {
          const r = await adapters.searchWikipedia(q, 'unknown', env, budget, 5);
          allStatuses.push(r.status);
          return r.candidates.map((c) => ({title: c.title, year: c.year, category: c.categoryHint, desc: c.description.slice(0, 180)}));
        }
        if (toolName === 'search_web_comparisons') {
          const r = await adapters.webSearchRaw(q, env, budget);
          allStatuses.push(...r.statuses);
          return r.items.slice(0, 5).map((i) => ({title: i.title, snippet: i.snippet.slice(0, 200), url: i.url}));
        }
        return {error: 'Unknown tool'};
      },
      budget,
      {maxRounds: 1, maxTokens: 2600, timeoutMs: 16000},
    );

    // If tool-augmented reasoning timed out on the upstream NIM endpoint, fall back to direct structured JSON analysis
    if (!nimRes.ok && nimRes.errorType === 'timeout' && budget.canSpend(1)) {
      nimRes = await nim.completeJson(
        systemPrompt.replace('You have tools to verify titles and run comparison searches. Use tools if helpful, then return ONLY valid JSON:', 'Return ONLY valid JSON:'),
        userPrompt,
        budget,
        {maxTokens: 2048, timeoutMs: 22000, temperature: 0.2},
      );
    }

    if (nimRes.toolsInvoked?.length) {
      toolsInvoked.push(...nimRes.toolsInvoked);
    }

    if (nimRes.ok && nimRes.data) {
      activeProvider = nimRes.providerLabel;
      profile = {
        references,
        sharedGenres: nimRes.data.sharedGenres?.length ? nimRes.data.sharedGenres : profile.sharedGenres,
        sharedPremiseTraits: nimRes.data.sharedPremiseTraits?.length
          ? nimRes.data.sharedPremiseTraits
          : profile.sharedPremiseTraits,
        protagonistArchetypes: nimRes.data.protagonistArchetypes?.length
          ? nimRes.data.protagonistArchetypes
          : profile.protagonistArchetypes,
        characterDynamics: nimRes.data.characterDynamics?.length
          ? nimRes.data.characterDynamics
          : profile.characterDynamics,
        writingStyle: nimRes.data.writingStyle?.length ? nimRes.data.writingStyle : profile.writingStyle,
        themes: nimRes.data.themes?.length ? nimRes.data.themes : profile.themes,
        atmosphere: nimRes.data.atmosphere?.length ? nimRes.data.atmosphere : profile.atmosphere,
        pacing: nimRes.data.pacing || profile.pacing,
        storyStructure: nimRes.data.storyStructure?.length ? nimRes.data.storyStructure : profile.storyStructure,
        visualStyle: nimRes.data.visualStyle?.length ? nimRes.data.visualStyle : profile.visualStyle,
        searchAngles: nimRes.data.searchAngles?.length ? nimRes.data.searchAngles.slice(0, 6) : profile.searchAngles,
        analysisSource: toolsInvoked.length > 0 ? 'nim_tool_agent' : 'nim_analysis',
      };
      aiSuggestedTitles = (nimRes.data.candidateSuggestions || []).slice(0, 8);
    } else {
      fallbackReason = nimRes.errorMessage || 'NVIDIA NIM analysis did not return valid structured output.';
      nimErrorType = nimRes.errorType || 'invalid_response';
    }
  }

  // 3. Multi-angle candidate discovery across catalogs + mandatory WebSearchAdapter
  const anglePremise = profile.searchAngles.find((a) => a.angle === 'premise')?.query || profile.searchAngles[0]?.query || payload.query;
  const angleProtagonist = profile.searchAngles.find((a) => a.angle === 'protagonist')?.query || profile.searchAngles[1]?.query || anglePremise;
  const angleComparisons =
    profile.searchAngles.find((a) => a.angle === 'comparisons')?.query ||
    `${effectiveFilters.category === 'movies' ? 'movies' : 'shows'} similar to ${refTitles.join(' and ')}`;
  const angleObscure = profile.searchAngles.find((a) => a.angle === 'obscure')?.query || `${profile.sharedGenres.slice(0, 2).join(' ')} obscure`;

  const allowTv =
    effectiveFilters.category === 'everything' ||
    effectiveFilters.category === 'television_series' ||
    effectiveFilters.category === 'miniseries' ||
    effectiveFilters.category === 'animated_series';

  const [wikiPremise, wikiProt, wdPremise, tvRes, tmdbRes, webRawRes] = await Promise.all([
    adapters.searchWikipedia(anglePremise, effectiveFilters.category, env, budget, 6),
    angleProtagonist !== anglePremise
      ? adapters.searchWikipedia(angleProtagonist, effectiveFilters.category, env, budget, 5)
      : Promise.resolve({candidates: [], status: {provider: 'Wikipedia', category: 'structured_catalog' as const, status: 'empty' as const, resultCount: 0}}),
    adapters.searchWikidata(anglePremise, effectiveFilters.category, env, budget, 5),
    allowTv
      ? adapters.searchTVMaze(anglePremise, env, budget, 6)
      : Promise.resolve({candidates: [], status: {provider: 'TVMaze', category: 'structured_catalog' as const, status: 'empty' as const, resultCount: 0}}),
    adapters.searchOptionalTmdb(anglePremise, env, budget, 5),
    adapters.webSearchRaw(angleComparisons, env, budget),
  ]);

  allStatuses.push(wikiPremise.status, wikiProt.status, wdPremise.status, tvRes.status, tmdbRes.status, ...webRawRes.statuses);

  // Extract concrete title mentions from WebSearchAdapter comparison snippets AND verify AI-suggested titles against catalogs
  const webMentionedTitles = extractCandidateMentionsFromSnippets(webRawRes.items, refTitles);
  const titlesToVerify = [
    ...aiSuggestedTitles.map((s) => s.title),
    ...webMentionedTitles,
  ]
    .filter((t, idx, arr) => t && arr.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === idx)
    .slice(0, 6);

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

  // TVMaze searches by show title/keyword; run concise thematic keywords when phrase search yields few hits
  if (allowTv && tvRes.candidates.length < 3 && budget.canSpend(2)) {
    const tvSeeds = [
      ...profile.protagonistArchetypes.flatMap((a) => a.split(/\s+/)),
      ...profile.sharedPremiseTraits.flatMap((t) => t.split(/\s+/)),
    ]
      .filter((w) => /^(detective|investigator|marshal|tracker|equalizer|vigilante|hunter|agent|bosch|justified)$/i.test(w))
      .slice(0, 2);
    const seedWords = tvSeeds.length ? tvSeeds : ['detective', 'investigator'];
    const extraTv = await Promise.all(seedWords.map((w) => adapters.searchTVMaze(w, env, budget, 5)));
    for (const r of extraTv) {
      allStatuses.push(r.status);
      verifiedLookupPool.push(...r.candidates);
    }
  }

  // Optional archival/obscure search only when appropriate & strictly validated
  if (effectiveFilters.popularity === 'obscure_deep_cut' || /obscure|archival|classic|1970|1960/i.test(payload.query)) {
    const iaRes = await adapters.searchInternetArchive(angleObscure, effectiveFilters.category, env, budget, 4);
    allStatuses.push(iaRes.status);
    verifiedLookupPool.push(...iaRes.candidates);
  }

  const rawMerged = mergeRawCandidates([
    ...verifiedLookupPool,
    ...tvRes.candidates,
    ...wikiPremise.candidates,
    ...wikiProt.candidates,
    ...wdPremise.candidates,
    ...tmdbRes.candidates,
  ]);

  // Deduplicate exact-title entries where one record has a year and another has year=null
  const titleDeduped: RawCandidate[] = [];
  const seenBaseTitles = new Map<string, number>();
  for (const cand of rawMerged) {
    const baseKey = cand.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const existingIdx = seenBaseTitles.get(baseKey);
    if (existingIdx !== undefined) {
      const prev = titleDeduped[existingIdx];
      if (!prev.year || !cand.year || prev.year === cand.year) {
        const merged = mergeRawCandidates([{...prev, year: prev.year ?? cand.year}, {...cand, year: prev.year ?? cand.year}]);
        titleDeduped[existingIdx] = merged[0];
        continue;
      }
    }
    seenBaseTitles.set(baseKey, titleDeduped.length);
    titleDeduped.push(cand);
  }

  // Investigate top unknown-category or ambiguous-lead Wikipedia candidates so Movies vs TV Series vs Person bio is accurately resolved
  const enrichedPool: RawCandidate[] = [];
  for (const cand of titleDeduped) {
    let next = cand;
    const needsLeadCheck =
      next.categoryHint === 'unknown' ||
      !/\b(?:film|movie|television|series|documentary|miniseries|animated)\b/i.test(next.description.slice(0, 120));
    if (
      needsLeadCheck &&
      enrichedPool.length < 12 &&
      budget.canSpend(1) &&
      next.sources.some((s) => s.source === 'Wikipedia')
    ) {
      const wikiSrc = next.sources.find((s) => s.source === 'Wikipedia');
      const sum = await adapters.investigateWikipediaPage(wikiSrc?.title || next.title, env, budget);
      if (sum?.extract) {
        next = {
          ...next,
          description: sum.extract.length > next.description.length ? sum.extract : next.description,
          categoryHint: classifyMediaType(next.title, sum.extract, 'unknown'),
          posterUrl: next.posterUrl || sum.image || null,
        };
      }
    }
    enrichedPool.push(next);
  }

  // 4. Filter exclusions and validate candidates strictly
  const anchorTitleList = [
    ...refTitles,
    ...references.filter((r) => r.resolved).map((r) => r.resolvedTitle),
  ];
  const intent: InterpretedIntent = {
    ...deterministicInterpretPrompt(payload.query, effectiveFilters.category, effectiveFilters, overrides),
    genres: profile.sharedGenres,
    themes: profile.sharedPremiseTraits.flatMap((t) => t.split(/\s+/)).filter((w) => w.length > 3),
    narrativeStyle: profile.storyStructure,
    characterArchetypes: profile.protagonistArchetypes,
    moods: profile.atmosphere,
    anchorTitles: [...new Set(anchorTitleList)],
    searchQueries: profile.searchAngles.map((a) => a.query),
  };

  const allowFranchises = /\b(franchise|cinematic universe)\b/i.test(payload.query);
  const queryCueTerms = [
    ...profile.sharedGenres,
    ...profile.sharedPremiseTraits.flatMap((s) => s.split(/\s+/)),
    ...profile.protagonistArchetypes.flatMap((s) => s.split(/\s+/)),
    ...profile.atmosphere,
  ].filter((t) => t.length >= 3);

  const validCandidates = enrichedPool.filter((c) => {
    if (checkCandidateExcluded(c, ctx, effectiveFilters, intent.avoid, anchorTitleList) !== null) {
      return false;
    }
    const val = validateWatchableCandidate(c, {
      allowFranchises,
      requestedCategory: effectiveFilters.category,
      anchorTitles: anchorTitleList,
      queryTerms: queryCueTerms,
    });
    if (!val.valid) return false;
    if (val.classifiedCategory === 'unknown' && c.sources.every((s) => s.source === 'Wikipedia' || s.source === 'Wikipedia Summary')) {
      return false;
    }
    if (!matchesRequestedCategory(val.classifiedCategory, effectiveFilters.category)) return false;
    return true;
  });

  // 5. Compute transparent evidence scores & optionally enrich rationales with Nemotron
  const similarityCues = {
    premiseTerms: profile.sharedPremiseTraits.flatMap((s) => s.split(/[^a-zA-Z0-9]+/)).filter((w) => w.length >= 3),
    genres: profile.sharedGenres,
    narrativeTerms: profile.storyStructure.flatMap((s) => s.split(/[^a-zA-Z0-9]+/)).filter((w) => w.length >= 3),
    characterTerms: profile.protagonistArchetypes.flatMap((s) => s.split(/[^a-zA-Z0-9]+/)).filter((w) => w.length >= 3),
    moodTerms: profile.atmosphere,
    anchorTitles: anchorTitleList,
  };

  let results: DiscoveredTitle[] = deterministicScoreAndFormat(
    validCandidates,
    payload.query,
    intent,
    ctx,
    effectiveFilters,
    'balanced',
    8,
    similarityCues,
  );

  // Merge AI semantic evaluation when NIM succeeded & budget allows
  const suggestionMap = new Map(aiSuggestedTitles.map((s) => [s.title.toLowerCase(), s]));
  if (nim.isConfigured && !fallbackReason && validCandidates.length > 0 && budget.canSpend(1)) {
    const compact = validCandidates.slice(0, 8).map((c, idx) => ({
      index: idx,
      title: c.title,
      year: c.year,
      category: classifyMediaType(c.title, c.description, c.categoryHint),
      genres: c.genres,
      sources: c.sources.map((s) => s.source),
      description: c.description.slice(0, 180),
    }));

    const rankRes = await nim.completeJson<{
      editorialNote?: string;
      picks?: Array<{
        index: number;
        premiseSimilarity?: number;
        genreAlignment?: number;
        narrativeSimilarity?: number;
        characterSimilarity?: number;
        moodAtmosphere?: number;
        rationale?: string;
        fitFactors?: string[];
      }>;
    }>(
      `Evaluate ONLY the provided verified candidates against the Similarity Profile for "${refTitles.join(' & ')}".
NEVER invent titles or URLs. Score each dimension honestly based ONLY on evidence in the candidate description:
- premiseSimilarity (0..25)
- genreAlignment (0..20)
- narrativeSimilarity (0..20)
- characterSimilarity (0..15)
- moodAtmosphere (0..15)
Return ONLY valid JSON:
{
  "editorialNote": string,
  "picks": [
    {
      "index": number,
      "premiseSimilarity": number,
      "genreAlignment": number,
      "narrativeSimilarity": number,
      "characterSimilarity": number,
      "moodAtmosphere": number,
      "rationale": string,
      "fitFactors": string[]
    }
  ]
}`,
      `Similarity Profile: ${JSON.stringify({
        sharedGenres: profile.sharedGenres,
        sharedPremiseTraits: profile.sharedPremiseTraits,
        protagonistArchetypes: profile.protagonistArchetypes,
        pacing: profile.pacing,
        storyStructure: profile.storyStructure,
      })}
Target Category: ${effectiveFilters.category}
Candidates: ${JSON.stringify(compact)}`,
      budget,
      {temperature: 0.25, maxTokens: 4096, timeoutMs: 32000},
    );

    if (rankRes.ok && rankRes.data?.picks?.length) {
      const seen = new Set<number>();
      const aiResults: DiscoveredTitle[] = [];
      for (const pick of rankRes.data.picks) {
        if (typeof pick.index !== 'number' || pick.index < 0 || pick.index >= compact.length || seen.has(pick.index)) {
          continue;
        }
        seen.add(pick.index);
        const raw = validCandidates[pick.index];
        const cat = classifyMediaType(raw.title, raw.description, raw.categoryHint);
        const detBreak = computeEvidenceScore(raw, payload.query, intent, ctx, effectiveFilters, 'balanced', similarityCues);

        const premiseSimilarity = Math.max(0, Math.min(25, Math.round(pick.premiseSimilarity ?? detBreak.premiseSimilarity)));
        const genreAlignment = Math.max(0, Math.min(20, Math.round(pick.genreAlignment ?? detBreak.genreAlignment)));
        const narrativeSimilarity = Math.max(0, Math.min(20, Math.round(pick.narrativeSimilarity ?? detBreak.narrativeSimilarity)));
        const characterSimilarity = Math.max(0, Math.min(15, Math.round(pick.characterSimilarity ?? detBreak.characterSimilarity)));
        const moodAtmosphere = Math.max(0, Math.min(15, Math.round(pick.moodAtmosphere ?? detBreak.moodAtmosphere)));
        const total = Math.max(
          0,
          Math.min(98, premiseSimilarity + genreAlignment + narrativeSimilarity + characterSimilarity + moodAtmosphere + detBreak.userPreferences),
        );
        const evCount = [premiseSimilarity > 0, genreAlignment > 0, narrativeSimilarity > 0, characterSimilarity > 0, moodAtmosphere > 0].filter(Boolean).length;
        const confidence: DiscoveredTitle['confidence'] =
          total >= 60 && evCount >= 3 ? 'high' : total >= 34 && evCount >= 2 ? 'medium' : total >= 18 ? 'low' : 'insufficient';
        if (confidence === 'insufficient') continue;

        aiResults.push({
          itemKey: normalizeTitleKey(raw.title, raw.year),
          title: raw.title,
          category: cat,
          year: raw.year ?? null,
          runtimeMinutes: raw.runtimeMinutes ?? null,
          country: raw.country ?? null,
          language: raw.language ?? null,
          creators: raw.creators ?? null,
          format: raw.format || 'unknown',
          genres: raw.genres,
          moods: profile.atmosphere.slice(0, 3),
          themes: profile.themes.slice(0, 3),
          summary: raw.description,
          rationale: pick.rationale || suggestionMap.get(raw.title.toLowerCase())?.reason || 'Aligned on premise and character archetype.',
          fitFactors: pick.fitFactors?.slice(0, 4) || ['Verified multi-angle similarity match'],
          obscurityLabel: raw.popularityHint === 'mainstream' ? 'Mainstream' : 'Cult / Indie',
          posterUrl: raw.posterUrl ?? null,
          sources: raw.sources,
          matchScore: total,
          confidence,
          scoreBreakdown: {
            premiseSimilarity,
            genreAlignment,
            narrativeSimilarity,
            characterSimilarity,
            moodAtmosphere,
            userPreferences: detBreak.userPreferences,
            confidence,
            evidenceCount: evCount,
          },
          verifiedBySources: true,
        });
      }
      if (aiResults.length > 0) {
        aiResults.sort((a, b) => b.matchScore - a.matchScore);
        results = aiResults.slice(0, 8);
      } else {
        fallbackReason = 'NIM ranking returned no verifiable candidates above minimum evidence threshold.';
        nimErrorType = 'invalid_response';
        activeProvider = 'deterministic-metadata-fallback';
      }
    } else if (!rankRes.ok) {
      fallbackReason = rankRes.errorMessage || 'NIM ranking failed; used deterministic evidence scoring.';
      nimErrorType = rankRes.errorType || 'invalid_response';
      activeProvider = 'deterministic-metadata-fallback';
    }
  } else if (results.length > 0 && aiSuggestedTitles.length > 0) {
    results = results.map((r) => {
      const sug = suggestionMap.get(r.title.toLowerCase());
      return sug ? {...r, rationale: sug.reason} : r;
    });
  }

  const fallbackUsed = Boolean(fallbackReason);
  const diagnostics: AiDiagnostics = {
    configuredModel: nim.modelName,
    activeProvider,
    nimConfigured: nim.isConfigured,
    fallbackUsed,
    fallbackReason,
    nimErrorType,
    toolsInvoked,
  };

  const refSummary = references
    .map((r) => `${r.resolvedTitle} (${r.mediaType.replace(/_/g, ' ')})`)
    .join(' & ');

  const editorialNote =
    results.length === 0
      ? `Resolved ${refSummary}, but found insufficient verified candidates matching "${effectiveFilters.category}" and active exclusions.`
      : fallbackUsed
        ? `Resolved ${refSummary}. Shared traits: ${profile.sharedPremiseTraits.slice(0, 2).join('; ')}. Ranked via deterministic evidence scoring (${fallbackReason}).`
        : `Analyzed ${refSummary} via ${nim.modelName}. Shared DNA: ${profile.sharedPremiseTraits.slice(0, 2).join('; ')}.`;

  // Deduplicate status entries cleanly
  const uniqueStatuses = Array.from(
    new Map(allStatuses.map((s) => [`${s.provider}:${s.status}`, s])).values(),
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
