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

  let wikiCalls = 0;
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
          searchWikipedia: async () => {
            wikiCalls += 1;
            return wikiCalls === 1
              ? {
                  candidates: [unverifiedLead, violatedCandidate],
                  status: {provider: 'Wikipedia', category: 'structured_catalog', status: 'ok', statusCategory: 'ok', resultCount: 2},
                }
              : emptyStatus('Wikipedia');
          },
          searchTVMaze: async () => emptyStatus('TVMaze'),
          searchWikidata: async () => emptyStatus('Wikidata'),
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

test('Animated mystery series regression: category routing, query decomposition, semantic paraphrase, avoid-mainstream, and superficial caps', async () => {
  const {resolveMediaConstraint} = await import('../src/worker/discovery/similarityEngine.ts');
  const {classifyMediaType, matchesRequestedCategory} = await import('../src/worker/sources/candidateValidator.ts');

  const query =
    'A clever animated mystery series with unusual worldbuilding, layered characters, and a slightly eerie atmosphere. Avoid obvious mainstream picks.';

  // 1) Animated mystery series classifies as animated_series and handles animated miniseries cleanly
  assert.equal(resolveMediaConstraint(query, 'everything').category, 'animated_series');
  assert.equal(
    classifyMediaType('Clover Station', 'Clover Station is an animated mystery television series set aboard a derelict weather buoy.'),
    'animated_series',
  );
  assert.equal(matchesRequestedCategory('miniseries', 'animated_series', 'animation'), true);
  assert.equal(matchesRequestedCategory('television_series', 'animated_series', 'live_action'), false);

  const intent = deterministicInterpretPrompt(query, 'animated_series', {category: 'animated_series'}, {});
  assert.ok(intent.avoid.includes('mainstream'));
  for (const q of intent.searchQueries) {
    assert.equal(/\b(?:obvious|mainstream|avoid|picks)\b/i.test(q), false, `query "${q}" must not leak avoid-mainstream phrase`);
    const words = q.toLowerCase().split(/\s+/);
    assert.equal(new Set(words).size, words.length, `query "${q}" must not repeat identical words`);
  }

  // 2) Strong paraphrase candidate (no literal "unusual worldbuilding", "layered characters", or "eerie") succeeds across dimensions
  const strongParaphrase: RawCandidate = {
    normalizedKey: 'clockwork-parish::2021',
    title: 'Clockwork Parish',
    categoryHint: 'animated_series',
    year: 2021,
    format: 'animation',
    genres: ['Animation', 'Mystery'],
    moods: [],
    themes: [],
    popularityHint: 'cult_indie',
    description:
      'Clockwork Parish is an animated television series set in a peculiar world of tidal clocktowers and cryptic rules. Two flawed investigators with morally ambiguous loyalties trace interlocking clues through an unsettling fogbound harbor.',
    sources: [
      {source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Clockwork_Parish', title: 'Clockwork Parish', verified: true},
      {source: 'TVMaze', url: 'https://www.tvmaze.com/shows/9991/clockwork-parish', title: 'Clockwork Parish', verified: true},
    ],
  };

  // 3) Obvious mainstream pick is excluded by avoidMainstream
  const mainstreamHit: RawCandidate = {
    ...strongParaphrase,
    normalizedKey: 'megahit-animated::2012',
    title: 'Megahit Animated Series',
    popularityHint: 'mainstream',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Megahit', title: 'Megahit', verified: true}],
  };

  // 4) Superficial genre-only candidate remains capped <= 28
  const genreOnlyWeak: RawCandidate = {
    normalizedKey: 'sunny-cartoons::2023',
    title: 'Sunny Pet Detectives',
    categoryHint: 'animated_series',
    year: 2023,
    format: 'animation',
    genres: ['Animation', 'Mystery'],
    moods: [],
    themes: [],
    popularityHint: 'cult_indie',
    description: 'Sunny Pet Detectives is an upbeat animated children comedy series where cheerful puppies solve snack capers at a beach resort.',
    sources: [
      {source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Sunny_Pets', title: 'Sunny Pet Detectives', verified: true},
      {source: 'TVMaze', url: 'https://www.tvmaze.com/shows/9992/sunny', title: 'Sunny Pet Detectives', verified: true},
    ],
  };

  // 5) Live-action mystery series & thin/listicle entries are excluded before ranking
  const liveActionSeries: RawCandidate = {
    normalizedKey: 'harbor-detectives::2019',
    title: 'Harbor Detectives',
    categoryHint: 'television_series',
    year: 2019,
    format: 'live_action',
    genres: ['Crime', 'Drama', 'Mystery'],
    moods: [],
    themes: [],
    popularityHint: 'cult_indie',
    description: 'Harbor Detectives is a live-action crime television series following detectives in an unsettling port town.',
    sources: [{source: 'TVMaze', url: 'https://www.tvmaze.com/shows/9993/harbor', title: 'Harbor Detectives', verified: true}],
  };
  const thinListicle: RawCandidate = {
    normalizedKey: 'list-of-animated::0',
    title: 'List of animated mystery shows',
    categoryHint: 'unknown',
    genres: ['Animation'],
    moods: [],
    themes: [],
    description: 'A directory list.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/List_of_animated', verified: true}],
  };

  const strongBreakdown = computeEvidenceScore(strongParaphrase, query, intent, emptyCtx, {category: 'animated_series'});
  assert.ok(strongBreakdown.premiseSimilarity >= 5, `expected premise match, got ${strongBreakdown.premiseSimilarity}`);
  assert.ok(strongBreakdown.genreAlignment >= 14, `expected genre alignment >= 14, got ${strongBreakdown.genreAlignment}`);
  assert.ok(strongBreakdown.narrativeSimilarity >= 5, `expected narrative paraphrase match, got ${strongBreakdown.narrativeSimilarity}`);
  assert.ok(strongBreakdown.characterSimilarity >= 5, `expected character paraphrase match, got ${strongBreakdown.characterSimilarity}`);
  assert.ok(strongBreakdown.moodAtmosphere >= 4, `expected mood paraphrase match, got ${strongBreakdown.moodAtmosphere}`);
  assert.ok((strongBreakdown.evidenceDetails || []).length >= 4, 'expected verbatim excerpts across dimensions');

  const weakBreakdown = computeEvidenceScore(genreOnlyWeak, query, intent, emptyCtx, {category: 'animated_series'});
  assert.ok(sumMatchScoreBreakdown(weakBreakdown) <= 28, `superficial animation+mystery must stay <= 28, got ${sumMatchScoreBreakdown(weakBreakdown)}`);

  // End-to-end discovery pipeline check with distinct query routing and strict filtering
  const seenProviderQueries: Record<string, string[]> = {wiki: [], tvmaze: [], wikidata: [], web: []};
  const db = {
    prepare: () => ({
      bind() { return this; },
      async all() { return {results: [], success: true, meta: {}}; },
      async first() { return null; },
      async run() { return {success: true, meta: {}}; },
    }),
  } as unknown as D1Database;

  const emptyStatus = (provider: string) => ({
    candidates: [],
    status: {provider, category: 'structured_catalog' as const, status: 'empty' as const, statusCategory: 'zero_results' as const, resultCount: 0},
  });

  const res = await executeDiscoveryMode(
    {DB: db} as never,
    'ws-anim',
    {mode: 'quick_picks', query, filters: {category: 'everything'}},
    {
      sources: {
        searchWikipedia: async (q) => {
          seenProviderQueries.wiki.push(q);
          return {
            candidates: seenProviderQueries.wiki.length === 1 ? [strongParaphrase, mainstreamHit, thinListicle] : [genreOnlyWeak],
            status: {provider: 'Wikipedia', category: 'structured_catalog', status: 'ok', statusCategory: 'ok', resultCount: 2},
          };
        },
        searchTVMaze: async (q) => {
          seenProviderQueries.tvmaze.push(q);
          return {
            candidates: [liveActionSeries],
            status: {provider: 'TVMaze', category: 'structured_catalog', status: 'ok', statusCategory: 'ok', resultCount: 1},
          };
        },
        searchWikidata: async (q) => {
          seenProviderQueries.wikidata.push(q);
          return emptyStatus('Wikidata');
        },
        searchJikan: async () => emptyStatus('Jikan (MAL)'),
        searchInternetArchive: async () => emptyStatus('Internet Archive'),
        searchOptionalTmdb: async () => ({
          candidates: [],
          status: {provider: 'TMDB (Optional)', category: 'optional_api', status: 'unconfigured', statusCategory: 'unconfigured', resultCount: 0},
        }),
        searchOptionalYouTube: async () => ({
          candidates: [],
          status: {provider: 'YouTube Data API (Optional)', category: 'optional_api', status: 'unconfigured', statusCategory: 'unconfigured', resultCount: 0},
        }),
        searchWeb: async (q) => {
          seenProviderQueries.web.push(q);
          return {candidates: [], statuses: []};
        },
        investigateWikipediaPage: async () => null,
      },
    },
  );

  // Distinct angles routed without identical repeated Wikipedia calls
  assert.equal(new Set(seenProviderQueries.wiki.map((q) => q.toLowerCase())).size, seenProviderQueries.wiki.length);
  assert.ok(seenProviderQueries.tvmaze.length >= 1);
  assert.ok(seenProviderQueries.wikidata.length >= 1);
  assert.equal(res.results.some((r) => r.title === 'Megahit Animated Series'), false, 'mainstream hit must be excluded');
  assert.equal(res.results.some((r) => r.title === 'Harbor Detectives'), false, 'live-action show must be excluded');
  assert.equal(res.results.some((r) => r.title === 'List of animated mystery shows'), false, 'listicle must be excluded');
  assert.equal(res.results[0]?.title, 'Clockwork Parish');
  assert.ok((res.results[0]?.matchScore || 0) > (res.results.find((r) => r.title === 'Sunny Pet Detectives')?.matchScore || 0) + 25);
});

