import assert from 'node:assert/strict';
import test from 'node:test';
import type {D1Database} from '@cloudflare/workers-types';
import {
  computeEvidenceScore,
  constrainModelScoresToEvidence,
  deterministicInterpretPrompt,
  sumMatchScoreBreakdown,
} from '../src/worker/discovery/contextBuilder.ts';
import {executeDiscoveryMode} from '../src/worker/discovery/modes.ts';
import {interleaveCandidatesBySource, type RawCandidate} from '../src/worker/sources/types.ts';

const emptyCtx = {
  workspaceId: 'ws-sem',
  positiveSignals: [],
  negativeSignals: [],
  exclusions: [],
  hiddenItemKeys: new Set<string>(),
  watchedItemKeys: new Set<string>(),
  dislikedTitles: new Set<string>(),
  likedTitles: [],
};

test('Semantic paraphrase matching recognizes conceptual equivalents and attaches verbatim retrieved excerpts', () => {
  const prompt = 'a surreal movie about reliving the same day over and over after bereavement';
  const intent = deterministicInterpretPrompt(prompt, 'movies', {category: 'movies'}, {});

  // Decomposed queries must remain concise, independent, and non-overlapping
  assert.ok(intent.searchQueries.length >= 2 && intent.searchQueries.length <= 5);
  const lowerQueries = intent.searchQueries.map((q) => q.toLowerCase());
  assert.equal(new Set(lowerQueries).size, lowerQueries.length);

  const paraphraseCandidate: RawCandidate = {
    normalizedKey: 'palm-paraphrase::2020',
    title: 'Coastal Morning',
    categoryHint: 'movies',
    year: 2020,
    runtimeMinutes: 94,
    genres: ['Drama', 'Sci-Fi'],
    moods: [],
    themes: [],
    description:
      'A grieving physicist finds himself repeating the same morning in a quiet coastal town while coping with the loss of a child. As the dreamlike loop deepens, he uncovers a surreal emotional truth.',
    sources: [
      {
        source: 'Wikipedia',
        url: 'https://en.wikipedia.org/wiki/Coastal_Morning',
        title: 'Coastal Morning',
        verified: true,
      },
    ],
  };

  const breakdown = computeEvidenceScore(
    paraphraseCandidate,
    prompt,
    intent,
    emptyCtx,
    {category: 'movies'},
  );
  assert.ok(breakdown.premiseSimilarity >= 10, `expected strong paraphrase premise score, got ${breakdown.premiseSimilarity}`);
  assert.ok(breakdown.moodAtmosphere > 0, 'mood paraphrase should match');
  assert.ok((breakdown.evidenceDetails || []).length >= 2, 'must attach verbatim dimension evidence details');

  for (const detail of breakdown.evidenceDetails || []) {
    assert.ok(
      paraphraseCandidate.description.includes(detail.excerpt) ||
        paraphraseCandidate.genres.join(', ').includes(detail.excerpt),
      `evidence excerpt "${detail.excerpt}" must come strictly from retrieved candidate metadata`,
    );
  }
});

test('Superficial genre-only hits remain strictly capped even when model submits inflated scores', () => {
  const prompt = 'bleak time loop sci-fi thriller about memory loss';
  const intent = deterministicInterpretPrompt(prompt, 'movies', {category: 'movies'}, {});

  const superficialCandidate: RawCandidate = {
    normalizedKey: 'genre-only::2021',
    title: 'Space Cruise Bakeoff',
    categoryHint: 'movies',
    year: 2021,
    genres: ['Sci-Fi', 'Thriller'],
    moods: [],
    themes: [],
    description: 'An upbeat culinary contest aboard a luxury starship where chefs compete for a pastry trophy.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Space_Cruise_Bakeoff', verified: true}],
  };

  const detBreak = computeEvidenceScore(
    superficialCandidate,
    prompt,
    intent,
    emptyCtx,
    {category: 'movies'},
  );
  assert.equal(detBreak.premiseSimilarity, 0);

  const constrained = constrainModelScoresToEvidence(
    {
      premiseSimilarity: 24,
      genreAlignment: 20,
      narrativeSimilarity: 18,
      characterSimilarity: 14,
      moodAtmosphere: 14,
    },
    detBreak,
  );
  assert.ok(sumMatchScoreBreakdown(constrained) <= 28, 'superficial genre-only cap must hold');
});

test('interleaveCandidatesBySource preserves round-robin provider diversity and promotes corroborated records', () => {
  const mk = (id: string, source: string, title = `Title ${id}`): RawCandidate => ({
    normalizedKey: title.toLowerCase(),
    title,
    categoryHint: 'movies',
    genres: ['Drama'],
    moods: [],
    themes: [],
    description: 'A compelling feature work with verified catalog overview.',
    sources: [{source, url: `https://example.org/${source}/${id}`, verified: true}],
  });

  const wikiGroup = [mk('1', 'Wikipedia'), mk('2', 'Wikipedia'), mk('3', 'Wikipedia'), mk('shared', 'Wikipedia', 'Shared Gem')];
  const tvmazeGroup = [mk('tv1', 'TVMaze'), mk('tv2', 'TVMaze')];
  const jikanGroup = [mk('jk1', 'Jikan (MAL)'), mk('shared2', 'Jikan (MAL)', 'Shared Gem')];

  const mixed = interleaveCandidatesBySource([wikiGroup, tvmazeGroup, jikanGroup]);
  // Corroborated multi-source "Shared Gem" promotes first
  assert.equal(mixed[0].title, 'Shared Gem');
  assert.equal(mixed[0].sources.length, 2);

  // Subsequent slice interleaves round-robin across Wikipedia, TVMaze, and Jikan rather than exhausting Wikipedia first
  const nextThreeSources = mixed.slice(1, 4).map((c) => c.sources[0].source);
  assert.deepEqual(nextThreeSources, ['Wikipedia', 'TVMaze', 'Jikan (MAL)']);
});

