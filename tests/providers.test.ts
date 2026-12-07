import assert from 'node:assert/strict';
import test, {beforeEach} from 'node:test';
import {RequestBudget, type WorkerEnv} from '../src/worker/env.ts';
import {
  getProviderHealthSnapshot,
  recordProviderOutcome,
  resetProviderHealthState,
  shouldSkipProvider,
} from '../src/worker/sources/providerHealth.ts';
import {WebSearchAdapter} from '../src/worker/sources/webSearchAdapter.ts';

function makeEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    DB: {} as never,
    SERPER_API_KEY: 'test-serper-key',
    ...overrides,
  };
}

beforeEach(() => {
  resetProviderHealthState();
});

test('ProviderHealth opens circuit breakers on repeated failures, recovers after cooldown, and never trips on zero_results/aborted/not_run', () => {
  const t0 = 1_000_000;

  // 1) Zero results, aborted, not_run, unconfigured, budget_skipped NEVER trip breaker
  recordProviderOutcome('TVMaze', 'zero_results', t0);
  recordProviderOutcome('TVMaze', 'aborted', t0 + 1);
  recordProviderOutcome('TVMaze', 'not_run', t0 + 2);
  recordProviderOutcome('TVMaze', 'unconfigured', t0 + 3);
  recordProviderOutcome('TVMaze', 'budget_skipped', t0 + 4);
  assert.equal(shouldSkipProvider('TVMaze', t0 + 5).skip, false);

  // 2) Public web scrapers trip after 2 consecutive failures
  recordProviderOutcome('DuckDuckGo HTML', 'unreachable', t0);
  assert.equal(shouldSkipProvider('DuckDuckGo HTML', t0 + 100).skip, false, 'first failure stays open for retry');
  const tripped = recordProviderOutcome('DuckDuckGo HTML', 'timeout', t0 + 200);
  assert.equal(tripped.available, false);
  const checkSkip = shouldSkipProvider('DuckDuckGo HTML', t0 + 1000);
  assert.equal(checkSkip.skip, true, '2 consecutive scraper failures must trigger cooldown');
  assert.ok(checkSkip.cooldownRemainingMs > 0);

  // 3) After cooldown expires, recovery probe is allowed and ok resets failure streak
  const afterCooldown = tripped.cooldownUntil! + 10;
  assert.equal(shouldSkipProvider('DuckDuckGo HTML', afterCooldown).skip, false, 'cooldown expiry must allow recovery probe');
  const recovered = recordProviderOutcome('DuckDuckGo HTML', 'ok', afterCooldown + 5);
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.available, true);
  assert.equal(shouldSkipProvider('DuckDuckGo HTML', afterCooldown + 10).skip, false);

  // 4) Structured catalogs tolerate 2 failures before tripping on 3rd
  recordProviderOutcome('Wikipedia', 'timeout', t0);
  recordProviderOutcome('Wikipedia', 'timeout', t0 + 10);
  assert.equal(shouldSkipProvider('Wikipedia', t0 + 20).skip, false);
  recordProviderOutcome('Wikipedia', 'timeout', t0 + 30);
  assert.equal(shouldSkipProvider('Wikipedia', t0 + 40).skip, true);

  // Snapshot returns bounded tracked entries
  assert.ok(getProviderHealthSnapshot('DuckDuckGo HTML').length === 1);
});

test('WebSearchAdapter bounded parallel fan-out cancels slow hanging scrapers as aborted without delaying fast clean channels', async () => {
  const originalFetch = globalThis.fetch;
  const adapter = new WebSearchAdapter();
  const env = makeEnv();

  let abortedSawSignal = false;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('hn.algolia.com')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            hits: [
              {title: 'The Prisoner (1967 TV series)', url: 'https://en.wikipedia.org/wiki/The_Prisoner', objectID: '1'},
              {title: 'Twin Peaks (1990 TV series)', url: 'https://en.wikipedia.org/wiki/Twin_Peaks', objectID: '2'},
              {title: 'Severance (TV series)', url: 'https://en.wikipedia.org/wiki/Severance_(TV_series)', objectID: '3'},
            ],
          }),
          {status: 200},
        ),
      );
    }
    // Simulate a slow/hanging scraper that only settles when AbortSignal fires
    return new Promise<Response>((_resolve, reject) => {
      if (init?.signal) {
        init.signal.addEventListener('abort', () => {
          abortedSawSignal = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      }
      setTimeout(() => reject(new DOMException('Late timeout', 'AbortError')), 5000);
    });
  }) as typeof fetch;

  try {
    const started = Date.now();
    const result = await adapter.searchRawSnippets('surreal mystery series', env, new RequestBudget(12, 4));
    const elapsedMs = Date.now() - started;

    assert.ok(elapsedMs < 1500, `Expected fan-out to abort slow scrapers quickly after 3 clean leads, took ${elapsedMs}ms`);
    assert.equal(abortedSawSignal, true, 'Slow scrapers must receive abort signal');
    assert.ok(result.items.length >= 3);
    const serperStatus = result.statuses.find((s) => s.provider === 'Serper Web Search');
    assert.equal(serperStatus?.statusCategory, 'not_run');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('WebSearchAdapter still calls Serper when primary channels return 3 junk headlines rather than clean leads', async () => {
  const originalFetch = globalThis.fetch;
  const adapter = new WebSearchAdapter();
  const env = makeEnv();

  let serperCalled = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('hn.algolia.com')) {
      return new Response(
        JSON.stringify({
          hits: [
            {title: '20 Rare 1980s Sci-Fi Cartoons Nobody Talks About', url: 'https://example.com/list', objectID: '1'},
            {title: 'Boxtown on Instagram: New Teaser', url: 'https://www.instagram.com/p/abc', objectID: '2'},
            {title: 'Amazon.com: Sci-Fi Paperback ISBN 978-123', url: 'https://www.amazon.com/dp/123', objectID: '3'},
          ],
        }),
        {status: 200},
      );
    }
    if (url.includes('google.serper.dev')) {
      serperCalled += 1;
      return new Response(
        JSON.stringify({
          organic: [
            {title: 'Coherence (film)', link: 'https://en.wikipedia.org/wiki/Coherence_(film)', snippet: 'Low-budget 2013 sci-fi thriller film.'},
          ],
        }),
        {status: 200},
      );
    }
    return new Response('', {status: 404});
  }) as typeof fetch;

  try {
    const result = await adapter.searchRawSnippets('low budget sci-fi dinner party film', env, new RequestBudget(12, 4));
    assert.equal(serperCalled, 1, '3 junk headlines must NOT suppress Serper last-resort search');
    assert.ok(result.items.some((i) => i.title.includes('Coherence')));
    assert.equal(result.statuses.find((s) => s.provider === 'Serper Web Search')?.statusCategory, 'ok');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
