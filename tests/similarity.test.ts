import assert from 'node:assert/strict';
import test from 'node:test';
import type {D1Database, KVNamespace} from '@cloudflare/workers-types';
import type {SourceProviderStatus} from '../src/shared/types.ts';
import {
  computeEvidenceScore,
  constrainModelScoresToEvidence,
  deterministicInterpretPrompt,
  deterministicScoreAndFormat,
  evidenceFitFactors,
  evidenceRationale,
  sumMatchScoreBreakdown,
  type WorkspaceDiscoveryContext,
} from '../src/worker/discovery/contextBuilder.ts';
import {
  deterministicBuildSimilarityProfile,
  executeSimilarToDiscovery,
  extractReferenceTitles,
  inferRequestedCategoryFromQuery,
  resolveMediaConstraint,
  resolveReferenceWorks,
  type SimilaritySourceAdapters,
} from '../src/worker/discovery/similarityEngine.ts';
import {startDeepResearch} from '../src/worker/discovery/deepResearch.ts';
import {executeDiscoveryMode, type DiscoveryPipelineAdapters, type DiscoverySourceAdapters} from '../src/worker/discovery/modes.ts';
import {RequestBudget, type WorkerEnv} from '../src/worker/env.ts';
import {
  classifyMediaType,
  isCrediblyVerifiedBySources,
  isListicleOrArticleTitle,
  matchesRequestedCategory,
  validateWatchableCandidate,
} from '../src/worker/sources/candidateValidator.ts';
import type {RawCandidate} from '../src/worker/sources/types.ts';
import {WebSearchAdapter} from '../src/worker/sources/webSearchAdapter.ts';
import {partitionDiscoveryResults} from '../src/shared/discoveryResults.ts';

interface MockDbOptions {
  tasteSignals?: Array<{dimension: string; value: string; weight: number}>;
  exclusions?: Array<{kind: string; value: string; normalized_value: string}>;
  libraryItems?: Array<{
    item_key: string;
    title: string;
    watched: number;
    sentiment: string | null;
    is_hidden: number;
    is_favorite: number;
    rating: number | null;
  }>;
}

