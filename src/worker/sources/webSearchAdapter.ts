import type {ProviderStatusCategory, SourceProviderStatus} from '../../shared/types';
import {resolveRuntimeConfig, sanitizeDiagnosticDetail} from '../config';
import {kvGetJson, kvPutJson, sha256Hex} from '../db';
import type {RequestBudget, WorkerEnv} from '../env';
import {
  classifyMediaType,
  isCleanWebSearchLead,
  isListicleOrArticleTitle,
} from './candidateValidator';
import {
  getProviderHealthSnapshot,
  recordProviderOutcome,
  shouldSkipProvider,
} from './providerHealth';
import {extractYearFromText, normalizeTitleKey, sanitizeHttpUrl, stripHtml, type RawCandidate} from './types';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  provider: string;
}

const WEB_PROVIDER_TIMEOUTS: Record<string, number> = {
  'Brave Web Search': 7000,
  'Tavily Web Search': 7000,
  'Serper Web Search': 7000,
  'SearXNG Instance': 5000,
  'DuckDuckGo Web': 3500,
  'Community Web Index (Reddit)': 2500,
  'HN Web Index (Algolia)': 3500,
};

function webTimeout(provider: string): number {
  return WEB_PROVIDER_TIMEOUTS[provider] ?? 6500;
}

function isPublicWebEndpoint(provider: string): boolean {
  return /DuckDuckGo|Reddit|Algolia|SearXNG/i.test(provider);
}

function cleanWebCandidateTitle(rawTitle: string): string {
  return rawTitle
    .replace(/\s*[-|–—]\s*(YouTube|IMDb|Wikipedia|Letterboxd|Vimeo|Rotten Tomatoes|Reddit|MUBI|TV Tropes).*$/i, '')
    .replace(/^Watch\s+/i, '')
    .trim();
}

function inferCategoryFromWebResult(title: string, url: string, snippet: string): string {
  const blob = `${title} ${url} ${snippet}`.toLowerCase();
  if (blob.includes('youtube.com/watch') || blob.includes('youtu.be/')) return 'youtube_videos';
  if (blob.includes('vimeo.com/') || blob.includes('nebula.tv/') || blob.includes('dropout.tv/')) {
    return 'online_creator_content';
  }
  return classifyMediaType(title, `${url} ${snippet}`, 'unknown');
}

const PRIMARY_FANOUT_DEADLINE_MS = 2800;
const CLEAN_LEADS_GRACE_MS = 350;

function cooldownSkippedResult(
  provider: string,
  cooldownRemainingMs: number,
): {items: WebSearchResultItem[]; status: SourceProviderStatus} {
  return {
    items: [],
    status: {
      provider,
      category: 'web_search',
      status: 'not_run',
      statusCategory: 'not_run',
      resultCount: 0,
      detail: `${provider} skipped during ${Math.ceil(cooldownRemainingMs / 1000)}s health cooldown.`,
    },
  };
}

function abortedResult(
  provider: string,
  latencyMs = 0,
): {items: WebSearchResultItem[]; status: SourceProviderStatus} {
  return {
    items: [],
    status: {
      provider,
      category: 'web_search',
      status: 'not_run',
      statusCategory: 'aborted',
      resultCount: 0,
      latencyMs,
      detail: `${provider} aborted cleanly after fan-out deadline or sufficient primary leads.`,
    },
  };
}

