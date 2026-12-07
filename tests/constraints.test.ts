import assert from 'node:assert/strict';
import test from 'node:test';
import type {D1Database} from '@cloudflare/workers-types';
import {
  assessHardConstraints,
  checkCandidateExcluded,
  deterministicScoreAndFormat,
  recheckDiscoveredTitles,
  resolveHardConstraints,
  validateModelEvidenceScores,
} from '../src/worker/discovery/contextBuilder.ts';
import {ensureSchema} from '../src/worker/db.ts';
import {getResearchSessionView} from '../src/worker/discovery/deepResearch.ts';
import {executeDiscoveryMode} from '../src/worker/discovery/modes.ts';
import {extractReferenceTitles, extractSimilarityModifiers} from '../src/worker/discovery/similarityEngine.ts';
import type {DiscoveryFilters, DiscoveredTitle, SourceLink} from '../src/shared/types.ts';
import type {RawCandidate} from '../src/worker/sources/types.ts';

const noFilters: DiscoveryFilters = {category: 'everything'};

function makeCandidate(partial: Partial<RawCandidate> & {title: string}): RawCandidate {
  return {
    normalizedKey: `${partial.title.toLowerCase()}`,
    title: partial.title,
    categoryHint: partial.categoryHint ?? 'movies',
    year: partial.year ?? null,
    runtimeMinutes: partial.runtimeMinutes ?? null,
    country: partial.country ?? null,
    language: partial.language ?? null,
    creators: partial.creators ?? null,
    format: partial.format ?? 'unknown',
    genres: partial.genres ?? [],
    moods: partial.moods ?? [],
    themes: partial.themes ?? [],
    description: partial.description ?? '',
    popularityHint: 'cult_indie',
    sources: partial.sources ?? [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/x', verified: true}],
  };
}

test('Similar-To separates reference titles from modifiers for every required example', () => {
  assert.deepEqual(extractReferenceTitles('movies like Inception but easier to follow'), ['Inception']);
  assert.deepEqual(extractReferenceTitles('TV shows like The Office but British'), ['The Office']);
  assert.deepEqual(extractReferenceTitles('Mad Max: Fury Road, but less violent'), ['Mad Max: Fury Road']);
  assert.deepEqual(extractReferenceTitles('Reacher and Tracker, but with more humor'), ['Reacher', 'Tracker']);
  assert.deepEqual(
    extractReferenceTitles('shows like Spider-Man: Into the Spider-Verse, but darker'),
    ['Spider-Man: Into the Spider-Verse'],
  );
  assert.deepEqual(extractReferenceTitles('atmosphere of Gravity Falls but protagonist style of Reacher'), [
    'Gravity Falls',
    'Reacher',
  ]);
  assert.deepEqual(extractReferenceTitles('Knives Out with a fun ensemble'), ['Knives Out']);
  assert.deepEqual(extractReferenceTitles('Bosch, The Equalizer, and Justified, but darker'), [
    'Bosch',
    'The Equalizer',
    'Justified',
  ]);
});

test('extractSimilarityModifiers surfaces explicit user modifiers', () => {
  assert.deepEqual(extractSimilarityModifiers('The Office but British'), ['British']);
  assert.deepEqual(extractSimilarityModifiers('Inception but easier to follow'), ['easier to follow']);
  assert.deepEqual(extractSimilarityModifiers('Mad Max: Fury Road, but less violent'), ['less violent']);
  assert.deepEqual(extractSimilarityModifiers('Reacher and Tracker, but with more humor'), ['more humor']);
  assert.deepEqual(extractSimilarityModifiers('something cozy, no modifiers here'), []);
});

test('resolveHardConstraints parses decades, scoped years, runtimes, and countries', () => {
  const decade = resolveHardConstraints('sci-fi movies from the 2010s', noFilters);
  assert.equal(decade.yearMin, 2010);
  assert.equal(decade.yearMax, 2019);
  assert.ok(decade.requested.some((r) => r.includes('2010s')));
  assert.equal(decade.conflict, undefined);

  const scopedYear = resolveHardConstraints('only movies from 1994', noFilters);
  assert.equal(scopedYear.yearMin, 1994);
  assert.equal(scopedYear.yearMax, 1994);

  const unscopedYear = resolveHardConstraints('the movie 1917 is intense', noFilters);
  assert.equal(unscopedYear.yearMin, undefined);
  assert.equal(unscopedYear.yearMax, undefined);

  const runtime = resolveHardConstraints('a thriller under 100 minutes', noFilters);
  assert.equal(runtime.runtimeMaxExclusive, 100);
  assert.equal(runtime.runtimeMax, undefined);

  const filterRuntime = resolveHardConstraints('anything', {category: 'everything', runtime: 'under_90'});
  assert.equal(filterRuntime.runtimeMaxExclusive, 90);
  assert.equal(filterRuntime.runtimeMax, undefined);

  const country = resolveHardConstraints('cozy British mystery series', noFilters);
  assert.equal(country.country, 'United Kingdom');

  const plain = resolveHardConstraints('a movie for tonight', noFilters);
  assert.equal(plain.country, undefined);
  assert.equal(plain.yearMin, undefined);
  assert.equal(plain.runtimeMin, undefined);
});

test('resolveHardConstraints detects contradictions before provider calls', () => {
  const yearConflict = resolveHardConstraints('documentaries from the 2020s', {
    category: 'documentaries',
    releasePeriod: 'pre_1980',
  });
  assert.match(yearConflict.conflict || '', /Contradictory release-date constraints/);

  const runtimeConflict = resolveHardConstraints('an epic over 3 hours but under 90 minutes', noFilters);
  assert.match(runtimeConflict.conflict || '', /Contradictory runtime constraints/);
});

test('assessHardConstraints rejects violations and flags missing metadata as unverified', () => {
  const constraints = resolveHardConstraints('movies from the 2010s under 100 minutes', noFilters);

  const violating = assessHardConstraints(makeCandidate({title: 'Old Film', year: 1985, runtimeMinutes: 45}), constraints);
  assert.match(violating.violation || '', /Release year 1985/);

  const missing = assessHardConstraints(makeCandidate({title: 'Mystery Film', year: null, runtimeMinutes: null}), constraints);
  assert.equal(missing.violation, undefined);
  assert.ok(missing.unverified.includes('release year'));
  assert.ok(missing.unverified.includes('runtime'));

  const within = assessHardConstraints(makeCandidate({title: 'Recent Film', year: 2014, runtimeMinutes: 97}), constraints);
  assert.equal(within.violation, undefined);
  assert.equal(within.unverified.length, 0);

  const countryConstraints = resolveHardConstraints('a British drama', noFilters);
  const byDescription = assessHardConstraints(
    makeCandidate({title: 'London Mystery', country: null, description: 'A British crime drama set in Yorkshire.'}),
    countryConstraints,
  );
  assert.equal(byDescription.violation, undefined);
  assert.ok(byDescription.unverified.includes('country'), 'missing country metadata must be flagged unverified');

  const notBritish = assessHardConstraints(
    makeCandidate({title: 'Seoul Mystery', country: 'South Korea', description: 'A Korean thriller.'}),
    countryConstraints,
  );
  assert.match(notBritish.violation || '', /Country of production \(South Korea\) does not match/);
});

test('checkCandidateExcluded and recheckDiscoveredTitles enforce hard constraints end to end', () => {
  const constraints = resolveHardConstraints('anime from the 2020s', noFilters);
  const ctx = {
    workspaceId: 'ws-test',
    positiveSignals: [],
    negativeSignals: [],
    exclusions: [],
    hiddenItemKeys: new Set<string>(),
    watchedItemKeys: new Set<string>(),
    dislikedTitles: new Set<string>(),
    likedTitles: [] as string[],
  };

  const excluded = checkCandidateExcluded(
    makeCandidate({title: 'Old Anime', year: 1998}),
    ctx as never,
    noFilters,
    [],
    [],
    constraints,
  );
  assert.match(excluded || '', /Release year 1998/);

  const unverified = checkCandidateExcluded(
    makeCandidate({title: 'Unknown Year Anime', year: null}),
    ctx as never,
    noFilters,
    [],
    [],
    constraints,
  );
  assert.equal(unverified, null);

  const results: DiscoveredTitle[] = [
    {
      itemKey: 'old-anime',
      title: 'Old Anime',
      category: 'anime',
      year: 1998,
      runtimeMinutes: null,
      country: null,
      language: null,
      creators: null,
      format: 'animation',
      genres: ['Animation'],
      moods: [],
      themes: [],
      summary: 'A classic anime.',
      rationale: 'Retrieved evidence: synopsis supports premise.',
      fitFactors: [],
      obscurityLabel: 'Cult / Indie',
      availabilityHint: null,
      posterUrl: null,
      sources: [],
      matchScore: 20,
      confidence: 'low',
      scoreBreakdown: {
        premiseSimilarity: 20,
        genreAlignment: 0,
        narrativeSimilarity: 0,
        characterSimilarity: 0,
        moodAtmosphere: 0,
        userPreferences: 0,
        confidence: 'low',
        evidenceCount: 1,
        evidenceDetails: [],
      },
      verifiedBySources: false,
    },
  ];
  const surviving = recheckDiscoveredTitles(results, constraints);
  assert.equal(surviving.length, 0);
  assert.equal(recheckDiscoveredTitles(results, undefined).length, 1);
});

test('validateModelEvidenceScores rejects invalid, out-of-range, and empty model scores', () => {
  assert.equal(validateModelEvidenceScores({premiseSimilarity: 26}), null, 'premise max is 25');
  assert.equal(validateModelEvidenceScores({genreAlignment: -1}), null, 'negative scores are invalid');
  assert.equal(validateModelEvidenceScores({moodAtmosphere: Number.NaN}), null, 'NaN is invalid');
  assert.equal(validateModelEvidenceScores({}), null, 'empty score sets are invalid');
  const valid = validateModelEvidenceScores({premiseSimilarity: 18, characterSimilarity: 12});
  assert.deepEqual(valid, {premiseSimilarity: 18, characterSimilarity: 12});
});

test('ensureSchema upgrades existing databases with research metadata columns once', async () => {
  const executed: string[] = [];
  const stmt = (sql: string) => ({
    bind() {
      return stmt(sql);
    },
    async first() {
      if (/from workspaces/i.test(sql)) return {id: 'ws'};
      return null;
    },
    async all<T>() {
      if (/pragma table_info/i.test(sql)) {
        return {results: [{name: 'id'}, {name: 'title'}, {name: 'description'}] as T[], success: true, meta: {}};
      }
      return {results: [] as T[], success: true, meta: {}};
    },
    async run() {
      executed.push(sql);
      return {success: true, meta: {}};
    },
  });
  const db = {
    prepare: (sql: string) => stmt(sql),
    async batch(statements: unknown[]) {
      return statements;
    },
  } as unknown as D1Database;

  await ensureSchema(db);
  const alters = executed.filter((sql) => /alter table research_candidates/i.test(sql));
  assert.equal(alters.length, 4, `expected 4 ALTER statements, got: ${alters.join(' | ')}`);
  for (const column of ['genres_json', 'moods_json', 'themes_json', 'format']) {
    assert.ok(alters.some((sql) => sql.includes(column)), `missing ALTER for ${column}`);
  }

  executed.length = 0;
  await ensureSchema(db);
  assert.equal(executed.filter((sql) => /alter table/i.test(sql)).length, 0, 'compatibility migration must run once');
});

test('Deep Research restores persisted genres, moods, themes, and format on load', async () => {
  const sources: SourceLink[] = [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Cyberpunk_Edgerunners', verified: true}];
  const candidateRow = {
    id: 'cand-1',
    normalized_key: 'cyberpunk-edgerunners',
    title: 'Cyberpunk: Edgerunners',
    category: 'anime',
    year: 2022,
    runtime_minutes: 25,
    country: 'Japan',
    language: 'Japanese',
    creators: 'Studio Trigger',
    description: 'A street kid tries to survive in Night City.',
    genres_json: JSON.stringify(['Sci-Fi', 'Action']),
    moods_json: JSON.stringify(['neon', 'tragic']),
    themes_json: JSON.stringify(['transhumanism']),
    format: 'animation',
    sources_json: JSON.stringify(sources),
    investigated: 1,
    verified: 1,
    excluded_reason: null,
    match_score: 42,
    match_rationale: 'Retrieved evidence: synopsis supports premise.',
    fit_factors_json: JSON.stringify(['Premise (+20)']),
    rank_order: 1,
  };
  const sessionRow = {
    id: 'res-1',
    status: 'completed',
    current_stage: 5,
    stage_label: 'Comparing results & ranking',
    query: 'anime like Cyberpunk',
    category: 'anime',
    custom_category_detail: null,
    interpreted_intent_json: null,
    search_plan_json: null,
    sources_status_json: null,
    final_synthesis_json: null,
    error_message: null,
    subrequests_used: 5,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
  const stmt = (sql: string) => ({
    bind() {
      return stmt(sql);
    },
    async first<T>() {
      if (/from research_sessions/i.test(sql)) return sessionRow as T;
      return null as T | null;
    },
    async all<T>() {
      if (/from research_candidates/i.test(sql)) return {results: [candidateRow] as T[], success: true, meta: {}};
      if (/from research_steps/i.test(sql)) return {results: [] as T[], success: true, meta: {}};
      return {results: [] as T[], success: true, meta: {}};
    },
  });
  const env = {DB: {prepare: (sql: string) => stmt(sql)}} as never;

  const view = await getResearchSessionView(env, 'ws-test', 'res-1');
  assert.ok(view);
  const candidate = view!.candidates[0];
  assert.deepEqual(candidate.genres, ['Sci-Fi', 'Action']);
  assert.deepEqual(candidate.moods, ['neon', 'tragic']);
  assert.deepEqual(candidate.themes, ['transhumanism']);
  assert.equal(candidate.format, 'animation');
});

test('Defect C: exact runtime boundaries enforce strict inequality vs inclusive bounds', () => {
  const short30 = resolveHardConstraints('anything', {category: 'short_films', runtime: 'short_under_30'});
  assert.equal(assessHardConstraints(makeCandidate({title: '29m', runtimeMinutes: 29}), short30).violation, undefined);
  assert.match(assessHardConstraints(makeCandidate({title: '30m', runtimeMinutes: 30}), short30).violation || '', /not under 30m/);

  const under90 = resolveHardConstraints('movie under 90 minutes', {category: 'movies'});
  assert.equal(assessHardConstraints(makeCandidate({title: '89m', runtimeMinutes: 89}), under90).violation, undefined);
  assert.match(assessHardConstraints(makeCandidate({title: '90m', runtimeMinutes: 90}), under90).violation || '', /not under 90m/);

  const under120 = resolveHardConstraints('anything', {category: 'movies', runtime: 'under_120'});
  assert.equal(assessHardConstraints(makeCandidate({title: '119m', runtimeMinutes: 119}), under120).violation, undefined);
  assert.match(assessHardConstraints(makeCandidate({title: '120m', runtimeMinutes: 120}), under120).violation || '', /not under 120m/);

  const noMore100 = resolveHardConstraints('no more than 100 minutes', {category: 'movies'});
  assert.equal(assessHardConstraints(makeCandidate({title: '100m', runtimeMinutes: 100}), noMore100).violation, undefined);
  assert.match(assessHardConstraints(makeCandidate({title: '101m', runtimeMinutes: 101}), noMore100).violation || '', /exceeds 100/);

  const over120 = resolveHardConstraints('over 120 minutes', {category: 'movies'});
  assert.match(assessHardConstraints(makeCandidate({title: '120m', runtimeMinutes: 120}), over120).violation || '', /not over 120m/);
  assert.equal(assessHardConstraints(makeCandidate({title: '121m', runtimeMinutes: 121}), over120).violation, undefined);
});

test('Defect A: structured country/language metadata takes precedence over contradicting descriptions and handles ISO codes', () => {
  const britishConstraints = resolveHardConstraints('British mystery series', {category: 'television_series'});
  assert.equal(britishConstraints.country, 'United Kingdom');
  assert.equal(britishConstraints.explicit?.country, true);

  const usInLondon = makeCandidate({
    title: 'US Show Set in London',
    categoryHint: 'television_series',
    country: 'United States',
    description: 'A British-style crime mystery filmed in London, England.',
  });
  assert.match(
    assessHardConstraints(usInLondon, britishConstraints).violation || '',
    /Country of production \(United States\) does not match/,
  );

  const settingOnly = resolveHardConstraints('mystery set in London', {category: 'television_series'});
  assert.equal(settingOnly.country, undefined);

  const japaneseLanguage = resolveHardConstraints('movies in Japanese', {category: 'movies'});
  assert.equal(japaneseLanguage.language, 'Japanese');
  assert.equal(japaneseLanguage.explicit?.language, true);

  const isoJapanese = makeCandidate({title: 'Tokyo Story', language: 'ja', country: 'JP'});
  assert.equal(assessHardConstraints(isoJapanese, japaneseLanguage).violation, undefined);

  const englishJapaneseSetting = makeCandidate({
    title: 'Lost in Translation',
    language: 'en',
    description: 'A quiet drama in Tokyo about Japanese culture.',
  });
  assert.match(
    assessHardConstraints(englishJapaneseSetting, japaneseLanguage).violation || '',
    /Language \(en\) does not match/,
  );
});

test('Defect B: missing hard-constraint metadata cannot be marked verifiedBySources and verified-constraint picks sort first', async () => {
  const ctx = {
    workspaceId: 'ws-test',
    positiveSignals: [],
    negativeSignals: [],
    exclusions: [],
    hiddenItemKeys: new Set<string>(),
    watchedItemKeys: new Set<string>(),
    dislikedTitles: new Set<string>(),
    likedTitles: [],
  };
  const constraints = resolveHardConstraints('British mystery movies from the 2010s', {category: 'movies'});
  const intent = {
    moods: ['tense'],
    genres: ['Mystery'],
    themes: ['investigation'],
    narrativeStyle: [],
    characterArchetypes: [],
    obscurityTarget: 'any' as const,
    avoid: [],
    anchorTitles: [],
    searchQueries: ['british mystery'],
  };

  const missingMetadata = makeCandidate({
    title: 'Unverified High Score Mystery',
    categoryHint: 'movies',
    year: null,
    country: null,
    genres: ['Mystery', 'Thriller'],
    description: 'A tense mystery investigation with deep suspense and dramatic turns.',
    sources: [{source: 'TMDB', url: 'https://www.themoviedb.org/movie/999', title: 'Unverified High Score Mystery', verified: true}],
  });
  const verifiedMatch = makeCandidate({
    title: 'Verified Lower Score Mystery',
    categoryHint: 'movies',
    year: 2015,
    country: 'United Kingdom',
    genres: ['Mystery'],
    description: 'A tense mystery film.',
    sources: [{source: 'TMDB', url: 'https://www.themoviedb.org/movie/1000', title: 'Verified Lower Score Mystery', verified: true}],
  });

  const detResults = deterministicScoreAndFormat(
    [missingMetadata, verifiedMatch],
    'British mystery movies from the 2010s',
    intent,
    ctx as never,
    {category: 'movies'},
    'balanced',
    10,
    {},
    constraints,
  );
  assert.equal(detResults.length, 2);
  assert.equal(detResults[0].title, 'Verified Lower Score Mystery');
  assert.equal(detResults[0].verifiedBySources, true);
  assert.equal(detResults[1].title, 'Unverified High Score Mystery');
  assert.equal(detResults[1].verifiedBySources, false);
  assert.match(detResults[1].rationale, /not confirmed in retrieved metadata/);

  // Also test NIM-ranked path inside executeDiscoveryMode
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}')) as {messages?: Array<{content?: string}>};
    const prompt = body.messages?.[1]?.content || '';
    if (prompt.startsWith('Mode:')) {
      return new Response(
        JSON.stringify({choices: [{message: {content: JSON.stringify(intent)}}]}),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              picks: [
                {index: 0, premiseSimilarity: 25, genreAlignment: 20, narrativeSimilarity: 20, characterSimilarity: 15, moodAtmosphere: 15},
                {index: 1, premiseSimilarity: 12, genreAlignment: 10, narrativeSimilarity: 0, characterSimilarity: 0, moodAtmosphere: 8},
              ],
            }),
          },
        }],
      }),
      {status: 200, headers: {'Content-Type': 'application/json'}},
    );
  }) as typeof fetch;

  try {
    const db = {
      prepare: () => ({
        bind() { return this; },
        async all() { return {results: [], success: true, meta: {}}; },
        async first() { return null; },
        async run() { return {success: true, meta: {}}; },
      }),
    } as unknown as D1Database;
    const env = {
      DB: db,
      NVIDIA_NIM_API_KEY: 'test-key',
      NVIDIA_NIM_MODEL: 'nvidia/nemotron-3.5-lightning-30b-a3b',
      NVIDIA_NIM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    } as never;

    const response = await executeDiscoveryMode(
      env,
      'ws-test',
      {mode: 'quick_picks', query: 'British mystery movies from the 2010s', filters: {category: 'movies'}},
      {
        sources: {
          searchWikipedia: async () => ({candidates: [], status: {provider: 'Wikipedia', category: 'structured_catalog', status: 'empty', resultCount: 0}}),
          searchTVMaze: async () => ({candidates: [], status: {provider: 'TVMaze', category: 'structured_catalog', status: 'empty', resultCount: 0}}),
          searchJikan: async () => ({candidates: [], status: {provider: 'Jikan (MAL)', category: 'structured_catalog', status: 'empty', resultCount: 0}}),
          searchInternetArchive: async () => ({candidates: [], status: {provider: 'Internet Archive', category: 'structured_catalog', status: 'empty', resultCount: 0}}),
          searchOptionalTmdb: async () => ({
            candidates: [missingMetadata, verifiedMatch],
            status: {provider: 'TMDB (Optional)', category: 'optional_api', status: 'ok', resultCount: 2},
          }),
          searchOptionalYouTube: async () => ({candidates: [], status: {provider: 'YouTube Data API (Optional)', category: 'optional_api', status: 'unconfigured', resultCount: 0}}),
          searchWeb: async () => ({candidates: [], statuses: []}),
          investigateWikipediaPage: async () => null,
        },
      },
    );
    assert.equal(response.results.length, 2);
    assert.equal(response.results[0].title, 'Verified Lower Score Mystery');
    assert.equal(response.results[0].verifiedBySources, true);
    assert.equal(response.results[1].title, 'Unverified High Score Mystery');
    assert.equal(response.results[1].verifiedBySources, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Split catalog/constraint verification status distinguishes partial states and treats "english film" as language', async () => {
  const {computeVerificationFields} = await import('../src/shared/discoveryResults.ts');
  const {resolveMediaConstraint} = await import('../src/worker/discovery/similarityEngine.ts');

  // Split verification statuses
  assert.deepEqual(computeVerificationFields(true, []), {
    catalogVerified: true,
    constraintsVerified: true,
    verificationStatus: 'fully_verified',
    verifiedBySources: true,
    unverifiedConstraints: [],
  });
  assert.deepEqual(computeVerificationFields(true, ['runtime']), {
    catalogVerified: true,
    constraintsVerified: null,
    verificationStatus: 'catalog_verified_partial_constraints',
    verifiedBySources: false,
    unverifiedConstraints: ['runtime'],
  });
  assert.deepEqual(computeVerificationFields(false, []), {
    catalogVerified: false,
    constraintsVerified: true,
    verificationStatus: 'constraints_verified_discovery_lead',
    verifiedBySources: false,
    unverifiedConstraints: [],
  });
  assert.deepEqual(computeVerificationFields(false, ['country']), {
    catalogVerified: false,
    constraintsVerified: null,
    verificationStatus: 'discovery_lead',
    verifiedBySources: false,
    unverifiedConstraints: ['country'],
  });

  // CA047: documentaries under movies narrows cleanly without false conflict
  const ca047 = resolveMediaConstraint('documentaries only about chess', 'movies');
  assert.equal(ca047.conflict, undefined);
  assert.equal(ca047.category, 'documentaries');

  // "english film" infers language=English rather than country=United Kingdom; "British mystery" preserves UK
  const englishFilm = resolveHardConstraints('quiet english film about family', {category: 'movies'});
  assert.equal(englishFilm.language, 'English');
  assert.equal(englishFilm.country, undefined);

  const britishFilm = resolveHardConstraints('quiet British film about family', {category: 'movies'});
  assert.equal(britishFilm.country, 'United Kingdom');
});