function createMockD1(opts: MockDbOptions = {}): D1Database {
  const createStatement = (sql: string) => {
    const query = sql.toLowerCase();
    const stmt = {
      bind(..._args: unknown[]) {
        return stmt;
      },
      async all<T>() {
        if (query.includes('from taste_signals')) {
          return {results: (opts.tasteSignals || []) as T[], success: true, meta: {}};
        }
        if (query.includes('from exclusions')) {
          return {results: (opts.exclusions || []) as T[], success: true, meta: {}};
        }
        if (query.includes('from library_items')) {
          return {results: (opts.libraryItems || []) as T[], success: true, meta: {}};
        }
        return {results: [] as T[], success: true, meta: {}};
      },
      async first<T>() {
        return null as T | null;
      },
      async run() {
        return {success: true, meta: {}};
      },
      async raw() {
        return [];
      },
    };
    return stmt;
  };

  return {
    prepare: (sql: string) => createStatement(sql),
    async batch() {
      return [];
    },
    async exec() {
      return {count: 0, duration: 0};
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

function createMockEnv(overrides: Partial<WorkerEnv> = {}, dbOpts: MockDbOptions = {}): WorkerEnv {
  return {
    DB: createMockD1(dbOpts),
    CACHE_KV: {} as KVNamespace,
    NVIDIA_NIM_MODEL: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
    NVIDIA_NIM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    ...overrides,
  };
}

function makeRawCandidate(partial: Partial<RawCandidate> & {title: string}): RawCandidate {
  const title = partial.title;
  return {
    normalizedKey: `${title.toLowerCase()}|${partial.year ?? 'unknown'}`,
    title,
    categoryHint: partial.categoryHint ?? 'television_series',
    year: partial.year ?? 2020,
    runtimeMinutes: partial.runtimeMinutes ?? null,
    country: partial.country ?? 'US',
    language: partial.language ?? 'English',
    creators: partial.creators ?? null,
    format: partial.format ?? 'live_action',
    genres: partial.genres ?? ['Action', 'Crime', 'Drama'],
    moods: partial.moods ?? ['tense', 'grounded'],
    themes: partial.themes ?? ['investigation'],
    popularityHint: partial.popularityHint ?? 'cult_indie',
    description:
      partial.description ??
      'An experienced investigator solves cases across small towns while uncovering local corruption.',
    posterUrl: partial.posterUrl ?? null,
    sources: partial.sources ?? [
      {
        source: 'TVMaze',
        url: `https://www.tvmaze.com/shows/123/${encodeURIComponent(title.toLowerCase())}`,
        title,
        verified: true,
      },
    ],
  };
}

const REFERENCE_REACHER = makeRawCandidate({
  title: 'Reacher',
  year: 2022,
  categoryHint: 'television_series',
  genres: ['Action', 'Crime', 'Drama'],
  creators: 'Nick Santora',
  description:
    'Jack Reacher, a veteran former military policeman and lone drifter, travels across small towns solving brutal conspiracies with tactical precision.',
});

const REFERENCE_TRACKER = makeRawCandidate({
  title: 'Tracker',
  year: 2024,
  categoryHint: 'television_series',
  genres: ['Action', 'Crime', 'Drama', 'Mystery'],
  creators: 'Ben H. Winters',
  description:
    'Colter Shaw is a lone-wolf survivalist and reward seeker who travels across the country using tracking skills to solve missing person cases and small town mysteries.',
});

const CANDIDATE_BOSCH = makeRawCandidate({
  title: 'Bosch',
  year: 2014,
  categoryHint: 'television_series',
  genres: ['Crime', 'Drama', 'Mystery'],
  creators: 'Eric Overmyer',
  description:
    'LAPD homicide detective Harry Bosch, an ex-military veteran and relentless lone investigator, pursues complex missing person and murder conspiracies.',
});

const CANDIDATE_JUSTIFIED = makeRawCandidate({
  title: 'Justified',
  year: 2010,
  categoryHint: 'television_series',
  genres: ['Crime', 'Drama', 'Action'],
  creators: 'Graham Yost',
  description:
    'Deputy U.S. Marshal Raylan Givens enforces frontier justice in small town Kentucky against criminal networks and corrupt power brokers.',
});

const CANDIDATE_EQUALIZER_MOVIE = makeRawCandidate({
  title: 'The Equalizer',
  year: 2014,
  categoryHint: 'movies',
  genres: ['Action', 'Crime', 'Thriller'],
  creators: 'Antoine Fuqua',
  description:
    'A former black-ops veteran turned lone vigilante uses methodical tactical investigation and combat skills to protect outsiders against violent criminals in this 2014 action thriller film.',
  sources: [
    {
      source: 'Wikipedia',
      url: 'https://en.wikipedia.org/wiki/The_Equalizer_(film)',
      title: 'The Equalizer (film)',
      verified: true,
    },
  ],
});

const CANDIDATE_JACK_REACHER_MOVIE = makeRawCandidate({
  title: 'Jack Reacher',
  year: 2012,
  categoryHint: 'movies',
  genres: ['Action', 'Crime', 'Mystery', 'Thriller'],
  creators: 'Christopher McQuarrie',
  description:
    'A former military police investigator and drifter uncovers a lethal criminal conspiracy in this 2012 action thriller feature film directed by Christopher McQuarrie.',
  sources: [
    {
      source: 'Wikipedia',
      url: 'https://en.wikipedia.org/wiki/Jack_Reacher_(film)',
      title: 'Jack Reacher (film)',
      verified: true,
    },
  ],
});

function createControlledAdapters(
  opts: {
    extraTvCandidates?: RawCandidate[];
    extraWikiCandidates?: RawCandidate[];
    extraReferenceCandidates?: RawCandidate[];
    extraIaCandidates?: RawCandidate[];
    returnAllWikiCandidates?: boolean;
    includeStandardCatalogs?: boolean;
    webItems?: Array<{title: string; snippet: string; url: string; provider: string}>;
    onWebSearch?: (q: string) => void;
  } = {},
): SimilaritySourceAdapters {
  const includeStandardCatalogs = opts.includeStandardCatalogs !== false;
  const tvCatalog = [
    ...(includeStandardCatalogs ? [REFERENCE_REACHER, REFERENCE_TRACKER, CANDIDATE_BOSCH, CANDIDATE_JUSTIFIED] : []),
    ...(opts.extraTvCandidates || []),
  ];
  const wikiCatalog = [
    ...(includeStandardCatalogs ? [CANDIDATE_EQUALIZER_MOVIE, CANDIDATE_JACK_REACHER_MOVIE, CANDIDATE_BOSCH] : []),
    ...(opts.extraWikiCandidates || []),
    ...(opts.extraReferenceCandidates || []),
  ];

  return {
    async searchTVMaze(query) {
      const q = query.toLowerCase();
      const hits = tvCatalog.filter((c) => {
        const blob = `${c.title} ${c.description} ${c.genres.join(' ')}`.toLowerCase();
        return q.split(/\s+/).some((w) => w.length >= 3 && blob.includes(w));
      });
      return {
        candidates: hits,
        status: {provider: 'TVMaze', category: 'structured_catalog', status: hits.length ? 'ok' : 'empty', resultCount: hits.length},
      };
    },
    async searchWikipedia(query) {
      const q = query.toLowerCase();
      const hits = opts.returnAllWikiCandidates ? wikiCatalog : wikiCatalog.filter((c) => {
        const blob = `${c.title} ${c.description} ${c.genres.join(' ')}`.toLowerCase();
        return q.split(/\s+/).some((w) => w.length >= 3 && blob.includes(w));
      });
      return {
        candidates: hits,
        status: {provider: 'Wikipedia', category: 'structured_catalog', status: hits.length ? 'ok' : 'empty', resultCount: hits.length},
      };
    },
    async investigateWikipediaPage(title) {
      const found = wikiCatalog.find((c) => c.title.toLowerCase() === title.toLowerCase());
      return found
        ? {extract: found.description, url: found.sources[0]?.url || 'https://en.wikipedia.org/wiki/' + encodeURIComponent(title)}
        : null;
    },
    async searchWikidata() {
      return {
        candidates: [],
        status: {provider: 'Wikidata', category: 'structured_catalog', status: 'empty', resultCount: 0},
      };
    },
    async searchJikan() {
      return {
        candidates: [],
        status: {provider: 'Jikan (MAL)', category: 'structured_catalog', status: 'empty', resultCount: 0},
      };
    },
    async searchInternetArchive() {
      const hits = opts.extraIaCandidates || [];
      return {
        candidates: hits,
        status: {
          provider: 'Internet Archive',
          category: 'structured_catalog',
          status: hits.length ? 'ok' : 'empty',
          resultCount: hits.length,
        },
      };
    },
    async searchOptionalTmdb() {
      return {
        candidates: [],
        status: {provider: 'TMDB (Optional)', category: 'optional_api', status: 'unconfigured', resultCount: 0},
      };
    },
    async webSearchRaw(query) {
      opts.onWebSearch?.(query);
      const items = opts.webItems || [
        {
          title: '10 Shows Like Reacher and Tracker',
          snippet: 'Viewers who enjoy Reacher and Tracker also love "Bosch" and "Justified" for lone-wolf investigators.',
          url: 'https://example.com/shows-like-reacher',
          provider: 'Web Search',
        },
      ];
      return {
        items,
        statuses: [{provider: 'Web Search', category: 'web_search', status: items.length ? 'ok' : 'empty', resultCount: items.length}],
      };
    },
    async webSearchCandidates() {
      return {
        candidates: [],
        statuses: [{provider: 'Web Search', category: 'web_search', status: 'empty', resultCount: 0}],
      };
    },
  };
}

function createControlledDiscoverySources(candidates: RawCandidate[]): DiscoverySourceAdapters {
  const fromSource = (name: string) => candidates.filter((candidate) =>
    candidate.sources.some((source) => source.source === name),
  );
  const status = (
    provider: string,
    category: SourceProviderStatus['category'],
    candidatesForProvider: RawCandidate[],
  ): SourceProviderStatus => ({
    provider,
    category,
    status: candidatesForProvider.length ? 'ok' : 'empty',
    statusCategory: candidatesForProvider.length ? 'ok' : 'zero_results',
    resultCount: candidatesForProvider.length,
  });

  return {
    async searchInternetArchive() {
      const results = fromSource('Internet Archive');
      return {candidates: results, status: status('Internet Archive', 'structured_catalog', results)};
    },
    async searchJikan() {
      const results = fromSource('Jikan / MyAnimeList');
      return {candidates: results, status: status('Jikan (MAL)', 'structured_catalog', results)};
    },
    async searchOptionalTmdb() {
      const results = fromSource('TMDB');
      return {candidates: results, status: status('TMDB (Optional)', 'optional_api', results)};
    },
    async searchOptionalYouTube() {
      const results = fromSource('YouTube');
      return {candidates: results, status: status('YouTube Data API (Optional)', 'optional_api', results)};
    },
    async searchTVMaze() {
      const results = fromSource('TVMaze');
      return {candidates: results, status: status('TVMaze', 'structured_catalog', results)};
    },
    async searchWikidata() {
      const results = fromSource('Wikidata');
      return {candidates: results, status: status('Wikidata', 'structured_catalog', results)};
    },
    async searchWikipedia() {
      const results = fromSource('Wikipedia');
      return {candidates: results, status: status('Wikipedia', 'structured_catalog', results)};
    },
    async investigateWikipediaPage() {
      return null;
    },
    async searchWeb() {
      const results = fromSource('Web Search');
      return {
        candidates: results,
        statuses: [status('Serper Web Search', 'web_search', results)],
      };
    },
  };
}

function createNimMockFetch(): typeof fetch {
  return async (_input, init) => {
    const request = JSON.parse(String(init?.body || '{}')) as {
      messages?: Array<{content?: string}>;
    };
    const prompt = request.messages?.[1]?.content || '';
    let response: unknown;

    if (prompt.startsWith('Mode:')) {
      const query = prompt.match(/^Query: (.*)$/m)?.[1] || '';
      const category = prompt.match(/^Category: ([^\n]*)$/m)?.[1]?.split(' ')[0] || 'everything';
      response = deterministicInterpretPrompt(query, category, {category}, {});
    } else {
      const marker = prompt.lastIndexOf('Candidates: ');
      const candidateJson = marker >= 0 ? prompt.slice(marker + 'Candidates: '.length).trim() : '[]';
      const candidateList = JSON.parse(candidateJson) as Array<{index: number}>;
      const picks = candidateList.map(({index}) => ({
        index,
        premiseSimilarity: 25,
        genreAlignment: 20,
        narrativeSimilarity: 20,
        characterSimilarity: 15,
        moodAtmosphere: 15,
      }));
      response = {picks: [...picks, ...(picks[0] ? [picks[0]] : [])]};
    }

    return new Response(
      JSON.stringify({choices: [{message: {role: 'assistant', content: JSON.stringify(response)}}]}),
      {status: 200, headers: {'Content-Type': 'application/json'}},
    );
  };
}

function makeCatalogCandidate(
  title: string,
  category: string,
  description: string,
  genres: string[],
  provider: 'TVMaze' | 'TMDB' | 'Jikan / MyAnimeList',
  year = 2020,
): RawCandidate {
  const url = provider === 'TVMaze'
    ? `https://www.tvmaze.com/shows/123/${encodeURIComponent(title.toLowerCase())}`
    : provider === 'TMDB'
      ? `https://www.themoviedb.org/movie/123`
      : `https://myanimelist.net/anime/123/${encodeURIComponent(title.toLowerCase())}`;
  const raw = makeRawCandidate({
    title,
    year,
    categoryHint: category,
    genres,
    description,
    themes: [],
    moods: [],
    sources: [{source: provider, url, title, verified: true}],
  });
  const wikiDuplicate = makeRawCandidate({
    title,
    year,
    categoryHint: category,
    genres,
    description,
    themes: [],
    moods: [],
    sources: [{
      source: 'Wikipedia',
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
      title,
      verified: true,
    }],
  });
  return {...raw, sources: [...raw.sources, ...wikiDuplicate.sources]};
}

test('1. Reference title extraction splits multiple entities from natural-language prompts', () => {
  assert.deepEqual(extractReferenceTitles('Reacher and Tracker'), ['Reacher', 'Tracker']);
  assert.deepEqual(extractReferenceTitles('Something similar to Reacher and Tracker'), ['Reacher', 'Tracker']);
  assert.deepEqual(extractReferenceTitles('Movies similar to Reacher & Tracker'), ['Reacher', 'Tracker']);
  assert.deepEqual(extractReferenceTitles('Bosch, The Equalizer, and Justified, but darker'), [
    'Bosch',
    'The Equalizer',
    'Justified',
  ]);
});

test('2. Independent reference resolution resolves Reacher and Tracker while skipping disambiguation pages', async () => {
  const env = createMockEnv();
  const budget = new RequestBudget(20, 4);
  const disambig = makeRawCandidate({
    title: 'Reacher (disambiguation)',
    categoryHint: 'unknown',
    description: 'Reacher may refer to several topics.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Reacher_(disambiguation)', verified: true}],
  });
  const adapters = createControlledAdapters({extraWikiCandidates: [disambig]});

  const {references} = await resolveReferenceWorks(['Reacher', 'Tracker'], env, budget, adapters);
  assert.equal(references.length, 2);
  assert.equal(references[0].resolved, true);
  assert.equal(references[0].resolvedTitle, 'Reacher');
  assert.equal(references[0].mediaType, 'television_series');
  assert.equal(references[1].resolved, true);
  assert.equal(references[1].resolvedTitle, 'Tracker');
  assert.equal(references[1].mediaType, 'television_series');
});

test('3. Multi-reference similarity profile derives shared traits and triggers multi-angle WebSearchAdapter', async () => {
  const env = createMockEnv();
  const webQueries: string[] = [];
  const adapters = createControlledAdapters({
    onWebSearch: (q) => webQueries.push(q),
  });

  const profile = deterministicBuildSimilarityProfile(
    [
      {
        requestedTitle: 'Reacher',
        resolvedTitle: 'Reacher',
        mediaType: 'television_series',
        year: 2022,
        genres: ['Action', 'Crime', 'Drama'],
        synopsis: REFERENCE_REACHER.description,
        sourceName: 'TVMaze',
        sourceUrl: 'https://www.tvmaze.com/shows/1',
        resolved: true,
      },
      {
        requestedTitle: 'Tracker',
        resolvedTitle: 'Tracker',
        mediaType: 'television_series',
        year: 2024,
        genres: ['Action', 'Crime', 'Drama', 'Mystery'],
        synopsis: REFERENCE_TRACKER.description,
        sourceName: 'TVMaze',
        sourceUrl: 'https://www.tvmaze.com/shows/2',
        resolved: true,
      },
    ],
    'Reacher and Tracker',
    {category: 'everything'},
  );

  assert.ok(profile.sharedGenres.includes('Crime'));
  assert.ok(profile.sharedPremiseTraits.length >= 2);
  assert.ok(profile.protagonistArchetypes.length >= 1);
  assert.ok(profile.searchAngles.some((a) => a.angle === 'comparisons'));
  assert.ok(profile.searchAngles.some((a) => a.angle === 'premise'));

  await executeSimilarToDiscovery(
    env,
    'ws-test',
    {query: 'Reacher and Tracker', filters: {category: 'everything'}},
    adapters,
  );
  assert.ok(webQueries.length >= 1, 'WebSearchAdapter must be invoked during Similar To discovery');
});

test('4. Similar television series returned for Reacher and Tracker without repeating reference titles', async () => {
  const env = createMockEnv();
  const adapters = createControlledAdapters();

  const response = await executeSimilarToDiscovery(
    env,
    'ws-test',
    {query: 'Reacher and Tracker', filters: {category: 'television_series'}},
    adapters,
  );

  const titles = response.results.map((r) => r.title);
  assert.ok(titles.includes('Bosch'));
  assert.ok(titles.includes('Justified'));
  assert.ok(!titles.includes('Reacher'));
  assert.ok(!titles.includes('Tracker'));
  for (const r of response.results) {
    assert.equal(r.category, 'television_series');
  }
});

test('5. Cross-medium request returns Movies when references are TV series (both filter and natural language)', async () => {
  const env = createMockEnv();
  const adapters = createControlledAdapters();

  const byFilter = await executeSimilarToDiscovery(
    env,
    'ws-test',
    {query: 'Reacher and Tracker', filters: {category: 'movies'}},
    adapters,
  );
  assert.ok(byFilter.results.length >= 1);
  for (const r of byFilter.results) {
    assert.equal(matchesRequestedCategory(r.category, 'movies'), true);
    assert.notEqual(r.category, 'television_series');
  }

  const byPrompt = await executeSimilarToDiscovery(
    env,
    'ws-test',
    {query: 'Movies similar to Reacher and Tracker', filters: {category: 'everything'}},
    adapters,
  );
  assert.ok(byPrompt.results.some((r) => r.title === 'The Equalizer' || r.title === 'Jack Reacher'));
  for (const r of byPrompt.results) {
    assert.equal(matchesRequestedCategory(r.category, 'movies'), true);
  }
});

test('6. Unknown media types remain unknown and never default to movies', () => {
  assert.equal(classifyMediaType('Ambiguous Entry', 'A project about tracking things in general.'), 'unknown');
  assert.equal(classifyMediaType('Trackers Digest', 'An encyclopedic topic without format evidence.', 'unknown'), 'unknown');
  assert.equal(matchesRequestedCategory('unknown', 'movies'), false);
  assert.equal(matchesRequestedCategory('unknown', 'everything'), true);
});

test('7. Franchise, encyclopedia concept, disambiguation, listicle, and search URL candidates are rejected', () => {
  const badCandidates: RawCandidate[] = [
    makeRawCandidate({
      title: 'Film series',
      categoryHint: 'unknown',
      description: 'A film series is a collection of related feature films.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Film_series', verified: true}],
    }),
    makeRawCandidate({
      title: 'Jack Reacher (franchise)',
      categoryHint: 'unknown',
      description: 'Jack Reacher is a media franchise based on the book series by Lee Child.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Jack_Reacher_(franchise)', verified: true}],
    }),
    makeRawCandidate({
      title: 'Tracker (disambiguation)',
      categoryHint: 'unknown',
      description: 'Tracker may refer to:',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Tracker_(disambiguation)', verified: true}],
    }),
    makeRawCandidate({
      title: '10 Best Shows Like Reacher',
      categoryHint: 'unknown',
      description: 'Here are the best shows to watch next.',
      sources: [{source: 'Web Search', url: 'https://example.com/list', verified: false}],
    }),
    makeRawCandidate({
      title: 'Search Results for Reacher',
      categoryHint: 'movies',
      description: 'Google search results for crime thriller movies.',
      sources: [{source: 'Web Search', url: 'https://www.google.com/search?q=reacher', verified: false}],
    }),
    makeRawCandidate({
      title: 'Colleen Clinkenbeard',
      categoryHint: 'anime',
      description: 'Colleen Clinkenbeard is an American voice actress and ADR director who voices characters in anime.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Colleen_Clinkenbeard', verified: true}],
    }),
  ];

  for (const cand of badCandidates) {
    const val = validateWatchableCandidate(cand, {
      allowFranchises: false,
      requestedCategory: 'everything',
      anchorTitles: ['Reacher', 'Tracker'],
      queryTerms: ['crime', 'thriller'],
    });
    assert.equal(val.valid, false, `Expected "${cand.title}" to be rejected`);
  }
});

