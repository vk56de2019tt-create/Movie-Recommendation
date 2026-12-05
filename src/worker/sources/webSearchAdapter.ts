import type {ProviderStatusCategory, SourceProviderStatus} from '../../shared/types';
import {resolveRuntimeConfig, sanitizeDiagnosticDetail} from '../config';
import {kvGetJson, kvPutJson, sha256Hex} from '../db';
import type {RequestBudget, WorkerEnv} from '../env';
import {classifyMediaType, isListicleOrArticleTitle} from './candidateValidator';
import {extractYearFromText, normalizeTitleKey, sanitizeHttpUrl, stripHtml, type RawCandidate} from './types';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  provider: string;
}

const WEB_PROVIDER_TIMEOUTS: Record<string, number> = {
  'Brave Web Search': 8000,
  'Tavily Web Search': 8000,
  'Serper Web Search': 8000,
  'SearXNG Instance': 6000,
  'DuckDuckGo Web': 6000,
  'Community Web Index (Reddit)': 7000,
  'HN Web Index (Algolia)': 7000,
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

function classifyHttpFailure(
  provider: string,
  resp: Response | null,
  latencyMs: number,
  env: WorkerEnv,
): {items: WebSearchResultItem[]; status: SourceProviderStatus} {
  if (!resp) {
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
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const cfg = resolveRuntimeConfig(env).braveSearch;
  if (!cfg.configured) {
    return {
      items: [],
      status: {
        provider: 'Brave Web Search',
        category: 'web_search',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
      },
    };
  }

  const cacheKey = `cache:brave:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider: 'Brave Web Search',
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
    webTimeout('Brave Web Search'),
  );
  const latencyMs = Date.now() - started;

  if (!resp || !resp.ok) {
    return classifyHttpFailure('Brave Web Search', resp, latencyMs, env);
  }
  try {
    const json = (await resp.json()) as {
      web?: {results?: Array<{title?: string; url?: string; description?: string}>};
    };
    const items: WebSearchResultItem[] = [];
    for (const r of json.web?.results || []) {
      const safeUrl = sanitizeHttpUrl(r.url);
      if (safeUrl && r.title) {
        items.push({title: r.title, url: safeUrl, snippet: stripHtml(r.description), provider: 'Brave Web Search'});
      }
    }
    const out = {
      items,
      status: {
        provider: 'Brave Web Search',
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    return {
      items: [],
      status: {
        provider: 'Brave Web Search',
        category: 'web_search',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        latencyMs,
        detail: 'Brave Search returned malformed JSON.',
      },
    };
  }
}

async function queryTavilySearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const cfg = resolveRuntimeConfig(env).tavily;
  if (!cfg.configured) {
    return {
      items: [],
      status: {
        provider: 'Tavily Web Search',
        category: 'web_search',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
      },
    };
  }

  const cacheKey = `cache:tavily:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider: 'Tavily Web Search',
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const resp = await budget.runFetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({api_key: cfg.apiKey, query, search_depth: 'basic', max_results: 8}),
  }, webTimeout('Tavily Web Search'));
  const latencyMs = Date.now() - started;

  if (!resp || !resp.ok) {
    return classifyHttpFailure('Tavily Web Search', resp, latencyMs, env);
  }
  try {
    const json = (await resp.json()) as {
      results?: Array<{title?: string; url?: string; content?: string}>;
    };
    const items: WebSearchResultItem[] = [];
    for (const r of json.results || []) {
      const safeUrl = sanitizeHttpUrl(r.url);
      if (safeUrl && r.title) {
        items.push({title: r.title, url: safeUrl, snippet: stripHtml(r.content), provider: 'Tavily Web Search'});
      }
    }
    const out = {
      items,
      status: {
        provider: 'Tavily Web Search',
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    return {
      items: [],
      status: {
        provider: 'Tavily Web Search',
        category: 'web_search',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        latencyMs,
        detail: 'Tavily returned malformed JSON.',
      },
    };
  }
}

export async function querySerperSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const cfg = resolveRuntimeConfig(env).serper;
  if (!cfg.configured) {
    return {
      items: [],
      status: {
        provider: 'Serper Web Search',
        category: 'web_search',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
        detail: 'SERPER_API_KEY not visible to runtime.',
      },
    };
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
        provider: 'Serper Web Search',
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
  }, webTimeout('Serper Web Search'));
  const latencyMs = Date.now() - started;

  if (!resp || !resp.ok) {
    return classifyHttpFailure('Serper Web Search', resp, latencyMs, env);
  }

  try {
    const json = (await resp.json()) as {
      organic?: Array<{title?: string; link?: string; snippet?: string}>;
    };
    if (!json || typeof json !== 'object' || (json.organic !== undefined && !Array.isArray(json.organic))) {
      return {
        items: [],
        status: {
          provider: 'Serper Web Search',
          category: 'web_search',
          status: 'unavailable',
          statusCategory: 'invalid_response',
          resultCount: 0,
          httpStatus: resp.status,
          latencyMs,
          detail: 'Serper returned unexpected payload schema.',
        },
      };
    }

    const items: WebSearchResultItem[] = [];
    for (const r of json.organic || []) {
      const safeUrl = sanitizeHttpUrl(r.link);
      if (safeUrl && r.title) {
        items.push({title: r.title, url: safeUrl, snippet: stripHtml(r.snippet), provider: 'Serper Web Search'});
      }
    }
    const out = {
      items,
      status: {
        provider: 'Serper Web Search',
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    // Cache ONLY verified successful / empty responses; errors are never cached
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    return {
      items: [],
      status: {
        provider: 'Serper Web Search',
        category: 'web_search',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        httpStatus: resp.status,
        latencyMs,
        detail: 'Serper returned unparseable JSON.',
      },
    };
  }
}

async function querySearxngSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const cfg = resolveRuntimeConfig(env).searxng;
  if (!cfg.configured) {
    return {
      items: [],
      status: {
        provider: 'SearXNG Instance',
        category: 'web_search',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
      },
    };
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider: 'SearXNG Instance',
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }
  const started = Date.now();
  const resp = await budget.runFetch(`${cfg.baseUrl}/search?q=${encodeURIComponent(query)}&format=json`, {}, webTimeout('SearXNG Instance'));
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    return classifyHttpFailure('SearXNG Instance', resp, latencyMs, env);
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
    return {
      items: items.slice(0, 8),
      status: {
        provider: 'SearXNG Instance',
        category: 'web_search',
        status: items.length ? 'ok' : 'empty',
        statusCategory: items.length ? 'ok' : 'zero_results',
        resultCount: Math.min(items.length, 8),
        httpStatus: resp.status,
        latencyMs,
      },
    };
  } catch {
    return {
      items: [],
      status: {
        provider: 'SearXNG Instance',
        category: 'web_search',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        latencyMs,
      },
    };
  }
}

