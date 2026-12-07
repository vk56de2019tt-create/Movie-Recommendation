import assert from 'node:assert/strict';
import test from 'node:test';
import {RequestBudget, type WorkerEnv} from '../src/worker/env.ts';
import {NimClient} from '../src/worker/nim.ts';

function makeEnv(overrides: Partial<WorkerEnv> = {}): Partial<WorkerEnv> {
  return {
    NVIDIA_NIM_API_KEY: 'test-nim-key',
    NVIDIA_NIM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    NVIDIA_NIM_MODEL: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
    ...overrides,
  };
}

test('NimClient routes roles, tracks attemptCount, and sends enable_thinking=false only on reasoning models', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{model?: string; chat_template_kwargs?: unknown}> = [];
  let callIndex = 0;

  globalThis.fetch = (async (_url, init) => {
    callIndex += 1;
    const body = JSON.parse(String(init?.body || '{}')) as {model?: string; chat_template_kwargs?: unknown};
    requests.push({model: body.model, chat_template_kwargs: body.chat_template_kwargs});
    if (callIndex === 1) {
      // First model fails with 429 so secondary reasoning model handles the request
      return new Response(JSON.stringify({error: {message: 'rate limit'}}), {status: 429});
    }
    return new Response(
      JSON.stringify({choices: [{message: {role: 'assistant', content: JSON.stringify({picks: [{index: 0}]})}}]}),
      {status: 200, headers: {'Content-Type': 'application/json'}},
    );
  }) as typeof fetch;

  try {
    const client = new NimClient(makeEnv());
    const ranking = client.forRole('ranking');
    assert.equal(ranking.activeRole, 'ranking');
    assert.equal(ranking.modelName, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');

    const res = await ranking.completeJson<{picks: Array<{index: number}>}>(
      'system',
      'user',
      new RequestBudget(10, 4),
    );
    assert.equal(res.ok, true);
    assert.equal(res.role, 'ranking');
    assert.equal(res.primaryModel, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
    assert.equal(res.modelUsed, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    assert.equal(res.fallbackModelUsed, true);
    assert.equal(res.attemptCount, 2);

    assert.equal(requests[0].model, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
    assert.deepEqual(requests[0].chat_template_kwargs, {enable_thinking: false});
    assert.equal(requests[1].model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    assert.equal(requests[1].chat_template_kwargs, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('NimClient parses valid empty JSON cleanly and rejects malformed JSON as invalid_response', async () => {
  const originalFetch = globalThis.fetch;
  let mode: 'empty' | 'malformed' = 'empty';
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{message: {content: mode === 'empty' ? '{"picks":[]}' : 'not json at all'}}],
      }),
      {status: 200, headers: {'Content-Type': 'application/json'}},
    )) as typeof fetch;

  try {
    const client = new NimClient(makeEnv()).forRole('analysis');
    const emptyRes = await client.completeJson<{picks: unknown[]}>('sys', 'usr', new RequestBudget(10, 4));
    assert.equal(emptyRes.ok, true);
    assert.deepEqual(emptyRes.data, {picks: []});

    mode = 'malformed';
    const badRes = await client.completeJson('sys', 'usr', new RequestBudget(10, 4));
    assert.equal(badRes.ok, false);
    assert.equal(badRes.errorType, 'invalid_response');
    assert.equal(badRes.statusCategory, 'invalid_response');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('NimClient handles 401 circuit breaker, 404 model fallback, 5xx retry, and timeouts cleanly', async () => {
  const originalFetch = globalThis.fetch;

  try {
    // 1) 401 opens circuit breaker on budget immediately (second call makes 0 network fetches)
    let authCalls = 0;
    globalThis.fetch = (async () => {
      authCalls += 1;
      return new Response(JSON.stringify({error: {message: 'bad key'}}), {status: 401});
    }) as typeof fetch;

    const authBudget = new RequestBudget(10, 4);
    const client = new NimClient(makeEnv()).forRole('analysis');
    const authFail1 = await client.completeJson('sys', 'usr', authBudget);
    const authFail2 = await client.completeJson('sys', 'usr', authBudget);
    assert.equal(authCalls, 1, '401 must not retry secondary model or re-fire while circuit is open');
    assert.equal(authFail1.statusCategory, 'unauthorized');
    assert.equal(authFail2.statusCategory, 'unauthorized');

    // 2) 404 on primary falls back to secondary
    let notFoundCalls = 0;
    globalThis.fetch = (async () => {
      notFoundCalls += 1;
      if (notFoundCalls === 1) return new Response('not found', {status: 404});
      return new Response(JSON.stringify({choices: [{message: {content: '{"ok":true}'}}]}), {status: 200});
    }) as typeof fetch;
    const notFoundRes = await client.completeJson<{ok: boolean}>('sys', 'usr', new RequestBudget(10, 4));
    assert.equal(notFoundRes.ok, true);
    assert.equal(notFoundRes.fallbackModelUsed, true);

    // 3) 500 retries once on primary then falls back to secondary
    let serverErrCalls = 0;
    globalThis.fetch = (async () => {
      serverErrCalls += 1;
      if (serverErrCalls <= 2) return new Response('err', {status: 500});
      return new Response(JSON.stringify({choices: [{message: {content: '{"recovered":true}'}}]}), {status: 200});
    }) as typeof fetch;
    const recovered = await client.completeJson<{recovered: boolean}>('sys', 'usr', new RequestBudget(10, 4));
    assert.equal(recovered.ok, true);
    assert.equal(recovered.attemptCount, 3);
    assert.equal(recovered.fallbackModelUsed, true);

    // 4) Fetch rejection / timeout moves cleanly across models and fails as timeout
    globalThis.fetch = (async () => {
      throw new DOMException('Aborted', 'AbortError');
    }) as typeof fetch;
    const timeoutRes = await client.completeJson('sys', 'usr', new RequestBudget(10, 4), {timeoutMs: 100});
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.errorType, 'timeout');
    assert.equal(timeoutRes.statusCategory, 'timeout');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Discovery pipeline distinguishes evidence-gate-rejected valid picks from empty picks and invalid JSON', async () => {
  const {executeDiscoveryMode} = await import('../src/worker/discovery/modes.ts');
  const {evaluateQuery} = await import('../scripts/evaluate-recommender.mjs');
  const originalFetch = globalThis.fetch;

  const unrelatedCandidate = {
    normalizedKey: 'unrelated-film::2021',
    title: 'Unrelated Film',
    categoryHint: 'movies' as const,
    year: 2021,
    runtimeMinutes: 98,
    country: 'Canada',
    language: 'English',
    creators: 'Director',
    format: 'live_action' as const,
    genres: ['Comedy'],
    moods: [],
    themes: [],
    popularityHint: 'cult_indie' as const,
    description: 'A lighthearted bakery competition in Toronto.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Unrelated_Film', title: 'Unrelated Film', verified: true}],
  };

  let rankBody = JSON.stringify({
    picks: [{index: 0, premiseSimilarity: 25, genreAlignment: 20, narrativeSimilarity: 20, characterSimilarity: 15, moodAtmosphere: 15}],
  });

  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}')) as {messages?: Array<{content?: string}>};
    const prompt = body.messages?.[1]?.content || '';
    if (prompt.startsWith('Mode:')) {
      return new Response(
        JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                moods: ['dread'],
                genres: ['Horror'],
                themes: ['submarine conspiracy'],
                narrativeStyle: [],
                characterArchetypes: [],
                obscurityTarget: 'any',
                avoid: [],
                anchorTitles: [],
                searchQueries: ['submarine horror'],
              }),
            },
          }],
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      );
    }
    return new Response(
      JSON.stringify({choices: [{message: {content: rankBody}}]}),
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
  } as never;
  const env = {
    DB: db,
    NVIDIA_NIM_API_KEY: 'test-key',
    NVIDIA_NIM_MODEL: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    NVIDIA_NIM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
  } as never;
  const emptyStatus = (provider: string) => ({
    candidates: [],
    status: {provider, category: 'structured_catalog' as const, status: 'empty' as const, statusCategory: 'zero_results' as const, resultCount: 0},
  });
  const unconfiguredStatus = (provider: string) => ({
    candidates: [],
    status: {provider, category: 'optional_api' as const, status: 'unconfigured' as const, statusCategory: 'unconfigured' as const, resultCount: 0},
  });
  const adapters = {
    sources: {
      searchWikipedia: async () => ({
        candidates: [unrelatedCandidate],
        status: {provider: 'Wikipedia', category: 'structured_catalog' as const, status: 'ok' as const, statusCategory: 'ok' as const, resultCount: 1},
      }),
      searchTVMaze: async () => emptyStatus('TVMaze'),
      searchJikan: async () => emptyStatus('Jikan (MAL)'),
      searchInternetArchive: async () => emptyStatus('Internet Archive'),
      searchOptionalTmdb: async () => unconfiguredStatus('TMDB (Optional)'),
      searchOptionalYouTube: async () => unconfiguredStatus('YouTube Data API (Optional)'),
      searchWeb: async () => ({candidates: [], statuses: []}),
      investigateWikipediaPage: async () => null,
    },
  };

  try {
    // 1) Valid index + zero evidence overlap -> valid_model_response_all_candidates_rejected_by_evidence_gate (NOT invalid_response!)
    const evGateRes = await executeDiscoveryMode(
      env,
      'ws-ev',
      {mode: 'quick_picks', query: 'bleak submarine conspiracy horror', filters: {category: 'movies'}},
      adapters,
    );
    assert.equal(evGateRes.diagnostics?.rankingStatusCategory, 'valid_model_response_all_candidates_rejected_by_evidence_gate');
    assert.equal(evGateRes.diagnostics?.nimRoleAttempts?.find((a) => a.role === 'ranking')?.ok, true);
    const evalEvGate = evaluateQuery(
      {id: 'E1', categoryGroup: 'plot_genre_taste', mode: 'quick_picks', query: 'bleak submarine conspiracy horror', filters: {category: 'movies'}, expect: {}},
      {ok: true, status: 200, latencyMs: 100, data: evGateRes},
      {nimConfigured: true},
      90000,
    );
    assert.equal(evalEvGate.automatedIntegrity.nimTechnicalFailure, false);
    assert.equal(evalEvGate.automatedIntegrity.evidenceGateRejectedAllCandidates, true);

    // 2) Valid empty picks -> zero_results
    rankBody = JSON.stringify({picks: [], noFitReason: 'None match submarine horror'});
    const emptyRes = await executeDiscoveryMode(
      env,
      'ws-empty',
      {mode: 'quick_picks', query: 'bleak submarine conspiracy horror', filters: {category: 'movies'}},
      adapters,
    );
    assert.equal(emptyRes.diagnostics?.rankingStatusCategory, 'zero_results');

    // 3) Out-of-range index -> invalid_response (actual technical failure)
    rankBody = JSON.stringify({picks: [{index: 99, premiseSimilarity: 20}]});
    const invalidIdxRes = await executeDiscoveryMode(
      env,
      'ws-bad',
      {mode: 'quick_picks', query: 'bleak submarine conspiracy horror', filters: {category: 'movies'}},
      adapters,
    );
    assert.equal(invalidIdxRes.diagnostics?.rankingStatusCategory, 'invalid_response');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('NimClient routes deep_research to nemotron 3 ultra while retaining default models for analysis, ranking, and verification', () => {
  const client = new NimClient(makeEnv());
  const deepResearch = client.forRole('deep_research');
  assert.equal(deepResearch.activeRole, 'deep_research');
  assert.equal(deepResearch.modelName, 'nvidia/nemotron-3-ultra-550b-a55b');

  const analysis = client.forRole('analysis');
  assert.equal(analysis.modelName, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');

  const ranking = client.forRole('ranking');
  assert.equal(ranking.modelName, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');

  const verification = client.forRole('verification');
  assert.equal(verification.modelName, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
});