test('8. Unrelated Internet Archive records are rejected', () => {
  const unrelatedArchive = makeRawCandidate({
    title: '1954 Agriculture Machinery Training Reel',
    categoryHint: 'unknown',
    genres: [],
    description: 'Instructional farm equipment reel from 1954.',
    sources: [{source: 'Internet Archive', url: 'https://archive.org/details/farm-reel-1954', verified: true}],
  });

  const val = validateWatchableCandidate(unrelatedArchive, {
    requestedCategory: 'everything',
    queryTerms: ['crime', 'investigator', 'thriller'],
  });
  assert.equal(val.valid, false);
});

test('9. Zero-baseline scoring excludes zero-evidence candidates (no 52% floor) and computes transparent breakdown', () => {
  const ctx: WorkspaceDiscoveryContext = {
    workspaceId: 'ws-test',
    positiveSignals: [],
    negativeSignals: [],
    exclusions: [],
    hiddenItemKeys: new Set(),
    watchedItemKeys: new Set(),
    dislikedTitles: new Set(),
    likedTitles: [],
  };
  const filters = {category: 'television_series'};
  const intent = deterministicInterpretPrompt('Reacher and Tracker', 'television_series', filters, {});

  const zeroEvidenceCandidate = makeRawCandidate({
    title: 'Completely Unrelated Gardening Show',
    genres: ['Horticulture'],
    moods: [],
    themes: [],
    description: 'Weekly tips on soil pH and planting tulips in spring.',
  });

  const zeroBreakdown = computeEvidenceScore(zeroEvidenceCandidate, 'Reacher and Tracker', intent, ctx, filters, 'balanced', {
    premiseTerms: ['drifter', 'investigator', 'conspiracy'],
    genres: ['Action', 'Crime', 'Mystery'],
  });
  assert.equal(zeroBreakdown.confidence, 'insufficient');

  const scored = deterministicScoreAndFormat(
    [zeroEvidenceCandidate, CANDIDATE_BOSCH],
    'Reacher and Tracker',
    intent,
    ctx,
    filters,
    'balanced',
    8,
    {
      premiseTerms: ['veteran', 'investigator', 'conspiracy', 'missing'],
      genres: ['Crime', 'Mystery', 'Drama'],
      characterTerms: ['detective', 'lone'],
    },
  );

  assert.equal(scored.length, 1);
  assert.equal(scored[0].title, 'Bosch');
  assert.notEqual(scored[0].matchScore, 52);
  assert.ok(scored[0].scoreBreakdown);
  assert.ok(scored[0].scoreBreakdown.premiseSimilarity > 0);
  assert.ok(scored[0].scoreBreakdown.genreAlignment > 0);
});

test('10. NIM unavailable fallback sets fallbackUsed=true with explicit fallbackReason and still returns results', async () => {
  const env = createMockEnv({NVIDIA_NIM_API_KEY: undefined});
  const adapters = createControlledAdapters();

  const res = await executeSimilarToDiscovery(
    env,
    'ws-test',
    {query: 'Reacher and Tracker', filters: {category: 'television_series'}},
    adapters,
  );

  assert.equal(res.fallbackUsed, true);
  assert.ok(res.fallbackReason && res.fallbackReason.includes('NVIDIA_NIM_API_KEY'));
  assert.equal(res.diagnostics?.nimConfigured, false);
  assert.equal(res.diagnostics?.nimErrorType, 'unconfigured');
  assert.ok(res.results.length >= 1);
});