test('executeDiscoveryMode reconciles exact stage counts and reports leads-only empty-verified explanation', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}')) as {messages?: Array<{content?: string}>};
    const prompt = body.messages?.[1]?.content || '';
    if (prompt.startsWith('Mode:')) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  moods: ['eerie'],
                  genres: ['Mystery'],
                  themes: ['small town secrets'],
                  narrativeStyle: [],
                  characterArchetypes: [],
                  obscurityTarget: 'any',
                  avoid: [],
                  anchorTitles: [],
                  searchQueries: ['eerie small town mystery film'],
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
              content: JSON.stringify({
                picks: [{index: 0, premiseSimilarity: 18, genreAlignment: 15, moodAtmosphere: 12}],
              }),
            },
          },
        ],
      }),
      {status: 200, headers: {'Content-Type': 'application/json'}},
    );
  }) as typeof fetch;

  const db = {
    prepare: () => ({
      bind() { return this; },
      async all() { return {results: [], success: true, meta: {}}; },
      async first() { return null; },
      async run() { return {success: true, meta: {}}; },
    }),
  } as unknown as D1Database;

  // Candidate matches premise & runtime under 100m, but is ONLY corroborated by Serper Web Search (unverified lead!)
  const unverifiedLead: RawCandidate = {
    normalizedKey: 'misty-hollow::2019',
    title: 'Misty Hollow',
    categoryHint: 'movies',
    year: 2019,
    runtimeMinutes: null, // leaves explicit runtime constraint unverified -> discovery lead!
    genres: ['Mystery'],
    moods: ['eerie'],
    themes: ['small town secrets'],
    description: 'An eerie small-town mystery following hidden folklore and local secrets.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Misty_Hollow', verified: true}],
  };
  const violatedCandidate: RawCandidate = {
    normalizedKey: 'too-long-epic::2019',
    title: 'Too Long Epic',
    categoryHint: 'movies',
    year: 2019,
    runtimeMinutes: 165,
    genres: ['Mystery'],
    moods: ['eerie'],
    themes: ['small town secrets'],
    description: 'An eerie small-town mystery epic.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Too_Long', verified: true}],
  };

  const emptyStatus = (provider: string) => ({
    candidates: [],
    status: {provider, category: 'structured_catalog' as const, status: 'empty' as const, statusCategory: 'zero_results' as const, resultCount: 0},
  });
  const unconfiguredStatus = (provider: string) => ({
    candidates: [],
    status: {provider, category: 'optional_api' as const, status: 'unconfigured' as const, statusCategory: 'unconfigured' as const, resultCount: 0},
  });

  try {
    const res = await executeDiscoveryMode(
      {
        DB: db,
        NVIDIA_NIM_API_KEY: 'test-key',
        NVIDIA_NIM_MODEL: 'nvidia/nemotron-3.5-lightning-30b-a3b',
        NVIDIA_NIM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
      } as never,
      'ws-counts',
      {mode: 'quick_picks', query: 'eerie small town mystery movie under 100 minutes', filters: {category: 'movies'}},
      {
        sources: {
          searchWikipedia: async () => ({
            candidates: [unverifiedLead, violatedCandidate],
            status: {provider: 'Wikipedia', category: 'structured_catalog', status: 'ok', statusCategory: 'ok', resultCount: 2},
          }),
          searchTVMaze: async () => emptyStatus('TVMaze'),
          searchJikan: async () => emptyStatus('Jikan (MAL)'),
          searchInternetArchive: async () => emptyStatus('Internet Archive'),
          searchOptionalTmdb: async () => unconfiguredStatus('TMDB (Optional)'),
          searchOptionalYouTube: async () => unconfiguredStatus('YouTube Data API (Optional)'),
          searchWeb: async () => ({candidates: [], statuses: []}),
          investigateWikipediaPage: async () => null,
        },
      },
    );

    const counts = res.diagnostics?.pipelineCounts;
    assert.ok(counts, 'pipelineCounts diagnostics must be populated');
    assert.equal(counts.rawRetrieved, 2);
    assert.equal(counts.dedupedUnique, 2);
    assert.equal(counts.hardConstraintViolations, 1);
    assert.equal(counts.passedValidation, 1);
    assert.equal(counts.submittedToNim, 1);
    assert.equal(counts.verifiedCount + counts.discoveryLeadCount, res.results.length);
    assert.equal(counts.verifiedCount, 0);
    assert.equal(counts.discoveryLeadCount, 1);
    assert.match(res.editorialNote || '', /0 recommendations met full multi-source and constraint verification/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