function classifyHttpFailure(
  provider: string,
  resp: Response | null,
  latencyMs: number,
  env: WorkerEnv,
  externalSignal?: AbortSignal,
): {items: WebSearchResultItem[]; status: SourceProviderStatus} {
  if (!resp) {
    if (externalSignal?.aborted) {
      return abortedResult(provider, latencyMs);
    }
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'unavailable',
        statusCategory: 'timeout',
        resultCount: 0,
        latencyMs,
        detail: `${provider} request timed out or network unreachable.`,
      },
    };
  }

  let statusCategory: ProviderStatusCategory = 'unreachable';
  let detail = `HTTP ${resp.status}`;
  if (isPublicWebEndpoint(provider) && (resp.status === 202 || resp.status === 403 || resp.status === 503)) {
    // Public endpoints answer with anti-bot challenges, not credential failures.
    statusCategory = 'unreachable';
    detail = `${provider} returned an anti-bot/challenge response (HTTP ${resp.status}).`;
  } else if (resp.status === 401 || resp.status === 403) {
    statusCategory = 'unauthorized';
    detail = sanitizeDiagnosticDetail(`${provider} rejected API credentials (HTTP ${resp.status}).`, env);
  } else if (resp.status === 429) {
    statusCategory = 'rate_limited';
    detail = `${provider} rate limit exceeded (HTTP 429).`;
  } else if (resp.status >= 500) {
    statusCategory = 'server_error';
    detail = `${provider} upstream error (HTTP ${resp.status}).`;
  }

  return {
    items: [],
    status: {
      provider,
      category: 'web_search',
      status: 'unavailable',
      statusCategory,
      resultCount: 0,
      httpStatus: resp.status,
      latencyMs,
      detail,
    },
  };
}