test('11. NIM invalid-response triggers clean fallback AND NIM tool-calling agent works when mock returns tool_calls + JSON', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Part A: Invalid JSON response from NIM -> clean fallback with explicit error reason
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({choices: [{message: {content: 'NOT VALID JSON OUTPUT'}}]}), {
        status: 200,
        headers: {'Content-Type': 'application/json'},
      })) as typeof fetch;

    const env = createMockEnv({NVIDIA_NIM_API_KEY: 'test-key-placeholder'});
    const adapters = createControlledAdapters();
    const invalidRes = await executeSimilarToDiscovery(
      env,
      'ws-test',
      {query: 'Reacher and Tracker', filters: {category: 'television_series'}},
      adapters,
    );

    assert.equal(invalidRes.fallbackUsed, true);
    assert.equal(invalidRes.diagnostics?.nimErrorType, 'invalid_response');
    assert.ok(invalidRes.results.length >= 1);

    // Part B: Tool-calling Nemotron response -> toolsInvoked recorded and fallbackUsed=false
    let callCount = 0;
    globalThis.fetch = (async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: {name: 'search_tv_catalog', arguments: JSON.stringify({query: 'Bosch'})},
                    },
                    {
                      id: 'call_2',
                      type: 'function',
                      function: {name: 'search_web_comparisons', arguments: JSON.stringify({query: 'shows like Reacher and Tracker'})},
                    },
                  ],
                },
              },
            ],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }
      if (callCount === 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    sharedGenres: ['Crime', 'Action', 'Mystery'],
                    sharedPremiseTraits: ['lone-wolf investigator uncovering local conspiracies'],
                    protagonistArchetypes: ['former military or detective outsider'],
                    searchAngles: [{angle: 'premise', query: 'lone detective conspiracy series', rationale: 'Matches shared core'}],
                    candidateSuggestions: [{title: 'Bosch', reason: 'Ex-military lone detective solving deep conspiracies.'}],
                  }),
                },
              },
            ],
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  editorialNote: 'Nemotron curated matches for Reacher and Tracker.',
                  picks: [
                    {
                      index: 0,
                      premiseSimilarity: 22,
                      genreAlignment: 18,
                      narrativeSimilarity: 16,
                      characterSimilarity: 13,
                      moodAtmosphere: 12,
                      rationale: 'Shares relentless ex-military investigator DNA.',
                      fitFactors: ['Ex-military protagonist', 'Conspiracy investigation'],
                    },
                  ],
                }),
              },
            },
          ],
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      );
    }) as typeof fetch;

    const nimOkRes = await executeSimilarToDiscovery(
      env,
      'ws-test',
      {query: 'Reacher and Tracker', filters: {category: 'television_series'}},
      adapters,
    );

    assert.equal(nimOkRes.fallbackUsed, false);
    assert.deepEqual(nimOkRes.diagnostics?.toolsInvoked, ['search_tv_catalog', 'search_web_comparisons']);
    assert.equal(nimOkRes.similarityProfile?.analysisSource, 'nim_tool_agent');
    assert.equal(nimOkRes.results.length, 1, 'Do not mix deterministic results into NIM-ranked output');
    assert.notEqual(nimOkRes.results[0].rationale, 'Shares relentless ex-military investigator DNA.');
    assert.match(nimOkRes.results[0].rationale, /Retrieved evidence:/);
    assert.ok(!nimOkRes.results[0].fitFactors.some((factor) => /ex-military protagonist/i.test(factor)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('12. Exclusion rules filter out excluded titles, creators, franchises, and topics', async () => {
  const env = createMockEnv(
    {},
    {
      exclusions: [
        {kind: 'title', value: 'Bosch', normalized_value: 'bosch'},
        {kind: 'topic', value: 'Kentucky', normalized_value: 'kentucky'},
      ],
    },
  );
  const adapters = createControlledAdapters();

  const res = await executeSimilarToDiscovery(
    env,
    'ws-test',
    {query: 'Reacher and Tracker', filters: {category: 'television_series'}},
    adapters,
  );

  const titles = res.results.map((r) => r.title);
  assert.ok(!titles.includes('Bosch'));
  assert.ok(!titles.includes('Justified'));
});

test('13. Regression: original Reacher + Tracker failure mode (Film series, franchise, disambiguation, archive clip, 52% floor) is prevented', async () => {
  const env = createMockEnv();
  const pollutedWiki = [
    makeRawCandidate({
      title: 'Film series',
      categoryHint: 'unknown',
      description: 'A film series is a collection of related feature films in succession.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Film_series', verified: true}],
    }),
    makeRawCandidate({
      title: 'Jack Reacher (franchise)',
      categoryHint: 'unknown',
      description: 'Media franchise centered around Lee Child crime novels.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Jack_Reacher_(franchise)', verified: true}],
    }),
    makeRawCandidate({
      title: 'Tracker (disambiguation)',
      categoryHint: 'unknown',
      description: 'Tracker may refer to GPS tracking or a TV series.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Tracker_(disambiguation)', verified: true}],
    }),
  ];
  const pollutedArchive = [
    makeRawCandidate({
      title: 'Old Commercial Reel #412',
      categoryHint: 'unknown',
      genres: [],
      description: 'Vintage broadcast commercial reel from 1968.',
      sources: [{source: 'Internet Archive', url: 'https://archive.org/details/comm-412', verified: true}],
    }),
  ];

  const adapters = createControlledAdapters({
    extraWikiCandidates: pollutedWiki,
    extraIaCandidates: pollutedArchive,
  });

  const res = await executeSimilarToDiscovery(
    env,
    'ws-test',
    {query: 'Something similar to Reacher and Tracker', filters: {category: 'everything'}},
    adapters,
  );

  const titles = res.results.map((r) => r.title);
  assert.ok(!titles.includes('Film series'));
  assert.ok(!titles.includes('Jack Reacher (franchise)'));
  assert.ok(!titles.includes('Tracker (disambiguation)'));
  assert.ok(!titles.includes('Old Commercial Reel #412'));
  assert.ok(titles.includes('Bosch') || titles.includes('Justified'));

  // Ensure every score comes from evidence breakdown rather than an identical 52% fallback artifact
  for (const r of res.results) {
    assert.ok(r.scoreBreakdown, `Result "${r.title}" must carry transparent scoreBreakdown`);
    assert.notEqual(r.confidence, 'insufficient');
  }
  const uniqueScores = new Set(res.results.map((r) => r.matchScore));
  assert.ok(!(res.results.length > 1 && uniqueScores.size === 1 && uniqueScores.has(52)));
});

