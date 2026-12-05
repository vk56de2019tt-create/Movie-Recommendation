import assert from 'node:assert/strict';
import test from 'node:test';
import type {D1Database, KVNamespace} from '@cloudflare/workers-types';
import {
  computeEvidenceScore,
  constrainModelScoresToEvidence,
  deterministicInterpretPrompt,
  deterministicScoreAndFormat,
  type WorkspaceDiscoveryContext,
} from '../src/worker/discovery/contextBuilder.ts';
import {
  deterministicBuildSimilarityProfile,
  executeSimilarToDiscovery,
  extractReferenceTitles,
  inferRequestedCategoryFromQuery,
  resolveReferenceWorks,
  type SimilaritySourceAdapters,
} from '../src/worker/discovery/similarityEngine.ts';
import {startDeepResearch} from '../src/worker/discovery/deepResearch.ts';
import {RequestBudget, type WorkerEnv} from '../src/worker/env.ts';
import {
  classifyMediaType,
  isCrediblyVerifiedBySources,
  matchesRequestedCategory,
  validateWatchableCandidate,
} from '../src/worker/sources/candidateValidator.ts';
import type {RawCandidate} from '../src/worker/sources/types.ts';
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
        url: `https://www.tvmaze.com/shows/${encodeURIComponent(title.toLowerCase())}`,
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
    extraIaCandidates?: RawCandidate[];
    webItems?: Array<{title: string; snippet: string; url: string; provider: string}>;
    onWebSearch?: (q: string) => void;
  } = {},
): SimilaritySourceAdapters {
  const tvCatalog = [REFERENCE_REACHER, REFERENCE_TRACKER, CANDIDATE_BOSCH, CANDIDATE_JUSTIFIED, ...(opts.extraTvCandidates || [])];
  const wikiCatalog = [
    CANDIDATE_EQUALIZER_MOVIE,
    CANDIDATE_JACK_REACHER_MOVIE,
    CANDIDATE_BOSCH,
    ...(opts.extraWikiCandidates || []),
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
      const hits = wikiCatalog.filter((c) => {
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
    assert.match(nimOkRes.results[0].rationale, /Retrieved candidate text supports/);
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

test('14. Twelve-query intent benchmark preserves explicit format and semantic cues', () => {
  const cases: Array<{
    query: string;
    category: string;
    check: (intent: ReturnType<typeof deterministicInterpretPrompt>) => void;
  }> = [
    {
      query: 'superhero with girls being cool',
      category: 'everything',
      check: (intent) => {
        assert.ok(intent.themes.includes('superhero'));
        assert.ok(intent.characterArchetypes.includes('strong female character'));
      },
    },
    {
      query: 'Something similar to Reacher and Tracker',
      category: 'everything',
      check: () => assert.deepEqual(extractReferenceTitles('Something similar to Reacher and Tracker'), ['Reacher', 'Tracker']),
    },
    {
      query: "funny animated shows that aren't just for little kids",
      category: 'animated_series',
      check: (intent) => {
        assert.ok(intent.genres.includes('Comedy'));
        assert.equal(intent.animationStyle, 'animated');
      },
    },
    {
      query: 'smart sci-fi movies with interesting concepts',
      category: 'movies',
      check: (intent) => assert.ok(intent.genres.includes('Sci-Fi')),
    },
    {
      query: 'mystery shows with a strong overarching plot',
      category: 'television_series',
      check: (intent) => {
        assert.ok(intent.genres.includes('Mystery'));
        assert.ok(intent.narrativeStyle.includes('serialized overarching plot'));
      },
    },
    {
      query: 'female-led action movies',
      category: 'movies',
      check: (intent) => {
        assert.ok(intent.genres.includes('Action'));
        assert.ok(intent.characterArchetypes.includes('strong female character'));
      },
    },
    {
      query: 'anime with an overpowered main character, but good storytelling',
      category: 'anime',
      check: (intent) => assert.ok(intent.characterArchetypes.includes('overpowered protagonist')),
    },
    {
      query: 'documentaries about technology and the future',
      category: 'documentaries',
      check: (intent) => {
        assert.ok(intent.themes.includes('technology'));
        assert.ok(intent.themes.includes('future'));
      },
    },
    {
      query: 'something like Spider-Man: Into the Spider-Verse, but darker',
      category: 'everything',
      check: (intent) => assert.ok(intent.moods.includes('dark')),
    },
    {
      query: 'I want something short to watch tonight',
      category: 'everything',
      check: (intent) => assert.equal(intent.preferredLength, undefined),
    },
    {
      query: 'movies, not shows, with a clever female villain',
      category: 'movies',
      check: (intent) => assert.ok(intent.characterArchetypes.includes('clever female villain')),
    },
    {
      query: 'surprise me with something genuinely unusual',
      category: 'everything',
      check: (intent) => assert.equal(intent.obscurityTarget, 'obscure_deep_cut'),
    },
  ];

  for (const {query, category, check} of cases) {
    const inferredCategory = inferRequestedCategoryFromQuery(query, 'everything');
    assert.equal(inferredCategory, category, `Unexpected category for "${query}"`);
    const intent = deterministicInterpretPrompt(query, inferredCategory, {category: inferredCategory}, {});
    check(intent);
  }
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
  assert.equal(isCrediblyVerifiedBySources(unverifiedCandidate.sources), false);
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
    isCrediblyVerifiedBySources([
      {source: 'Web Search', url: 'https://one.example/story', verified: false},
      {source: 'Web Search', url: 'https://two.example/story', verified: false},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources([
      {source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Example', verified: true},
      {source: 'Wikipedia Summary', url: 'https://en.wikipedia.org/api/rest_v1/page/summary/Example', verified: true},
      {source: 'Wikidata', url: 'https://www.wikidata.org/wiki/Q1', verified: true},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources([
      {source: 'Internet Archive', url: 'https://archive.org/details/example', verified: true},
      {source: 'YouTube', url: 'https://www.youtube.com/watch?v=example', verified: true},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources([
      {source: 'TMDB', url: 'https://www.themoviedb.org/movie/42', verified: true},
    ]),
    true,
  );
  assert.equal(
    isCrediblyVerifiedBySources([
      {source: 'TVMaze', url: 'https://www.tvmaze.com/shows/42/example', verified: true},
    ]),
    true,
  );
  assert.equal(
    isCrediblyVerifiedBySources([
      {source: 'TVMaze', url: 'https://attacker.example/shows/42/example', verified: true},
    ]),
    false,
  );
  assert.equal(
    isCrediblyVerifiedBySources([
      {source: 'Jikan / MyAnimeList', url: 'https://myanimelist.net/anime/42/example', verified: true},
    ]),
    true,
  );
});

test('23. Announcement wording inside a real entertainment synopsis is not a false-positive rejection', () => {
  const candidate = makeRawCandidate({
    title: 'The Announcement',
    categoryHint: 'movies',
    description: 'A feature film about a public announcement that changes the lives of a close-knit community.',
    sources: [{source: 'TMDB', url: 'https://www.themoviedb.org/movie/42', verified: true}],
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
              status: 'in_progress',
              current_stage: 0,
              stage_label: params[2],
              query: params[3],
              category: params[4],
              custom_category_detail: params[5],
              interpreted_intent_json: null,
              search_plan_json: null,
              sources_status_json: null,
              final_synthesis_json: null,
              error_message: null,
              subrequests_used: 0,
              created_at: params[8],
              updated_at: params[9],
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

  const session = await startDeepResearch(env, 'ws-test', {
    query: 'movies, not shows, with a clever female villain',
    filters: {category: 'everything'},
  });

  assert.equal(session.category, 'movies');
});