async function queryDuckDuckGoLite(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const cacheKey = `cache:ddg:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider: 'DuckDuckGo Web',
        category: 'web_search',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }
  const started = Date.now();
  const resp = await budget.runFetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: {Accept: 'text/html'},
  }, webTimeout('DuckDuckGo Web'));
  const latencyMs = Date.now() - started;
  if (!resp || resp.status !== 200) {
    return classifyHttpFailure('DuckDuckGo Web', resp, latencyMs, env);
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
        items.push({title, url: safeUrl, snippet: '', provider: 'DuckDuckGo Web'});
      }
    }
    const out = {
      items,
      status: {
        provider: 'DuckDuckGo Web',
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    return {
      items: [],
      status: {
        provider: 'DuckDuckGo Web',
        category: 'web_search',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        latencyMs,
      },
    };
  }
}

async function queryRedditOpenSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const cacheKey = `cache:reddit:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider: 'Community Web Index (Reddit)',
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
    webTimeout('Community Web Index (Reddit)'),
  );
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    return classifyHttpFailure('Community Web Index (Reddit)', resp, latencyMs, env);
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
        provider: 'Community Web Index (Reddit)',
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    return {
      items: [],
      status: {
        provider: 'Community Web Index (Reddit)',
        category: 'web_search',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        latencyMs,
      },
    };
  }
}