test('14. Twelve-query application benchmark ranks relevant candidates through mocked discovery pipelines', async () => {
  const cases: Array<{
    query: string;
    title: string;
    category: string;
    mode: 'quick_picks' | 'similar_to' | 'surprise_me';
    provider?: 'TVMaze' | 'TMDB' | 'Jikan / MyAnimeList';
    description?: string;
    genres?: string[];
    checkIntent: (intent: ReturnType<typeof deterministicInterpretPrompt>) => void;
  }> = [
    {
      query: 'superhero with girls being cool',
      title: 'Supergirl',
      category: 'everything',
      mode: 'quick_picks',
      provider: 'TVMaze',
      description: 'A superhero television series follows teenage girls who are cool and capable, with a strong female character protecting her city.',
      genres: ['Action', 'Adventure'],
      checkIntent: (intent) => {
        assert.ok(intent.themes.includes('superhero'));
        assert.ok(intent.characterArchetypes.includes('strong female character'));
      },
    },
    {
      query: 'Something similar to Reacher and Tracker',
      title: 'Bosch',
      category: 'television_series',
      mode: 'similar_to',
      checkIntent: (intent) => assert.deepEqual(extractReferenceTitles('Something similar to Reacher and Tracker'), ['Reacher', 'Tracker']),
    },
    {
      query: "funny animated shows that aren't just for little kids",
      title: 'Harley Quinn',
      category: 'animated_series',
      mode: 'quick_picks',
      provider: 'TVMaze',
      description: 'An adult animated television series with funny writing, sharp jokes, and irreverent humor.',
      genres: ['Comedy', 'Animation'],
      checkIntent: (intent) => {
        assert.ok(intent.genres.includes('Comedy'));
        assert.equal(intent.animationStyle, 'animated');
      },
    },
    {
      query: 'smart sci-fi movies with interesting concepts',
      title: 'Arrival',
      category: 'movies',
      mode: 'quick_picks',
      provider: 'TMDB',
      description: 'A smart science-fiction feature film explores interesting concepts about first contact and language.',
      genres: ['Sci-Fi', 'Drama'],
      checkIntent: (intent) => assert.ok(intent.genres.includes('Sci-Fi')),
    },
    {
      query: 'mystery shows with a strong overarching plot',
      title: 'Dark',
      category: 'television_series',
      mode: 'quick_picks',
      provider: 'TVMaze',
      description: 'A mystery television series built around a strong overarching plot, serialized secrets, and time travel.',
      genres: ['Mystery', 'Drama'],
      checkIntent: (intent) => {
        assert.ok(intent.genres.includes('Mystery'));
        assert.ok(intent.narrativeStyle.includes('serialized overarching plot'));
      },
    },
    {
      query: 'female-led action movies',
      title: 'Mad Max: Fury Road',
      category: 'movies',
      mode: 'quick_picks',
      provider: 'TMDB',
      description: 'A female-led action feature film follows a capable female character fighting for survival.',
      genres: ['Action', 'Thriller'],
      checkIntent: (intent) => {
        assert.ok(intent.genres.includes('Action'));
        assert.ok(intent.characterArchetypes.includes('strong female character'));
      },
    },
    {
      query: 'anime with an overpowered main character, but good storytelling',
      title: 'Mob Psycho 100',
      category: 'anime',
      mode: 'quick_picks',
      provider: 'Jikan / MyAnimeList',
      description: 'An anime series about an overpowered protagonist who learns empathy through thoughtful storytelling.',
      genres: ['Action', 'Comedy'],
      checkIntent: (intent) => assert.ok(intent.characterArchetypes.includes('overpowered protagonist')),
    },
    {
      query: 'documentaries about technology and the future',
      title: 'The Social Dilemma',
      category: 'documentaries',
      mode: 'quick_picks',
      provider: 'TMDB',
      description: 'This documentary film examines technology, social networks, and their effects on the future.',
      genres: ['Documentary'],
      checkIntent: (intent) => {
        assert.ok(intent.themes.includes('technology'));
        assert.ok(intent.themes.includes('future'));
      },
    },
    {
      query: 'something like Spider-Man: Into the Spider-Verse, but darker',
      title: 'The Batman',
      category: 'movies',
      mode: 'similar_to',
      checkIntent: (intent) => assert.ok(intent.moods.includes('dark')),
    },
    {
      query: 'I want something short to watch tonight',
      title: 'La Jetée',
      category: 'short_films',
      mode: 'quick_picks',
      provider: 'TMDB',
      description: 'A 28-minute French science-fiction film assembled primarily from still photographs, suitable for a short watch tonight.',
      genres: ['Science Fiction', 'Drama'],
      checkIntent: (intent) => assert.equal(intent.preferredLength, 'short'),
    },
    {
      query: 'movies, not shows, with a clever female villain',
      title: 'Gone Girl',
      category: 'movies',
      mode: 'quick_picks',
      provider: 'TMDB',
      description: 'A feature film thriller depicts a clever female villain who manipulates a public investigation.',
      genres: ['Thriller', 'Mystery'],
      checkIntent: (intent) => assert.ok(intent.characterArchetypes.includes('clever female villain')),
    },
    {
      query: 'surprise me with something genuinely unusual',
      title: 'Hausu',
      category: 'everything',
      mode: 'surprise_me',
      provider: 'TMDB',
      description: 'A genuinely unusual feature film with surreal imagery and unexpected supernatural events.',
      genres: ['Horror', 'Fantasy'],
      checkIntent: (intent) => assert.equal(intent.obscurityTarget, 'obscure_deep_cut'),
    },
  ];

  const junkPages = [
    makeRawCandidate({
      title: 'Top 10 Best Movies Like These Titles',
      categoryHint: 'movies',
      description: 'A listicle containing recommendations and reviews.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Top_10', title: 'Top 10 Best Movies Like These Titles', verified: true}],
    }),
    makeRawCandidate({
      title: 'Unrelated Director Biography',
      categoryHint: 'movies',
      description: 'An American film director known for a long filmography.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Unrelated_Director', title: 'Unrelated Director Biography', verified: true}],
    }),
    makeRawCandidate({
      title: 'Television series',
      categoryHint: 'television_series',
      description: 'A television series is a collection of episodes.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Television_series', title: 'Television series', verified: true}],
    }),
  ];

  const spiderVerseReference = makeRawCandidate({
    title: 'Spider-Man: Into the Spider-Verse',
    year: 2018,
    categoryHint: 'movies',
    genres: ['Animation', 'Action', 'Adventure'],
    description: 'An animated superhero feature film about a young hero, alternate realities, and a multiverse.',
    sources: [{
      source: 'Wikipedia',
      url: 'https://en.wikipedia.org/wiki/Spider-Man:_Into_the_Spider-Verse',
      title: 'Spider-Man: Into the Spider-Verse',
      verified: true,
    }],
  });
  const darkerSpiderCandidate = makeCatalogCandidate(
    'The Batman',
    'movies',
    'A dark superhero feature film follows a masked detective through a corrupt city and a grim murder mystery.',
    ['Action', 'Adventure', 'Crime', 'Mystery'],
    'TMDB',
    2022,
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = createNimMockFetch();

  try {
    for (const benchmarkCase of cases) {
      const fixtureCandidates = [
        ...junkPages,
        ...(benchmarkCase.provider
          ? [
              makeCatalogCandidate(
                benchmarkCase.title,
                benchmarkCase.category,
                benchmarkCase.description || '',
                benchmarkCase.genres || [],
                benchmarkCase.provider,
              ),
            ]
          : []),
        ...(benchmarkCase.query.includes('Reacher')
          ? []
          : []),
      ];

      const env = benchmarkCase.mode === 'similar_to'
        ? createMockEnv()
        : createMockEnv({
            NVIDIA_NIM_API_KEY: 'mock-nim-token',
            SERPER_API_KEY: 'mock-serper-token',
          });
      let response;
      if (benchmarkCase.query.includes('Reacher')) {
        response = await executeSimilarToDiscovery(
          env,
          'ws-test',
          {query: benchmarkCase.query, filters: {category: 'television_series'}},
          createControlledAdapters(),
        );
      } else if (benchmarkCase.query.includes('Spider-Man')) {
        response = await executeSimilarToDiscovery(
          env,
          'ws-test',
          {query: benchmarkCase.query, filters: {category: 'movies'}},
          createControlledAdapters({
            includeStandardCatalogs: false,
            returnAllWikiCandidates: true,
            extraReferenceCandidates: [spiderVerseReference],
            extraWikiCandidates: [darkerSpiderCandidate, ...junkPages],
          }),
        );
      } else {
        const mode = benchmarkCase.mode === 'surprise_me' ? 'surprise_me' : 'quick_picks';
        const sourceAdapters = createControlledDiscoverySources([...fixtureCandidates, ...fixtureCandidates]);
        const adapters: DiscoveryPipelineAdapters = {sources: sourceAdapters};
        response = await executeDiscoveryMode(
          env,
          'ws-test',
          {mode, query: benchmarkCase.query, filters: {category: 'everything'}},
          adapters,
        );
      }

      assert.equal(response.query, benchmarkCase.query);
      assert.equal(response.results.some((item) => item.title === benchmarkCase.title), true,
        `Expected relevant recommendation "${benchmarkCase.title}" for "${benchmarkCase.query}", received: ${response.results.map((item) => item.title).join(', ') || '(none)'}; references: ${response.similarityProfile?.references.map((ref) => `${ref.requestedTitle}=>${ref.resolvedTitle} (${ref.resolved})`).join(', ') || '(none)'}; sources: ${response.sourcesConsulted.map((source) => `${source.provider}:${source.resultCount}`).join(', ')}`);
      const expectedRecommendation = response.results.find((item) => item.title === benchmarkCase.title)!;
      assert.equal(expectedRecommendation.verifiedBySources, true, `Expected catalog verification for ${benchmarkCase.title}`);
      benchmarkCase.checkIntent(response.interpretedIntent);
      assert.ok(!response.results.some((item) => junkPages.some((junk) => junk.title === item.title)),
        `Non-entertainment pages leaked for "${benchmarkCase.query}"`);

      const titles = response.results.map((item) => item.title.toLowerCase());
      assert.equal(new Set(titles).size, titles.length, `Duplicate titles for "${benchmarkCase.query}"`);
      for (const result of response.results) {
        assert.ok(benchmarkCase.category === 'everything' || matchesRequestedCategory(result.category, benchmarkCase.category),
          `Category violation: ${result.title} (${result.category}) for "${benchmarkCase.query}"`);
        assert.equal(result.verifiedBySources, isCrediblyVerifiedBySources(result.title, result.category, result.sources));
        assert.ok(result.scoreBreakdown, `Missing evidence breakdown for ${result.title}`);
        const breakdown = result.scoreBreakdown;
        assert.equal(result.matchScore, sumMatchScoreBreakdown(breakdown));
        const semanticScores = [
          breakdown.premiseSimilarity,
          breakdown.genreAlignment,
          breakdown.narrativeSimilarity,
          breakdown.characterSimilarity,
          breakdown.moodAtmosphere,
        ];
        assert.equal(breakdown.evidenceCount, semanticScores.filter((score) => score > 0).length);
        const semanticTotal = semanticScores.reduce((total, score) => total + score, 0);
        const expectedConfidence = semanticTotal >= 62 && breakdown.evidenceCount >= 3
          ? 'high'
          : semanticTotal >= 36 && breakdown.evidenceCount >= 2
            ? 'medium'
            : semanticTotal >= 7 && breakdown.evidenceCount >= 1
              ? 'low'
              : 'insufficient';
        assert.equal(breakdown.confidence, expectedConfidence);
        for (const [index, score] of semanticScores.entries()) {
          if (score > 0) {
            assert.ok(
              breakdown.evidenceDetails?.some((detail) => detail.dimension === ['premise', 'genre', 'narrative', 'character', 'mood'][index]),
              `Positive score dimension ${index} has no explanation for ${result.title}`,
            );
          }
        }
        for (const detail of breakdown.evidenceDetails || []) {
          const supportingField = detail.source === 'synopsis'
            ? result.summary
            : detail.source === 'genres'
              ? result.genres.join(' ')
              : detail.source === 'themes'
                ? result.themes.join(' ')
                : result.moods.join(' ');
          const normalizeEvidenceText = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          assert.ok(
            normalizeEvidenceText(supportingField).includes(normalizeEvidenceText(detail.excerpt)),
            `Evidence excerpt is not traceable to ${detail.source} for ${result.title}`,
          );
        }
        assert.ok(!/premise alignment|genre alignment|character archetype alignment/i.test(result.rationale));
        assert.match(result.rationale, /Retrieved evidence:/);
      }

      if (benchmarkCase.mode === 'similar_to') {
        const referenceTitles = benchmarkCase.query.includes('Reacher')
          ? ['Reacher', 'Tracker']
          : ['Spider-Man: Into the Spider-Verse'];
        for (const reference of referenceTitles) {
          assert.ok(!titles.includes(reference.toLowerCase()), `Repeated Similar To reference ${reference}`);
        }
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Explicit media constraints narrow compatible filters and stop conflicting discovery modes', async () => {
  assert.deepEqual(resolveMediaConstraint('movies, not shows', 'everything').category, 'movies');
  assert.deepEqual(resolveMediaConstraint('anime with an overpowered hero', 'animated_series').category, 'anime');
  assert.deepEqual(resolveMediaConstraint('movies about science', 'documentaries').category, 'documentaries');

  const conflict = resolveMediaConstraint('movies, not shows, with a clever female villain', 'television_series');
  assert.equal(conflict.category, 'television_series');
  assert.match(conflict.conflict?.message || '', /requires movies.*selected filter is television series/i);

  let providerCalls = 0;
  const spySources: Partial<DiscoverySourceAdapters> = {
    searchWikipedia: async () => {
      providerCalls += 1;
      return {
        candidates: [],
        status: {provider: 'Wikipedia', category: 'structured_catalog', status: 'empty', resultCount: 0},
      };
    },
  };
  for (const mode of ['quick_picks', 'explore', 'similar_to'] as const) {
    const response = await executeDiscoveryMode(
      createMockEnv(),
      'ws-test',
      {
        mode,
        query: 'movies, not shows, with a clever female villain',
        filters: {category: 'television_series'},
      },
      {sources: spySources, similarTo: createControlledAdapters()},
    );
    assert.equal(response.results.length, 0);
    assert.equal(response.sourcesConsulted.length, 0);
    assert.ok(response.mediaConstraintConflict);
  }
  assert.equal(providerCalls, 0, 'Conflicting hard constraints must stop before calling any provider.');

  let similarToProviderCalls = 0;
  const similarToAdapters: SimilaritySourceAdapters = {
    ...createControlledAdapters(),
    async searchTVMaze() {
      similarToProviderCalls += 1;
      return {
        candidates: [],
        status: {provider: 'TVMaze', category: 'structured_catalog', status: 'empty', resultCount: 0},
      };
    },
  };
  const similarToConflict = await executeSimilarToDiscovery(
    createMockEnv(),
    'ws-test',
    {
      query: 'movies, not shows, with a clever female villain',
      filters: {category: 'television_series'},
    },
    similarToAdapters,
  );
  assert.ok(similarToConflict.mediaConstraintConflict);
  assert.equal(similarToConflict.results.length, 0);
  assert.equal(similarToProviderCalls, 0, 'Similar To must stop before contacting providers on conflict.');
});

test('Recommendation explanations quote candidate evidence for the scored dimension', () => {
  const query = 'female-led action movies';
  const intent = deterministicInterpretPrompt(query, 'movies', {category: 'movies'}, {});
  const candidate = makeRawCandidate({
    title: 'The Investigator',
    categoryHint: 'movies',
    genres: ['Action'],
    themes: [],
    moods: [],
    description: 'An action feature film follows a capable female protagonist who uses investigative skills to expose corruption.',
  });
  const ctx: WorkspaceDiscoveryContext = {
    workspaceId: 'ws-test',
    positiveSignals: [],
    negativeSignals: [],
    exclusions: [],
    hiddenItemKeys: new Set(),
    watchedItemKeys: new Set(),
    dislikedTitles: new Set(),
    likedTitles: [],
  };
  const breakdown = computeEvidenceScore(candidate, query, intent, ctx, {category: 'movies'});
  const rationale = evidenceRationale(breakdown);

  assert.ok(breakdown.characterSimilarity > 0);
  assert.match(rationale, /Synopsis evidence supports character/);
  assert.match(rationale, /capable female protagonist/);
  assert.ok(evidenceFitFactors(breakdown).some((factor) => /Character .*Synopsis.*capable female protagonist/.test(factor)));
  assert.doesNotMatch(rationale, /nim|alignment/i);
});

test('15. Ambiguous superhero query does not invent format, setting, or pacing', () => {
  const intent = deterministicInterpretPrompt('superhero with girls being cool', 'everything', {category: 'everything'}, {});
  assert.equal(intent.animationStyle, undefined);
  assert.equal(intent.preferredLength, undefined);
});

test('16. Forum discussions and unproduced project rumors are rejected', () => {
  const forumCandidate = makeRawCandidate({
    title: 'Untitled All-Female Superhero Show Discussion Thread on Reddit',
    description: 'Reddit forum discussion about rumors of an unproduced series in development.',
    sources: [{source: 'Reddit', url: 'https://reddit.com/r/television/comments/123', verified: false}],
  });
  const val = validateWatchableCandidate(forumCandidate, {requestedCategory: 'everything'});
  assert.equal(val.valid, false);
  assert.match(val.reason || '', /Source discussion or unproduced project page/i);
});

test('17. Missing character and mood evidence earns zero score', () => {
  const ctx: WorkspaceDiscoveryContext = {
    workspaceId: 'ws-test',
    positiveSignals: [],
    negativeSignals: [],
    exclusions: [],
    hiddenItemKeys: new Set(),
    watchedItemKeys: new Set(),
    dislikedTitles: new Set(),
    likedTitles: [],
  };
  const intent = deterministicInterpretPrompt('superhero', 'everything', {category: 'everything'}, {});
  const cand = makeRawCandidate({
    title: 'Generic Action Movie',
    genres: ['Action'],
    description: 'An action movie about running.',
  });
  const breakdown = computeEvidenceScore(cand, 'superhero', intent, ctx, {category: 'everything'}, 'balanced', {
    premiseTerms: ['superhero'],
    genres: ['Action'],
  });
  assert.equal(breakdown.characterSimilarity, 0);
  assert.equal(breakdown.moodAtmosphere, 0);
});

test('18. Genre-only matches cannot achieve high confidence', () => {
  const ctx: WorkspaceDiscoveryContext = {
    workspaceId: 'ws-test',
    positiveSignals: [],
    negativeSignals: [],
    exclusions: [],
    hiddenItemKeys: new Set(),
    watchedItemKeys: new Set(),
    dislikedTitles: new Set(),
    likedTitles: [],
  };
  const intent = deterministicInterpretPrompt('action', 'everything', {category: 'everything'}, {});
  const cand = makeRawCandidate({
    title: 'Pure Action Flick',
    genres: ['Action'],
    description: 'Action packed film.',
  });
  const breakdown = computeEvidenceScore(cand, 'action', intent, ctx, {category: 'everything'}, 'balanced', {
    genres: ['Action'],
  });
  assert.notEqual(breakdown.confidence, 'high');
});

test('19. Unverified discovery leads never count as verified picks', () => {
  const unverifiedCandidate = makeRawCandidate({
    title: 'Web Search Lead',
    sources: [{source: 'Web Search', url: 'https://example.com/lead', verified: false}],
  });
  assert.equal(unverifiedCandidate.sources[0].verified, false);
  assert.equal(
    isCrediblyVerifiedBySources(unverifiedCandidate.title, unverifiedCandidate.categoryHint, unverifiedCandidate.sources),
    false,
  );
});




test('20. NIM scores are capped by independent deterministic evidence', () => {
  const evidence = {
    premiseSimilarity: 8,
    genreAlignment: 7,
    narrativeSimilarity: 0,
    characterSimilarity: 0,
    moodAtmosphere: 0,
    userPreferences: 4,
    confidence: 'low' as const,
    evidenceCount: 2,
  };
  const calibrated = constrainModelScoresToEvidence(
    {
      premiseSimilarity: 25,
      genreAlignment: 20,
      narrativeSimilarity: 20,
      characterSimilarity: 15,
      moodAtmosphere: 15,
    },
    evidence,
  );

  assert.equal(calibrated.premiseSimilarity, 8);
  assert.equal(calibrated.genreAlignment, 7);
  assert.equal(calibrated.narrativeSimilarity, 0);
  assert.equal(calibrated.characterSimilarity, 0);
  assert.equal(calibrated.moodAtmosphere, 0);
  assert.equal(calibrated.userPreferences, 4);
  assert.equal(calibrated.evidenceCount, 2);
  assert.notEqual(calibrated.confidence, 'high');
});

test('21. Verified results and discovery leads are partitioned for accurate UI accounting', () => {
  const groups = partitionDiscoveryResults([
    {title: 'Catalog-backed title', verifiedBySources: true},
    {title: 'Unverified web lead', verifiedBySources: false},
    {title: 'Second verified title', verifiedBySources: true},
  ]);

  assert.deepEqual(groups.verified.map((item) => item.title), ['Catalog-backed title', 'Second verified title']);
  assert.deepEqual(groups.discoveryLeads.map((item) => item.title), ['Unverified web lead']);

  const researchGroups = partitionDiscoveryResults([
    {title: 'Verified research candidate', verified: true},
    {title: 'Unverified research candidate', verified: false},
  ]);
  assert.deepEqual(researchGroups.verified.map((item) => item.title), ['Verified research candidate']);
  assert.deepEqual(researchGroups.discoveryLeads.map((item) => item.title), ['Unverified research candidate']);
});

test('22. Only known structured entertainment catalogs can independently verify a candidate', () => {
  assert.equal(
    isCrediblyVerifiedBySources('Example', 'movies', [
      {source: 'Web Search', url: 'https://one.example/story', verified: false},
      {source: 'Web Search', url: 'https://two.example/story', verified: false},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Example', 'movies', [
      {source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Example', verified: true},
      {source: 'Wikipedia Summary', url: 'https://en.wikipedia.org/api/rest_v1/page/summary/Example', verified: true},
      {source: 'Wikidata', url: 'https://www.wikidata.org/wiki/Q1', verified: true},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Example', 'movies', [
      {source: 'Internet Archive', url: 'https://archive.org/details/example', verified: true},
      {source: 'YouTube', url: 'https://www.youtube.com/watch?v=example', verified: true},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Example Film', 'movies', [
      {source: 'TMDB', url: 'https://www.themoviedb.org/movie/42', title: 'Example Film', verified: true},
    ]),
    true,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Example Show', 'television_series', [
      {source: 'TVMaze', url: 'https://www.tvmaze.com/shows/42/example', title: 'Example Show', verified: true},
    ]),
    true,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Example Show', 'television_series', [
      {source: 'TVMaze', url: 'https://attacker.example/shows/42/example', title: 'Example Show', verified: true},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Example Anime', 'anime', [
      {source: 'Jikan / MyAnimeList', url: 'https://myanimelist.net/anime/42/example', title: 'Example Anime', verified: true},
    ]),
    true,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Impostor Show', 'television_series', [
      {source: 'TVMaze', url: 'https://www.tvmaze.com/shows/42/example-show', title: 'Example Show', verified: true},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Example Show', 'television_series', [
      {source: 'TVMaze', url: 'https://www.tvmaze.com/search?q=example', title: 'Example Show', verified: true},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Example Show', 'television_series', [
      {source: 'TVMaze', url: 'https://tvmaze.com.attacker.example/shows/42/example', title: 'Example Show', verified: true},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources('Example Show', 'movies', [
      {source: 'TMDB', url: 'https://www.themoviedb.org/tv/42', title: 'Example Show', verified: true},
    ]),
    false,
    'A trusted catalog record for a different media type cannot verify this candidate.',
  );
});

