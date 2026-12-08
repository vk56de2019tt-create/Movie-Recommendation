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

test('NimClient routes roles, configures role-specific reasoning budgets, and tracks token telemetry', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{
    model?: string;
    chat_template_kwargs?: unknown;
    reasoning_budget?: number;
    max_tokens?: number;
  }> = [];
  let callIndex = 0;

  globalThis.fetch = (async (_url, init) => {
    callIndex += 1;
    const body = JSON.parse(String(init?.body || '{}')) as {
      model?: string;
      chat_template_kwargs?: unknown;
      reasoning_budget?: number;
      max_tokens?: number;
    };
    requests.push({
      model: body.model,
      chat_template_kwargs: body.chat_template_kwargs,
      reasoning_budget: body.reasoning_budget,
      max_tokens: body.max_tokens,
    });
    if (callIndex === 1) {
      // First model fails with 429 so secondary non-thinking model handles the request
      return new Response(JSON.stringify({error: {message: 'rate limit'}}), {status: 429});
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {role: 'assistant', content: JSON.stringify({picks: [{index: 0}]})},
          },
        ],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 45,
          total_tokens: 165,
          completion_tokens_details: {reasoning_tokens: 12},
        },
      }),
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
    assert.equal(res.finishReason, 'stop');
    assert.equal(res.promptTokens, 120);
    assert.equal(res.completionTokens, 45);
    assert.equal(res.reasoningTokens, 12);
    assert.equal(res.totalTokens, 165);

    assert.equal(requests[0].model, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
    assert.deepEqual(requests[0].chat_template_kwargs, {enable_thinking: true});
    assert.equal(typeof requests[0].reasoning_budget, 'number');
    assert.ok((requests[0].max_tokens || 0) > (requests[0].reasoning_budget || 0));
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
      searchWikidata: async () => emptyStatus('Wikidata'),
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

test('NimClient strips <think> blocks, rejects reasoning-only/truncated outputs safely, and disables thinking on verification', async () => {
  const originalFetch = globalThis.fetch;
  let scenario: 'think_wrapped' | 'reasoning_only' | 'truncated_json' | 'verification' = 'think_wrapped';
  const bodies: Array<{chat_template_kwargs?: unknown; reasoning_budget?: number; max_tokens?: number}> = [];

  globalThis.fetch = (async (_url, init) => {
    const req = JSON.parse(String(init?.body || '{}')) as {
      chat_template_kwargs?: unknown;
      reasoning_budget?: number;
      max_tokens?: number;
    };
    bodies.push(req);

    if (scenario === 'think_wrapped') {
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: '<think>secret internal thoughts {"bad":1}</think>\n```json\n{"picks":[{"index":2}]}\n```',
                reasoning_content: 'CONFIDENTIAL_TRACE_SHOULD_NEVER_SURFACE',
              },
            },
          ],
          usage: {prompt_tokens: 50, completion_tokens: 30, total_tokens: 80},
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      );
    }

    if (scenario === 'reasoning_only') {
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'length',
              message: {
                content: '',
                reasoning_content: 'SECRET_CHAIN_OF_THOUGHT {"picks":[{"index":0}]}',
              },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 1536,
            total_tokens: 1636,
            completion_tokens_details: {reasoning_tokens: 1536},
          },
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      );
    }

    if (scenario === 'truncated_json') {
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'length',
              message: {
                content: '{"picks":[{"index":0,"premiseSimila',
              },
            },
          ],
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      );
    }

    return new Response(
      JSON.stringify({
        choices: [{finish_reason: 'stop', message: {content: '{"verified":true}'}}],
      }),
      {status: 200, headers: {'Content-Type': 'application/json'}},
    );
  }) as typeof fetch;

  try {
    const client = new NimClient(makeEnv());

    // 1. Valid JSON preceded by <think>...</think>
    scenario = 'think_wrapped';
    const thinkRes = await client.forRole('analysis').completeJson<{picks: Array<{index: number}>}>(
      'sys',
      'usr',
      new RequestBudget(10, 4),
    );
    assert.equal(thinkRes.ok, true);
    assert.deepEqual(thinkRes.data, {picks: [{index: 2}]});
    assert.equal(thinkRes.reasoningEnabled, true);
    assert.equal(thinkRes.finishReason, 'stop');

    // 2. Reasoning-only exhaustion must NEVER extract JSON from reasoning_content or leak it in errorMessage
    scenario = 'reasoning_only';
    const reasonOnlyRes = await client.forRole('analysis').completeJson(
      'sys',
      'usr',
      new RequestBudget(10, 4),
    );
    assert.equal(reasonOnlyRes.ok, false);
    assert.equal(reasonOnlyRes.errorType, 'invalid_response');
    assert.equal(reasonOnlyRes.finishReason, 'length');
    assert.equal(reasonOnlyRes.reasoningTokens, 1536);
    assert.equal((reasonOnlyRes.errorMessage || '').includes('SECRET_CHAIN_OF_THOUGHT'), false);

    // 3. Truncated JSON due to length limit reports cleanly without crashing
    scenario = 'truncated_json';
    const truncRes = await client.forRole('ranking').completeJson(
      'sys',
      'usr',
      new RequestBudget(10, 4),
    );
    assert.equal(truncRes.ok, false);
    assert.equal(truncRes.errorType, 'invalid_response');
    assert.equal(truncRes.finishReason, 'length');

    // 4. Verification role explicitly sets enable_thinking=false and omits reasoning_budget
    scenario = 'verification';
    bodies.length = 0;
    const verRes = await client.forRole('verification').completeJson<{verified: boolean}>(
      'sys',
      'usr',
      new RequestBudget(10, 4),
    );
    assert.equal(verRes.ok, true);
    assert.deepEqual(verRes.data, {verified: true});
    assert.deepEqual(bodies[0].chat_template_kwargs, {enable_thinking: false});
    assert.equal(bodies[0].reasoning_budget, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});