async function queryHackerNewsAlgolia(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const cacheKey = `cache:hn:v2:${await sha256Hex(query)}`;
  const cached = await kvGetJson<{items: WebSearchResultItem[]; status: SourceProviderStatus}>(env.CACHE_KV, cacheKey);
  if (cached) return cached;

  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {
        provider: 'HN Web Index (Algolia)',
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
    webTimeout('HN Web Index (Algolia)'),
  );
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    return classifyHttpFailure('HN Web Index (Algolia)', resp, latencyMs, env);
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
        provider: 'HN Web Index (Algolia)',
        category: 'web_search' as const,
        status: (items.length ? 'ok' : 'empty') as 'ok' | 'empty',
        statusCategory: (items.length ? 'ok' : 'zero_results') as ProviderStatusCategory,
        resultCount: items.length,
        httpStatus: resp.status,
        latencyMs,
      },
    };
    await kvPutJson(env.CACHE_KV, cacheKey, out, 900);
    return out;
  } catch {
    return {
      items: [],
      status: {
        provider: 'HN Web Index (Algolia)',
        category: 'web_search',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        latencyMs,
      },
    };
  }
}

/**
 * General-purpose WebSearchAdapter for discovering content outside structured entertainment catalogs.
 * Caches successful per-provider results cleanly so error/unconfigured states never poison subsequent runs.
 */
export class WebSearchAdapter {
  async searchRawSnippets(
    query: string,
    env: WorkerEnv,
    budget: RequestBudget,
  ): Promise<{items: WebSearchResultItem[]; statuses: SourceProviderStatus[]}> {
    const cfg = resolveRuntimeConfig(env);
    const statuses: SourceProviderStatus[] = [];
    const allItems: WebSearchResultItem[] = [];

    // Free, keyless community indexes are always the first choice.
    const keylessRes = await Promise.all([
      queryDuckDuckGoLite(query, env, budget),
      queryRedditOpenSearch(query, env, budget),
      queryHackerNewsAlgolia(query, env, budget),
    ]);
    for (const res of keylessRes) {
      statuses.push(res.status);
      allItems.push(...res.items);
    }

    const configuredPaidTasks: Array<Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}>> = [];
    if (cfg.braveSearch.configured) configuredPaidTasks.push(queryBraveSearch(query, env, budget));
    if (cfg.tavily.configured) configuredPaidTasks.push(queryTavilySearch(query, env, budget));
    if (cfg.serper.configured) configuredPaidTasks.push(querySerperSearch(query, env, budget));
    if (cfg.searxng.configured) configuredPaidTasks.push(querySearxngSearch(query, env, budget));

    if (configuredPaidTasks.length === 0) {
      if (!cfg.serper.configured) {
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

    // Keyed providers only supplement sparse or failed keyless results, keeping free services primary.
    if (allItems.length < 4) {
      const paidRes = await Promise.all(configuredPaidTasks);
      for (const res of paidRes) {
        statuses.push(res.status);
        allItems.push(...res.items);
      }
    } else {
      const configuredPaidNames = [
        cfg.braveSearch.configured ? 'Brave Web Search' : null,
        cfg.tavily.configured ? 'Tavily Web Search' : null,
        cfg.serper.configured ? 'Serper Web Search' : null,
        cfg.searxng.configured ? 'SearXNG Instance' : null,
      ].filter((name): name is string => Boolean(name));
      for (const name of configuredPaidNames) {
        statuses.push({
          provider: name,
          category: 'web_search',
          status: 'not_run',
          statusCategory: 'not_run',
          resultCount: 0,
          detail: 'Skipped: free keyless providers returned sufficient results.',
        });
      }
    }

    return {items: allItems, statuses};
  }

  async search(
    query: string,
    categoryHint: string,
    env: WorkerEnv,
    budget: RequestBudget,
  ): Promise<{candidates: RawCandidate[]; statuses: SourceProviderStatus[]}> {
    const {items: allItems, statuses} = await this.searchRawSnippets(query, env, budget);

    const candidates: RawCandidate[] = allItems
      .filter((item) => item.title.length >= 3 && !isListicleOrArticleTitle(item.title))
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