test('23. Announcement wording inside a real entertainment synopsis is not a false-positive rejection', () => {
  const candidate = makeRawCandidate({
    title: 'The Announcement',
    categoryHint: 'movies',
    description: 'A feature film about a public announcement that changes the lives of a close-knit community.',
    sources: [{source: 'TMDB', url: 'https://www.themoviedb.org/movie/42', title: 'The Announcement', verified: true}],
  });
  const result = validateWatchableCandidate(candidate, {requestedCategory: 'movies'});

  assert.equal(result.valid, true);
  assert.equal(result.classifiedCategory, 'movies');
});


test('24. Taste-profile bonuses cannot inflate semantic confidence', () => {
  const evidence = {
    premiseSimilarity: 20,
    genreAlignment: 20,
    narrativeSimilarity: 20,
    characterSimilarity: 0,
    moodAtmosphere: 0,
    userPreferences: 10,
    confidence: 'medium' as const,
    evidenceCount: 3,
  };
  const calibrated = constrainModelScoresToEvidence(
    {
      premiseSimilarity: 25,
      genreAlignment: 20,
      narrativeSimilarity: 20,
      characterSimilarity: 0,
      moodAtmosphere: 0,
    },
    evidence,
  );

  assert.equal(calibrated.userPreferences, 10);
  assert.equal(calibrated.evidenceCount, 3);
  assert.equal(calibrated.confidence, 'medium');
  assert.ok(
    calibrated.premiseSimilarity +
      calibrated.genreAlignment +
      calibrated.narrativeSimilarity +
      calibrated.characterSimilarity +
      calibrated.moodAtmosphere < 62,
  );
});

test('25. Natural-language discovery preserves explicit media constraints and parses clear intent cues', () => {
  assert.equal(inferRequestedCategoryFromQuery('movies, not shows, with a clever female villain', 'everything'), 'movies');
  assert.equal(inferRequestedCategoryFromQuery('funny animated shows that are not for little kids', 'everything'), 'animated_series');
  assert.equal(inferRequestedCategoryFromQuery('anime with an overpowered main character', 'everything'), 'anime');
  assert.equal(inferRequestedCategoryFromQuery('something short to watch tonight', 'everything'), 'everything');
  assert.equal(inferRequestedCategoryFromQuery('movies, not shows', 'television_series'), 'television_series');

  const superheroIntent = deterministicInterpretPrompt(
    'superhero with girls being cool',
    'everything',
    {category: 'everything'},
    {},
  );
  assert.ok(superheroIntent.themes.includes('superhero'));
  assert.ok(superheroIntent.characterArchetypes.includes('strong female character'));
  const superheroEvidence = computeEvidenceScore(
    makeRawCandidate({
      title: 'The Heroine',
      categoryHint: 'movies',
      description: 'A superhero feature film centered on a strong female character who protects her city.',
    }),
    'superhero with girls being cool',
    superheroIntent,
    {
      workspaceId: 'ws-test',
      positiveSignals: [],
      negativeSignals: [],
      exclusions: [],
      hiddenItemKeys: new Set(),
      watchedItemKeys: new Set(),
      dislikedTitles: new Set(),
      likedTitles: [],
    },
    {category: 'everything'},
  );
  assert.ok(superheroEvidence.characterSimilarity > 0);

  const sciFiIntent = deterministicInterpretPrompt(
    'smart sci-fi movies with interesting concepts',
    'movies',
    {category: 'movies'},
    {},
  );
  assert.ok(sciFiIntent.genres.includes('Sci-Fi'));
  assert.ok(sciFiIntent.searchQueries[0].includes('Sci-Fi'));
});