async function queryBraveSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  externalSignal?: AbortSignal,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const provider = 'Brave Web Search';
  const cfg = resolveRuntimeConfig(env).braveSearch;
  if (!cfg.configured) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
      },
    };
  }

  const health = shouldSkipProvider(provider);
  if (health.skip) {
    return cooldownSkippedResult(provider, health.cooldownRemainingMs);
  }

  const cacheKey = `cache:brave:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (externalSignal?.aborted) {
    return abortedResult(provider);
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const resp = await budget.runFetch(
    `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=8`,
    {headers: {'X-Subscription-Token': cfg.apiKey, Accept: 'application/json'}},
    webTimeout(provider),
    externalSignal,
  );
  const latencyMs = Date.now() - started;

  if (!resp || !resp.ok) {
    const failed = classifyHttpFailure(provider, resp, latencyMs, env, externalSignal);
    recordProviderOutcome(provider, failed.status.statusCategory);
    return failed;
  }
  try {
    const json = (await resp.json()) as {
      web?: {results?: Array<{title?: string; url?: string; description?: string}>};
    };
    const items: WebSearchResultItem[] = [];
    for (const r of json.web?.results || []) {
      const safeUrl = sanitizeHttpUrl(r.url);
      if (safeUrl && r.title) {
        items.push({title: r.title, url: safeUrl, snippet: stripHtml(r.description), provider});
      }
    }
    const out = {
      items,
      status: {
        provider,
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, out.status.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    const invalid = {
      items: [],
      status: {
        provider,
        category: 'web_search' as const,
        status: 'unavailable' as const,
        statusCategory: 'invalid_response' as const,
        resultCount: 0,
        latencyMs,
        detail: 'Brave Search returned malformed JSON.',
      },
    };
    recordProviderOutcome(provider, invalid.status.statusCategory);
    return invalid;
  }
}

async function queryTavilySearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  externalSignal?: AbortSignal,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const provider = 'Tavily Web Search';
  const cfg = resolveRuntimeConfig(env).tavily;
  if (!cfg.configured) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
      },
    };
  }

  const health = shouldSkipProvider(provider);
  if (health.skip) {
    return cooldownSkippedResult(provider, health.cooldownRemainingMs);
  }

  const cacheKey = `cache:tavily:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (externalSignal?.aborted) {
    return abortedResult(provider);
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const resp = await budget.runFetch(
    'https://api.tavily.com/search',
    {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({api_key: cfg.apiKey, query, search_depth: 'basic', max_results: 8}),
    },
    webTimeout(provider),
    externalSignal,
  );
  const latencyMs = Date.now() - started;

  if (!resp || !resp.ok) {
    const failed = classifyHttpFailure(provider, resp, latencyMs, env, externalSignal);
    recordProviderOutcome(provider, failed.status.statusCategory);
    return failed;
  }
  try {
    const json = (await resp.json()) as {
      results?: Array<{title?: string; url?: string; content?: string}>;
    };
    const items: WebSearchResultItem[] = [];
    for (const r of json.results || []) {
      const safeUrl = sanitizeHttpUrl(r.url);
      if (safeUrl && r.title) {
        items.push({title: r.title, url: safeUrl, snippet: stripHtml(r.content), provider});
      }
    }
    const out = {
      items,
      status: {
        provider,
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, out.status.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    const invalid = {
      items: [],
      status: {
        provider,
        category: 'web_search' as const,
        status: 'unavailable' as const,
        statusCategory: 'invalid_response' as const,
        resultCount: 0,
        latencyMs,
        detail: 'Tavily returned malformed JSON.',
      },
    };
    recordProviderOutcome(provider, invalid.status.statusCategory);
    return invalid;
  }
}

export async function querySerperSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const provider = 'Serper Web Search';
  const cfg = resolveRuntimeConfig(env).serper;
  if (!cfg.configured) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
        detail: 'SERPER_API_KEY not visible to runtime.',
      },
    };
  }

  const health = shouldSkipProvider(provider);
  if (health.skip) {
    return cooldownSkippedResult(provider, health.cooldownRemainingMs);
  }

  // Only cache valid 'ok' or 'empty' Serper responses, keyed safely without any raw secret
  const cacheKey = `cache:serper:v3:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) {
    return cached;
  }

  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const resp = await budget.runFetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-API-KEY': cfg.apiKey},
    body: JSON.stringify({q: query, num: 15}),
  }, webTimeout(provider));
  const latencyMs = Date.now() - started;

  if (!resp || !resp.ok) {
    const failed = classifyHttpFailure(provider, resp, latencyMs, env);
    recordProviderOutcome(provider, failed.status.statusCategory);
    return failed;
  }

  try {
    const json = (await resp.json()) as {
      organic?: Array<{title?: string; link?: string; snippet?: string}>;
    };
    if (!json || typeof json !== 'object' || (json.organic !== undefined && !Array.isArray(json.organic))) {
      const invalid = {
        items: [],
        status: {
          provider,
          category: 'web_search' as const,
          status: 'unavailable' as const,
          statusCategory: 'invalid_response' as const,
          resultCount: 0,
          httpStatus: resp.status,
          latencyMs,
          detail: 'Serper returned unexpected payload schema.',
        },
      };
      recordProviderOutcome(provider, invalid.status.statusCategory);
      return invalid;
    }

    const items: WebSearchResultItem[] = [];
    for (const r of json.organic || []) {
      const safeUrl = sanitizeHttpUrl(r.link);
      if (safeUrl && r.title) {
        items.push({title: r.title, url: safeUrl, snippet: stripHtml(r.snippet), provider});
      }
    }
    const out = {
      items,
      status: {
        provider,
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, out.status.statusCategory);
    // Cache ONLY verified successful / empty responses; errors are never cached
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    const invalid = {
      items: [],
      status: {
        provider,
        category: 'web_search' as const,
        status: 'unavailable' as const,
        statusCategory: 'invalid_response' as const,
        resultCount: 0,
        httpStatus: resp.status,
        latencyMs,
        detail: 'Serper returned unparseable JSON.',
      },
    };
    recordProviderOutcome(provider, invalid.status.statusCategory);
    return invalid;
  }
}

async function querySearxngSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  externalSignal?: AbortSignal,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const provider = 'SearXNG Instance';
  const cfg = resolveRuntimeConfig(env).searxng;
  if (!cfg.configured) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
      },
    };
  }
  const health = shouldSkipProvider(provider);
  if (health.skip) {
    return cooldownSkippedResult(provider, health.cooldownRemainingMs);
  }
  if (externalSignal?.aborted) {
    return abortedResult(provider);
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }
  const started = Date.now();
  const resp = await budget.runFetch(
    `${cfg.baseUrl}/search?q=${encodeURIComponent(query)}&format=json`,
    {},
    webTimeout(provider),
    externalSignal,
  );
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const failed = classifyHttpFailure(provider, resp, latencyMs, env, externalSignal);
    recordProviderOutcome(provider, failed.status.statusCategory);
    return failed;
  }
  try {
    const json = (await resp.json()) as {
      results?: Array<{title?: string; url?: string; content?: string}>;
    };
    const items: WebSearchResultItem[] = [];
    for (const r of json.results || []) {
      const safeUrl = sanitizeHttpUrl(r.url);
      if (safeUrl && r.title) {
        items.push({title: r.title, url: safeUrl, snippet: stripHtml(r.content), provider: 'SearXNG'});
      }
    }
    const out = {
      items: items.slice(0, 8),
      status: {
        provider,
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: Math.min(items.length, 8),
        httpStatus: resp.status,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, out.status.statusCategory);
    return out;
  } catch {
    const invalid = {
      items: [],
      status: {
        provider,
        category: 'web_search' as const,
        status: 'unavailable' as const,
        statusCategory: 'invalid_response' as const,
        resultCount: 0,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, invalid.status.statusCategory);
    return invalid;
  }
}

async function queryDuckDuckGoLite(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  externalSignal?: AbortSignal,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const provider = 'DuckDuckGo Web';
  const health = shouldSkipProvider(provider);
  if (health.skip) {
    return cooldownSkippedResult(provider, health.cooldownRemainingMs);
  }

  const cacheKey = `cache:ddg:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (externalSignal?.aborted) {
    return abortedResult(provider);
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }
  const started = Date.now();
  const resp = await budget.runFetch(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    {headers: {Accept: 'text/html'}},
    webTimeout(provider),
    externalSignal,
  );
  const latencyMs = Date.now() - started;
  if (!resp || resp.status !== 200) {
    const failed = classifyHttpFailure(provider, resp, latencyMs, env, externalSignal);
    recordProviderOutcome(provider, failed.status.statusCategory);
    return failed;
  }
  try {
    const html = await resp.text();
    const items: WebSearchResultItem[] = [];
    const linkRe = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match: RegExpExecArray | null;
    while ((match = linkRe.exec(html)) !== null && items.length < 6) {
      let rawUrl = match[1];
      if (rawUrl.includes('uddg=')) {
        try {
          const u = new URL(rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl);
          rawUrl = u.searchParams.get('uddg') || rawUrl;
        } catch {
          // keep rawUrl
        }
      }
      const safeUrl = sanitizeHttpUrl(rawUrl);
      const title = stripHtml(match[2]);
      if (safeUrl && title && !safeUrl.includes('duckduckgo.com')) {
        items.push({title, url: safeUrl, snippet: '', provider});
      }
    }
    const out = {
      items,
      status: {
        provider,
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, out.status.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    const invalid = {
      items: [],
      status: {
        provider,
        category: 'web_search' as const,
        status: 'unavailable' as const,
        statusCategory: 'invalid_response' as const,
        resultCount: 0,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, invalid.status.statusCategory);
    return invalid;
  }
}

async function queryRedditOpenSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  externalSignal?: AbortSignal,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const provider = 'Community Web Index (Reddit)';
  const health = shouldSkipProvider(provider);
  if (health.skip) {
    return cooldownSkippedResult(provider, health.cooldownRemainingMs);
  }

  const cacheKey = `cache:reddit:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (externalSignal?.aborted) {
    return abortedResult(provider);
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }
  const started = Date.now();
  const resp = await budget.runFetch(
    `https://www.reddit.com/search.json?q=${encodeURIComponent(query)}&limit=6&sort=relevance`,
    {headers: {Accept: 'application/json'}},
    webTimeout(provider),
    externalSignal,
  );
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const failed = classifyHttpFailure(provider, resp, latencyMs, env, externalSignal);
    recordProviderOutcome(provider, failed.status.statusCategory);
    return failed;
  }
  try {
    const json = (await resp.json()) as {
      data?: {
        children?: Array<{
          data?: {
            title?: string;
            selftext?: string;
            url?: string;
            permalink?: string;
            subreddit_name_prefixed?: string;
          };
        }>;
      };
    };
    const items: WebSearchResultItem[] = [];
    for (const child of json.data?.children || []) {
      const d = child.data;
      if (!d?.title) continue;
      const targetUrl = sanitizeHttpUrl(d.url) || (d.permalink ? `https://www.reddit.com${d.permalink}` : null);
      if (!targetUrl) continue;
      items.push({
        title: d.title,
        url: targetUrl,
        snippet: stripHtml(d.selftext || d.subreddit_name_prefixed || '').slice(0, 220),
        provider: 'Community Web Index',
      });
    }
    const out = {
      items,
      status: {
        provider,
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, out.status.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    const invalid = {
      items: [],
      status: {
        provider,
        category: 'web_search' as const,
        status: 'unavailable' as const,
        statusCategory: 'invalid_response' as const,
        resultCount: 0,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, invalid.status.statusCategory);
    return invalid;
  }
}

async function queryHackerNewsAlgolia(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  externalSignal?: AbortSignal,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const provider = 'HN Web Index (Algolia)';
  const health = shouldSkipProvider(provider);
  if (health.skip) {
    return cooldownSkippedResult(provider, health.cooldownRemainingMs);
  }

  const cacheKey = `cache:hn:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (externalSignal?.aborted) {
    return abortedResult(provider);
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider,
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }
  const started = Date.now();
  const resp = await budget.runFetch(
    `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=6`,
    {},
    webTimeout(provider),
    externalSignal,
  );
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const failed = classifyHttpFailure(provider, resp, latencyMs, env, externalSignal);
    recordProviderOutcome(provider, failed.status.statusCategory);
    return failed;
  }
  try {
    const json = (await resp.json()) as {
      hits?: Array<{title?: string; url?: string; story_text?: string; objectID?: string}>;
    };
    const items: WebSearchResultItem[] = [];
    for (const hit of json.hits || []) {
      const safeUrl = sanitizeHttpUrl(hit.url) || (hit.objectID ? `https://news.ycombinator.com/item?id=${hit.objectID}` : null);
      if (safeUrl && hit.title) {
        items.push({
          title: hit.title,
          url: safeUrl,
          snippet: stripHtml(hit.story_text || '').slice(0, 200),
          provider: 'HN Web Index',
        });
      }
    }
    const out = {
      items,
      status: {
        provider,
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, out.status.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    const invalid = {
      items: [],
      status: {
        provider,
        category: 'web_search' as const,
        status: 'unavailable' as const,
        statusCategory: 'invalid_response' as const,
        resultCount: 0,
        latencyMs,
      },
    };
    recordProviderOutcome(provider, invalid.status.statusCategory);
    return invalid;
  }
}

/**
 * General-purpose WebSearchAdapter for discovering content outside structured entertainment catalogs.
 * Prioritizes healthy primary channels, bounds tail latency via AbortController deadlines,
 * isolates provider failures via cooldowns, and reserves SERPER_API_KEY strictly for insufficient clean leads.
 */
export class WebSearchAdapter {
  async searchRawSnippets(
    query: string,
    env: WorkerEnv,
    budget: RequestBudget,
    options: {fanoutDeadlineMs?: number; cleanLeadGraceMs?: number} = {},
  ): Promise<{items: WebSearchResultItem[]; statuses: SourceProviderStatus[]}> {
    const cfg = resolveRuntimeConfig(env);
    const statuses: SourceProviderStatus[] = [];
    const allItems: WebSearchResultItem[] = [];
    const fanoutDeadlineMs = options.fanoutDeadlineMs ?? PRIMARY_FANOUT_DEADLINE_MS;
    const cleanLeadGraceMs = options.cleanLeadGraceMs ?? CLEAN_LEADS_GRACE_MS;

    type PrimaryProviderDef = {
      name: string;
      run: (signal: AbortSignal) => Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}>;
    };

    const candidates: PrimaryProviderDef[] = [];
    if (cfg.tavily.configured) candidates.push({name: 'Tavily Web Search', run: (s) => queryTavilySearch(query, env, budget, s)});
    if (cfg.braveSearch.configured) candidates.push({name: 'Brave Web Search', run: (s) => queryBraveSearch(query, env, budget, s)});
    if (cfg.searxng.configured) candidates.push({name: 'SearXNG Instance', run: (s) => querySearxngSearch(query, env, budget, s)});
    candidates.push(
      {name: 'HN Web Index (Algolia)', run: (s) => queryHackerNewsAlgolia(query, env, budget, s)},
      {name: 'DuckDuckGo Web', run: (s) => queryDuckDuckGoLite(query, env, budget, s)},
      {name: 'Community Web Index (Reddit)', run: (s) => queryRedditOpenSearch(query, env, budget, s)},
    );

    // Prioritize healthy providers ahead of providers with prior failures, and skip providers in cooldown.
    const healthByName = new Map(getProviderHealthSnapshot().map((entry) => [entry.provider, entry]));
    const activeDefs: PrimaryProviderDef[] = [];
    for (const def of candidates) {
      const check = shouldSkipProvider(def.name);
      if (check.skip) {
        statuses.push(cooldownSkippedResult(def.name, check.cooldownRemainingMs).status);
      } else {
        activeDefs.push(def);
      }
    }
    activeDefs.sort((a, b) => {
      const aFail = healthByName.get(a.name)?.consecutiveFailures ?? 0;
      const bFail = healthByName.get(b.name)?.consecutiveFailures ?? 0;
      return aFail - bFail;
    });

    if (activeDefs.length > 0) {
      const fanOutController = new AbortController();
      let cleanLeadCount = 0;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const hardTimer = setTimeout(() => fanOutController.abort(), fanoutDeadlineMs);

      const tracked = activeDefs.map((def) =>
        def
          .run(fanOutController.signal)
          .catch(() => abortedResult(def.name))
          .then((res) => {
            statuses.push(res.status);
            allItems.push(...res.items);
            cleanLeadCount = allItems.filter(isCleanWebSearchLead).length;
            if (cleanLeadCount >= 3 && !graceTimer && !fanOutController.signal.aborted) {
              graceTimer = setTimeout(() => fanOutController.abort(), cleanLeadGraceMs);
            }
            return res;
          }),
      );

      await Promise.allSettled(tracked);
      clearTimeout(hardTimer);
      if (graceTimer) clearTimeout(graceTimer);
    }

    // Last-resort Serper fallback ONLY when primary channels fail to deliver >= 3 CLEAN discovery leads.
    const cleanLeadCount = allItems.filter(isCleanWebSearchLead).length;
    if (cfg.serper.configured) {
      if (cleanLeadCount < 3) {
        const serperRes = await querySerperSearch(query, env, budget);
        statuses.push(serperRes.status);
        allItems.push(...serperRes.items);
      } else {
        statuses.push({
          provider: 'Serper Web Search',
          category: 'web_search',
          status: 'not_run',
          statusCategory: 'not_run',
          resultCount: 0,
          detail: `Serper reserved as last resort; primary search channels returned ${cleanLeadCount} clean discovery leads.`,
        });
      }
    } else {
      statuses.push({
        provider: 'Serper Web Search',
        category: 'web_search',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
        detail: 'Using keyless open web search channels.',
      });
    }

    return {items: allItems, statuses};
  }

  async search(
    query: string,
    _categoryHint: string,
    env: WorkerEnv,
    budget: RequestBudget,
  ): Promise<{candidates: RawCandidate[]; statuses: SourceProviderStatus[]}> {
    const {items: allItems, statuses} = await this.searchRawSnippets(query, env, budget);

    const candidates: RawCandidate[] = allItems
      .filter((item) => item.title.length >= 3 && !isListicleOrArticleTitle(item.title) && isCleanWebSearchLead(item))
      .slice(0, 24)
      .map((item) => {
        const cleanTitle = cleanWebCandidateTitle(item.title);
        const year = extractYearFromText(`${item.title} ${item.snippet}`);
        const inferredCat = inferCategoryFromWebResult(item.title, item.url, item.snippet);
        return {
          normalizedKey: normalizeTitleKey(cleanTitle, year),
          title: cleanTitle,
          categoryHint: inferredCat,
          year,
          format: /animat|cartoon|anime/i.test(`${item.title} ${item.snippet}`) ? 'animation' : 'unknown',
          genres: [],
          moods: [],
          themes: [],
          description: item.snippet || `Discovered via ${item.provider}.`,
          popularityHint: 'obscure_deep_cut',
          sources: [
            {
              source: item.provider,
              url: item.url,
              title: item.title,
              snippet: item.snippet.slice(0, 800),
              // Web search hits are discovery leads, not verified catalog records until corroborated
              verified: false,
            },
          ],
        };
      });

    return {candidates, statuses};
  }
}