test('Non-animation semantic paraphrases recognize corporate dystopia, memory loss, and nonlinear structure', () => {
  const query = 'an unsettling sci-fi thriller with unconventional structure about alienated workplace memory loss';
  const intent = deterministicInterpretPrompt(query, 'movies', {category: 'movies'}, {});
  const candidate: RawCandidate = {
    normalizedKey: 'desk-reset::2022',
    title: 'Desk Reset',
    categoryHint: 'movies',
    year: 2022,
    genres: ['Sci-Fi', 'Thriller'],
    moods: [],
    themes: [],
    description:
      'Told through a fragmented timeline, Desk Reset follows severed workers inside a soulless corporation whose wiped memory hides a foreboding conspiracy.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Desk_Reset', title: 'Desk Reset', verified: true}],
  };

  const breakdown = computeEvidenceScore(candidate, query, intent, emptyCtx, {category: 'movies'});
  assert.ok(breakdown.premiseSimilarity >= 10);
  assert.ok(breakdown.narrativeSimilarity >= 5);
  assert.ok(breakdown.moodAtmosphere >= 4);
});

test('Deep Research Stage 5 consumes Nemotron schema field "picks" without falling back unnecessarily', async () => {
  const {ensureSchema} = await import('../src/worker/db.ts');
  const {stepDeepResearch} = await import('../src/worker/discovery/deepResearch.ts');
  const {DatabaseSync} = await import('node:sqlite');
  const fs = await import('node:fs');
  const path = await import('node:path');

  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  for (const f of fs.readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  }
  const now = new Date().toISOString();
  sqlite.prepare(`INSERT INTO workspaces (id, token_hash, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`).run('ws-dr', 'h-dr', 'DR', now, now);
  sqlite.prepare(
    `INSERT INTO research_sessions (id, workspace_id, query, category, filters_json, overrides_json, status, current_stage, stage_label, interpreted_intent_json, search_plan_json, sources_status_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'in_progress', 4, 'Verifying information & cross-checking', ?, ?, ?, ?, ?)`,
  ).run(
    'sess-1',
    'ws-dr',
    'eerie animated mystery series',
    'animated_series',
    JSON.stringify({category: 'animated_series'}),
    JSON.stringify({}),
    JSON.stringify(deterministicInterpretPrompt('eerie animated mystery series', 'animated_series', {category: 'animated_series'}, {})),
    JSON.stringify({nimAnalysisOk: true, nimLatencyMs: 100}),
    JSON.stringify([{provider: 'Wikipedia', category: 'structured_catalog', status: 'ok', statusCategory: 'ok', resultCount: 1}]),
    now,
    now,
  );
  sqlite.prepare(
    `INSERT INTO research_candidates (id, session_id, workspace_id, normalized_key, title, category, year, format, genres_json, moods_json, themes_json, description, sources_json, investigated, verified, catalog_verified, constraints_verified, verification_status, unverified_constraints_json, excluded_reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 1, 'fully_verified', '[]', NULL, ?)`,
  ).run(
    'cand-1',
    'sess-1',
    'ws-dr',
    'clockwork-parish::2021',
    'Clockwork Parish',
    'animated_series',
    2021,
    'animation',
    JSON.stringify(['Animation', 'Mystery']),
    JSON.stringify(['eerie']),
    JSON.stringify(['worldbuilding']),
    'Clockwork Parish is an eerie animated mystery series set in a peculiar world of fogbound clocktowers.',
    JSON.stringify([
      {source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Clockwork_Parish', title: 'Clockwork Parish', verified: true},
      {source: 'TVMaze', url: 'https://www.tvmaze.com/shows/1/clockwork', title: 'Clockwork Parish', verified: true},
    ]),
    now,
  );

  const makeStmt = (sql: string, boundArgs: unknown[] = []) => ({
    bind(...args: unknown[]) { return makeStmt(sql, args); },
    async all<T = Record<string, unknown>>() { return {results: sqlite.prepare(sql).all(...(boundArgs as never[])) as T[], success: true, meta: {}}; },
    async first<T = Record<string, unknown>>() { return (sqlite.prepare(sql).get(...(boundArgs as never[])) as T | undefined) ?? null; },
    async run() { sqlite.prepare(sql).run(...(boundArgs as never[])); return {success: true, meta: {}}; },
    _exec() { sqlite.prepare(sql).run(...(boundArgs as never[])); },
  });
  const db = {
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: Array<{_exec?: () => void; run?: () => Promise<unknown>}>) {
      sqlite.exec('BEGIN;');
      try {
        for (const s of stmts) {
          if (s._exec) s._exec();
          else if (s.run) await s.run();
        }
        sqlite.exec('COMMIT;');
      } catch (e) {
        sqlite.exec('ROLLBACK;');
        throw e;
      }
      return [];
    },
  } as unknown as D1Database;
  await ensureSchema(db);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              executiveSummary: 'Clockwork Parish matches.',
              crossCheckNotes: ['Corroborated across Wikipedia and TVMaze.'],
              picks: [{index: 0, premiseSimilarity: 18, genreAlignment: 16, moodAtmosphere: 10}],
            }),
          },
        }],
      }),
      {status: 200, headers: {'Content-Type': 'application/json'}},
    )) as typeof fetch;

  try {
    const view = await stepDeepResearch(
      {DB: db, NVIDIA_NIM_API_KEY: 'test-key', NVIDIA_NIM_BASE_URL: 'https://integrate.api.nvidia.com/v1'} as never,
      'ws-dr',
      'sess-1',
    );
    assert.ok(view);
    assert.equal(view.status, 'completed');
    assert.equal(view.finalSynthesis?.fallbackUsed, false, 'Deep Research Stage 5 must accept schema field "picks"');
    assert.equal(view.finalSynthesis?.diagnostics?.rankingStageSuccess, true);
    assert.equal(view.finalSynthesis?.diagnostics?.pipelineCounts?.verifiedCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