test('26. Deep Research persists an explicit movie-only request as its category', async () => {
  let insertedSession: Record<string, unknown> | null = null;
  const db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values;
          return statement;
        },
        async run() {
          if (sql.toLowerCase().includes('insert into research_sessions')) {
            insertedSession = {
              id: params[0],
              status: params[2],
              current_stage: 0,
              stage_label: params[3],
              query: params[4],
              category: params[5],
              custom_category_detail: params[6],
              interpreted_intent_json: null,
              search_plan_json: null,
              sources_status_json: null,
              final_synthesis_json: null,
              error_message: params[9],
              subrequests_used: 0,
              created_at: params[10],
              updated_at: params[11],
            };
          }
          return {success: true, meta: {}};
        },
        async first<T>() {
          return (sql.toLowerCase().includes('from research_sessions') ? insertedSession : null) as T | null;
        },
        async all<T>() {
          return {results: [] as T[], success: true, meta: {}};
        },
      };
      return statement;
    },
  } as unknown as D1Database;
  const env = createMockEnv({DB: db});

  const compatibleSession = await startDeepResearch(env, 'ws-test', {
    query: 'movies, not shows, with a clever female villain',
    filters: {category: 'everything'},
  });

  assert.equal(compatibleSession.category, 'movies');
  assert.equal(compatibleSession.status, 'in_progress');

  const conflictedSession = await startDeepResearch(env, 'ws-test', {
    query: 'movies, not shows, with a clever female villain',
    filters: {category: 'television_series'},
  });
  assert.equal(conflictedSession.category, 'television_series');
  assert.equal(conflictedSession.status, 'failed');
  assert.match(conflictedSession.mediaConstraintConflict?.message || '', /requires movies.*selected filter is television series/i);
});

test('27. Regression: messy Similar-To queries strip descriptors/typos, reject generic concepts/directory URLs, and deduplicate titles', async () => {
  assert.deepEqual(extractReferenceTitles('TV series like Succession about wealthy families'), ['Succession']);
  assert.deepEqual(extractReferenceTitles('shows like Fleabag with sharp humor'), ['Fleabag']);
  assert.deepEqual(extractReferenceTitles('sumthing like star wars'), ['star wars']);
  assert.deepEqual(extractReferenceTitles('moveis liek john wick'), ['john wick']);

  for (const bad of [
    makeRawCandidate({
      title: 'Anime',
      categoryHint: 'anime',
      description: 'Anime is hand-drawn and computer-generated animation originating from Japan.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Anime', title: 'Anime', verified: true}],
    }),
    makeRawCandidate({
      title: 'Free Action TV Shows & Movies',
      categoryHint: 'movies',
      description: 'Watch free action TV shows and movies streaming online.',
      sources: [{source: 'Web Search', url: 'https://tubitv.com/category/action', title: 'Free Action TV Shows & Movies', verified: false}],
    }),
  ]) {
    const val = validateWatchableCandidate(bad, {requestedCategory: 'everything'});
    assert.equal(val.valid, false, `Expected "${bad.title}" to be rejected`);
  }

  const officeA = makeRawCandidate({
    title: 'The Office (British TV series)',
    categoryHint: 'television_series',
    description: 'A mockumentary comedy series set in a Slough paper company.',
    genres: ['Comedy'],
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/The_Office_(British_TV_series)', title: 'The Office (British TV series)', verified: true}],
  });
  const officeB = makeRawCandidate({
    title: 'The Office',
    year: 2005,
    categoryHint: 'television_series',
    description: 'A mockumentary comedy series set in a Scranton paper company.',
    genres: ['Comedy'],
    sources: [{source: 'TVMaze', url: 'https://www.tvmaze.com/shows/526/the-office', title: 'The Office', verified: true}],
  });
  const dedupedRes = deterministicScoreAndFormat(
    [officeB, officeA],
    'mockumentary comedy series',
    deterministicInterpretPrompt('mockumentary comedy series', 'television_series', {category: 'television_series'}, {}),
    {
      workspaceId: 'ws-test',
      positiveSignals: [],
      negativeSignals: [],
      exclusions: [],
      hiddenItemKeys: new Set(),
      watchedItemKeys: new Set(),
      dislikedTitles: new Set(),
      likedTitles: [],
    },
    {category: 'television_series'},
    'balanced',
    8,
  );
  assert.equal(dedupedRes.length, 1);
});

test('28. Defect D & Jikan gating: quick_picks invokes searchWeb without SERPER_API_KEY and skips Jikan for non-anime requests', async () => {
  const env = createMockEnv({SERPER_API_KEY: undefined});
  let webCalled = 0;
  let jikanCalled = 0;

  const baseSources = createControlledDiscoverySources([
    makeCatalogCandidate(
      'Mindhunter',
      'television_series',
      'A crime drama series about FBI agents interviewing serial killers.',
      ['Crime', 'Drama'],
      'TVMaze',
      2017,
    ),
  ]);

  const nonAnimeRes = await executeDiscoveryMode(
    env,
    'ws-test',
    {mode: 'quick_picks', query: 'FBI crime drama', filters: {category: 'television_series'}},
    {
      sources: {
        ...baseSources,
        async searchJikan(query, workerEnv, budget, limit) {
          jikanCalled += 1;
          return baseSources.searchJikan(query, workerEnv, budget, limit);
        },
        async searchWeb(query, category, workerEnv, budget) {
          webCalled += 1;
          return baseSources.searchWeb(query, category, workerEnv, budget);
        },
      },
    },
  );

  assert.equal(webCalled, 1, 'Defect D: quick_picks must invoke keyless web search even without SERPER_API_KEY');
  assert.equal(jikanCalled, 0, 'Non-anime television query should skip Jikan to save latency');
  assert.equal(
    nonAnimeRes.sourcesConsulted.find((s) => s.provider === 'Jikan (MAL)')?.statusCategory,
    'not_run',
  );

  await executeDiscoveryMode(
    env,
    'ws-test',
    {mode: 'quick_picks', query: 'psychological anime', filters: {category: 'anime'}},
    {
      sources: {
        ...baseSources,
        async searchJikan(query, workerEnv, budget, limit) {
          jikanCalled += 1;
          return baseSources.searchJikan(query, workerEnv, budget, limit);
        },
      },
    },
  );
  assert.equal(jikanCalled, 1, 'Anime queries must call Jikan');
});

test('29. Regression: independent_films rejects documentaries, listicles/essays are filtered, movies-like-Her resolves film, and casual prompts score valid picks', async () => {
  assert.equal(matchesRequestedCategory('documentaries', 'independent_films'), false);
  assert.equal(matchesRequestedCategory('movies', 'independent_films'), true);
  assert.equal(matchesRequestedCategory('short_films', 'independent_films'), true);

  for (const bad of [
    "6 Hilarious TV Workplace Comedies (That Aren't 'The Office') You Can",
    'The Best TV Workplace Comedies',
    'Popular and Underrated Workplace Comedies',
    "10 Workplace Comedies To Watch if You Love 'The Paper'",
    'The Death of the Workplace Sitcom (Capitalism Killed It)',
  ]) {
    assert.equal(isListicleOrArticleTitle(bad), true, `Expected listicle/essay "${bad}" to be rejected`);
  }
  for (const realTitle of ['12 Angry Men', 'The Best Years of Our Lives', 'Seven Samurai']) {
    assert.equal(isListicleOrArticleTitle(realTitle), false, `Real title "${realTitle}" must not be rejected`);
  }

  const avoidShowCheck = deterministicInterpretPrompt(
    'movies, not shows, about space',
    'movies',
    {category: 'movies'},
    {},
  );
  assert.equal(avoidShowCheck.avoid.includes('shows'), false);

  const vagueScore = computeEvidenceScore(
    makeRawCandidate({
      title: 'Edge of Tomorrow',
      categoryHint: 'movies',
      description: 'A military officer relives the same day of an alien invasion while learning how to fight back.',
    }),
    'watch tonight not boring',
    deterministicInterpretPrompt('watch tonight not boring', 'everything', {category: 'everything'}, {}),
    {
      workspaceId: 'ws-test',
      positiveSignals: [],
      negativeSignals: [],
      exclusions: [],
      hiddenItemKeys: new Set(),
      watchedItemKeys: new Set(),
      dislikedTitles: new Set(),
      likedTitles: [],
    },
    {category: 'everything'},
  );
  assert.ok(sumMatchScoreBreakdown(vagueScore) >= 7);

  // Category-aware Similar-To reference resolution: "Her" with targetCategory='movies' picks Her (2013 film) over TV series "Her"
  const refEnv = createMockEnv();
  const baseAdapters = createControlledAdapters({});
  const herAdapters: SimilaritySourceAdapters = {
    ...baseAdapters,
    async searchTVMaze() {
      return {
        candidates: [
          makeCatalogCandidate('Her', 'television_series', 'A television drama series.', ['Drama'], 'TVMaze', 2018),
        ],
        status: {provider: 'TVMaze', category: 'structured_catalog', status: 'ok', statusCategory: 'ok', resultCount: 1},
      };
    },
    async searchWikipedia() {
      return {
        candidates: [
          makeRawCandidate({
            title: 'Her (2013 film)',
            categoryHint: 'movies',
            year: 2013,
            genres: ['Drama', 'Romance', 'Sci-Fi'],
            description: 'Her is a 2013 American romantic science-fiction drama film written and directed by Spike Jonze.',
            sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Her_(2013_film)', title: 'Her (2013 film)', verified: true}],
          }),
        ],
        status: {provider: 'Wikipedia', category: 'structured_catalog', status: 'ok', statusCategory: 'ok', resultCount: 1},
      };
    },
  };
  const resolved = await resolveReferenceWorks(['Her'], refEnv, new RequestBudget(20, 4), herAdapters, 'movies');
  assert.equal(resolved.references[0]?.resolvedTitle, 'Her (2013 film)');
  assert.equal(resolved.references[0]?.mediaType, 'movies');

  // Academic bio, "ultimate list of", and broadcast replay / VHS rip rejections
  for (const noiseTitle of ['The ultimate list of Cold War movies and mini-series', 'Mark Dolan Tonight Replay : GBN : May 15, 2022 3:00am-5:01am BST', 'DOMINION 1995 VHS RIP']) {
    const v = validateWatchableCandidate(
      makeRawCandidate({
        title: noiseTitle,
        categoryHint: 'movies',
        description: 'A 2022 television program clip.',
        sources: [{source: 'Internet Archive', url: 'https://archive.org/details/x', title: noiseTitle, verified: true}],
      }),
      {requestedCategory: 'everything'},
    );
    assert.equal(v.valid, false, `Expected "${noiseTitle}" to be rejected`);
  }

  const academicBio = validateWatchableCandidate(
    makeRawCandidate({
      title: 'Jessica Coon',
      categoryHint: 'movies',
      description: 'Jessica Coon is a Canadian linguist and professor at McGill University who consulted on the 2016 film Arrival.',
      sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Jessica_Coon', title: 'Jessica Coon', verified: true}],
    }),
    {requestedCategory: 'movies'},
  );
  assert.equal(academicBio.valid, false, 'Expected non-entertainment academic biography to be rejected');

  // Narrower category filter (independent_films) must not be broadened to movies when prompt includes "film"
  assert.equal(
    resolveMediaConstraint('intimate independent drama film about family secrets', 'independent_films').category,
    'independent_films',
  );
});

test('30. WebSearchAdapter uses SERPER_API_KEY strictly as a last resort when primary/keyless channels return < 3 results', async () => {
  const originalFetch = globalThis.fetch;
  const adapter = new WebSearchAdapter();
  const env = createMockEnv({SERPER_API_KEY: 'test-serper-key'});

  // Case A: Primary keyless channels return >= 3 results -> Serper must NOT be called
  let serperCallsA = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('google.serper.dev')) {
      serperCallsA += 1;
      return new Response(JSON.stringify({organic: []}), {status: 200});
    }
    if (url.includes('hn.algolia.com')) {
      return new Response(
        JSON.stringify({
          hits: [
            {title: 'Heat (1995 film)', url: 'https://en.wikipedia.org/wiki/Heat_(1995_film)', objectID: '1'},
            {title: 'Thief (1981 film)', url: 'https://en.wikipedia.org/wiki/Thief_(1981_film)', objectID: '2'},
            {title: 'Collateral (2004 film)', url: 'https://en.wikipedia.org/wiki/Collateral_(film)', objectID: '3'},
          ],
        }),
        {status: 200},
      );
    }
    return new Response('', {status: 404});
  }) as typeof fetch;

  try {
    const resA = await adapter.searchRawSnippets('heist thriller films', env, new RequestBudget(10, 4));
    assert.equal(serperCallsA, 0, 'Serper must not be called when primary/keyless channels return >= 3 results');
    assert.ok(resA.items.length >= 3);
    assert.equal(resA.statuses.find((s) => s.provider === 'Serper Web Search')?.statusCategory, 'not_run');

    // Case B: Primary keyless channels return 0 results -> Serper MUST run as last resort
    let serperCallsB = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('google.serper.dev')) {
        serperCallsB += 1;
        return new Response(
          JSON.stringify({
            organic: [{title: 'Drive (2011 film)', link: 'https://en.wikipedia.org/wiki/Drive_(2011_film)', snippet: 'Neo-noir thriller film.'}],
          }),
          {status: 200},
        );
      }
      if (url.includes('hn.algolia.com')) {
        return new Response(JSON.stringify({hits: []}), {status: 200});
      }
      return new Response('', {status: 404});
    }) as typeof fetch;

    const resB = await adapter.searchRawSnippets('neo noir heist 2011', env, new RequestBudget(10, 4));
    assert.equal(serperCallsB, 1, 'Serper must be called as last resort when primary/keyless channels return < 3 results');
    assert.equal(resB.items.some((i) => i.title.includes('Drive')), true);
    assert.equal(resB.statuses.find((s) => s.provider === 'Serper Web Search')?.statusCategory, 'ok');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('31. Similar-To parses in-the-spirit-of, Unicode quotes/apostrophes, cross-medium DNA, extraction failure status, and multi-ref balance', async () => {
  // Parser: "in the spirit of", curly quotes/apostrophes, modifiers, and apostrophe-protected splits
  assert.deepEqual(extractReferenceTitles('TV shows in the spirit of Ex Machina meets Her'), ['Ex Machina', 'Her']);
  assert.deepEqual(extractReferenceTitles('movies like Pan’s Labyrinth and Schindler’s List'), [
    "Pan's Labyrinth",
    "Schindler's List",
  ]);
  assert.deepEqual(extractReferenceTitles('“Spider-Man: Into the Spider-Verse” — but darker'), [
    'Spider-Man: Into the Spider-Verse',
  ]);
  assert.deepEqual(extractReferenceTitles('shows like Fleabag with sharp humor'), ['Fleabag']);
  assert.deepEqual(extractReferenceTitles('Reacher and Tracker, but with more humor'), ['Reacher', 'Tracker']);

  // Reference resolution decouples targetCategory during cross-medium query ("TV shows in the spirit of Ex Machina and Her")
  const env = createMockEnv();
  const base = createControlledAdapters({
    extraWikiCandidates: [
      makeRawCandidate({
        title: 'Ex Machina',
        categoryHint: 'movies',
        year: 2014,
        genres: ['Sci-Fi', 'Drama', 'Thriller'],
        description: 'A programmer tests the consciousness of a humanoid AI created by a reclusive founder.',
        sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Ex_Machina_(film)', title: 'Ex Machina', verified: true}],
      }),
      makeRawCandidate({
        title: 'Her',
        categoryHint: 'movies',
        year: 2013,
        genres: ['Sci-Fi', 'Romance', 'Drama'],
        description: 'A lonely writer develops an intimate relationship with an intelligent AI operating system.',
        sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Her_(2013_film)', title: 'Her', verified: true}],
      }),
    ],
    extraTvCandidates: [
      makeRawCandidate({
        title: 'Humans',
        categoryHint: 'television_series',
        year: 2015,
        genres: ['Sci-Fi', 'Drama'],
        themes: ['artificial intelligence', 'consciousness'],
        description: 'Synthetic humanoid servants confront consciousness, intimacy, and free will inside ordinary households.',
      }),
      makeRawCandidate({
        title: 'Devs',
        categoryHint: 'television_series',
        year: 2020,
        genres: ['Sci-Fi', 'Mystery', 'Drama'],
        themes: ['technology', 'determinism'],
        description: 'A software engineer investigates a secretive tech founder developing a deterministic AI quantum system.',
      }),
    ],
  });

  const crossMed = await executeSimilarToDiscovery(
    env,
    'ws-cross',
    {
      query: 'TV shows in the spirit of Ex Machina and Her',
      filters: {category: 'television_series'},
    },
    base,
  );
  assert.equal(crossMed.similarityProfile?.referenceResolutionStatus, 'extracted_references');
  assert.ok(crossMed.similarityProfile?.references.some((r) => r.resolvedTitle === 'Ex Machina' && r.resolved));
  assert.ok(crossMed.similarityProfile?.references.some((r) => r.resolvedTitle === 'Her' && r.resolved));
  assert.ok(crossMed.results.every((r) => r.category === 'television_series'));
  assert.ok(crossMed.results.some((r) => r.title === 'Humans' || r.title === 'Devs'));

  // Failure to extract references NEVER fabricates raw query string as a fake title
  const unparsed = await executeSimilarToDiscovery(
    env,
    'ws-ambig',
    {
      query: 'i want something smart for a rainy Sunday night',
      filters: {category: 'movies'},
    },
    base,
  );
  assert.equal(unparsed.similarityProfile?.references.length, 0);
  assert.ok(
    unparsed.similarityProfile?.referenceResolutionStatus === 'extraction_failed' ||
      unparsed.similarityProfile?.referenceResolutionStatus === 'ambiguous_query',
  );
  assert.match(unparsed.similarityProfile?.referenceResolutionMessage || '', /without an explicit reference title|could not|extract/i);

  // Unicode apostrophe anchor exclusion ensures "Pan's Labyrinth" is excluded even when formatted as "Pan’s Labyrinth"
  const panExcluded = await executeSimilarToDiscovery(
    env,
    'ws-pan',
    {
      query: 'movies like Pan’s Labyrinth',
      filters: {category: 'movies'},
    },
    createControlledAdapters({
      includeStandardCatalogs: false,
      extraWikiCandidates: [
        makeRawCandidate({
          title: "Pan's Labyrinth",
          categoryHint: 'movies',
          year: 2006,
          genres: ['Fantasy', 'Drama'],
          description: 'A young girl enters a dark mythic labyrinth in Francoist Spain.',
          sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Pan%27s_Labyrinth', title: "Pan's Labyrinth", verified: true}],
        }),
        makeRawCandidate({
          title: 'The Devil’s Backbone',
          categoryHint: 'movies',
          year: 2001,
          genres: ['Horror', 'Drama', 'Fantasy'],
          description: 'During the Spanish Civil War, a boy at a remote orphanage discovers dark haunting secrets.',
          sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/The_Devil%27s_Backbone', title: "The Devil's Backbone", verified: true}],
        }),
      ],
    }),
  );
  assert.equal(panExcluded.results.some((r) => r.title.toLowerCase().includes('labyrinth')), false);
});


