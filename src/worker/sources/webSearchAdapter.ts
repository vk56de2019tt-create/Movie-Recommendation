import type {SourceProviderStatus} from '../../shared/types';
import {kvGetJson, kvPutJson, sha256Hex} from '../db';
import type {RequestBudget, WorkerEnv} from '../env';
import {extractYearFromText, normalizeTitleKey, sanitizeHttpUrl, stripHtml, type RawCandidate} from './types';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  provider: string;
}

function cleanWebCandidateTitle(rawTitle: string): string {
  return rawTitle
    .replace(/\s*[-|–—]\s*(YouTube|IMDb|Wikipedia|Letterboxd|Vimeo|Rotten Tomatoes|Reddit|MUBI|TV Tropes).*$/i, '')
    .replace(/^Watch\s+/i, '')
    .trim();
}

import {classifyMediaType, isListicleOrArticleTitle} from './candidateValidator';

function inferCategoryFromWebResult(title: string, url: string, snippet: string): string {
  const blob = `${title} ${url} ${snippet}`.toLowerCase();
  if (blob.includes('youtube.com/watch') || blob.includes('youtu.be/')) return 'youtube_videos';
  if (blob.includes('vimeo.com/') || blob.includes('nebula.tv/') || blob.includes('dropout.tv/')) {
    return 'online_creator_content';
  }
  return classifyMediaType(title, `${url} ${snippet}`, 'unknown');
}

async function queryBraveSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const apiKey = (env.BRAVE_SEARCH_API_KEY || '').trim();
  if (!apiKey) {
    return {
      items: [],
      status: {provider: 'Brave Web Search', category: 'web_search', status: 'unconfigured', resultCount: 0},
    };
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {provider: 'Brave Web Search', category: 'web_search', status: 'budget_skipped', resultCount: 0},
    };
  }
  const resp = await budget.runFetch(
    `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=8`,
    {headers: {'X-Subscription-Token': apiKey, Accept: 'application/json'}},
  );
  if (!resp || !resp.ok) {
    return {
      items: [],
      status: {provider: 'Brave Web Search', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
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
    return {
      items,
      status: {
        provider: 'Brave Web Search',
        category: 'web_search',
        status: items.length ? 'ok' : 'empty',
        resultCount: items.length,
      },
    };
  } catch {
    return {
      items: [],
      status: {provider: 'Brave Web Search', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
  }
}

async function queryTavilySearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const apiKey = (env.TAVILY_API_KEY || '').trim();
  if (!apiKey) {
    return {
      items: [],
      status: {provider: 'Tavily Web Search', category: 'web_search', status: 'unconfigured', resultCount: 0},
    };
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {provider: 'Tavily Web Search', category: 'web_search', status: 'budget_skipped', resultCount: 0},
    };
  }
  const resp = await budget.runFetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({api_key: apiKey, query, search_depth: 'basic', max_results: 8}),
  });
  if (!resp || !resp.ok) {
    return {
      items: [],
      status: {provider: 'Tavily Web Search', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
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
    return {
      items,
      status: {
        provider: 'Tavily Web Search',
        category: 'web_search',
        status: items.length ? 'ok' : 'empty',
        resultCount: items.length,
      },
    };
  } catch {
    return {
      items: [],
      status: {provider: 'Tavily Web Search', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
  }
}

async function querySerperSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const apiKey = (env.SERPER_API_KEY || '').trim();
  if (!apiKey) {
    return {
      items: [],
      status: {provider: 'Serper Web Search', category: 'web_search', status: 'unconfigured', resultCount: 0},
    };
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {provider: 'Serper Web Search', category: 'web_search', status: 'budget_skipped', resultCount: 0},
    };
  }
  const resp = await budget.runFetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-API-KEY': apiKey},
    body: JSON.stringify({q: query, num: 8}),
  });
  if (!resp || !resp.ok) {
    return {
      items: [],
      status: {provider: 'Serper Web Search', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
  }
  try {
    const json = (await resp.json()) as {
      organic?: Array<{title?: string; link?: string; snippet?: string}>;
    };
    const items: WebSearchResultItem[] = [];
    for (const r of json.organic || []) {
      const safeUrl = sanitizeHttpUrl(r.link);
      if (safeUrl && r.title) {
        items.push({title: r.title, url: safeUrl, snippet: stripHtml(r.snippet), provider: 'Serper Web Search'});
      }
    }
    return {
      items,
      status: {
        provider: 'Serper Web Search',
        category: 'web_search',
        status: items.length ? 'ok' : 'empty',
        resultCount: items.length,
      },
    };
  } catch {
    return {
      items: [],
      status: {provider: 'Serper Web Search', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
  }
}

async function querySearxngSearch(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  const baseUrl = (env.SEARXNG_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    return {
      items: [],
      status: {provider: 'SearXNG Instance', category: 'web_search', status: 'unconfigured', resultCount: 0},
    };
  }
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {provider: 'SearXNG Instance', category: 'web_search', status: 'budget_skipped', resultCount: 0},
    };
  }
  const resp = await budget.runFetch(`${baseUrl}/search?q=${encodeURIComponent(query)}&format=json`);
  if (!resp || !resp.ok) {
    return {
      items: [],
      status: {provider: 'SearXNG Instance', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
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
        resultCount: Math.min(items.length, 8),
      },
    };
  } catch {
    return {
      items: [],
      status: {provider: 'SearXNG Instance', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
  }
}

/**
 * Keyless open web search sources (DuckDuckGo Lite HTML + Reddit Open Search + HN Algolia).
 * Never fabricates or simulates results if upstream blocks or returns empty.
 */
async function queryDuckDuckGoLite(
  query: string,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {provider: 'DuckDuckGo Web', category: 'web_search', status: 'budget_skipped', resultCount: 0},
    };
  }
  const resp = await budget.runFetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: {Accept: 'text/html'},
  });
  if (!resp || resp.status !== 200) {
    return {
      items: [],
      status: {
        provider: 'DuckDuckGo Web',
        category: 'web_search',
        status: 'unavailable',
        resultCount: 0,
        detail: resp ? `HTTP ${resp.status}` : 'Network timeout',
      },
    };
  }
  try {
    const html = await resp.text();
    const items: WebSearchResultItem[] = [];
    // Lightweight bounded extraction (CPU-safe for 10ms Worker limit)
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
    return {
      items,
      status: {
        provider: 'DuckDuckGo Web',
        category: 'web_search',
        status: items.length ? 'ok' : 'empty',
        resultCount: items.length,
      },
    };
  } catch {
    return {
      items: [],
      status: {provider: 'DuckDuckGo Web', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
  }
}

async function queryRedditOpenSearch(
  query: string,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {provider: 'Community Web Index (Reddit)', category: 'web_search', status: 'budget_skipped', resultCount: 0},
    };
  }
  const resp = await budget.runFetch(
    `https://www.reddit.com/search.json?q=${encodeURIComponent(query)}&limit=6&sort=relevance`,
    {headers: {Accept: 'application/json'}},
  );
  if (!resp || !resp.ok) {
    return {
      items: [],
      status: {provider: 'Community Web Index (Reddit)', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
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
    return {
      items,
      status: {
        provider: 'Community Web Index (Reddit)',
        category: 'web_search',
        status: items.length ? 'ok' : 'empty',
        resultCount: items.length,
      },
    };
  } catch {
    return {
      items: [],
      status: {provider: 'Community Web Index (Reddit)', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
  }
}

async function queryHackerNewsAlgolia(
  query: string,
  budget: RequestBudget,
): Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}> {
  if (!budget.canSpend(1)) {
    return {
      items: [],
      status: {provider: 'HN Web Index (Algolia)', category: 'web_search', status: 'budget_skipped', resultCount: 0},
    };
  }
  const resp = await budget.runFetch(
    `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=6`,
  );
  if (!resp || !resp.ok) {
    return {
      items: [],
      status: {provider: 'HN Web Index (Algolia)', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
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
    return {
      items,
      status: {
        provider: 'HN Web Index (Algolia)',
        category: 'web_search',
        status: items.length ? 'ok' : 'empty',
        resultCount: items.length,
      },
    };
  } catch {
    return {
      items: [],
      status: {provider: 'HN Web Index (Algolia)', category: 'web_search', status: 'unavailable', resultCount: 0},
    };
  }
}

/**
 * General-purpose WebSearchAdapter for discovering content outside structured entertainment catalogs
 * (web series, creator essays, niche forums, Vimeo/YouTube/independent releases).
 */
export class WebSearchAdapter {
  async searchRawSnippets(
    query: string,
    env: WorkerEnv,
    budget: RequestBudget,
  ): Promise<{items: WebSearchResultItem[]; statuses: SourceProviderStatus[]}> {
    const provSig = `${Boolean(env.BRAVE_SEARCH_API_KEY)}|${Boolean(env.TAVILY_API_KEY)}|${Boolean(env.SERPER_API_KEY)}|${Boolean(env.SEARXNG_BASE_URL)}`;
    const cacheKey = `cache:webraw:${await sha256Hex(`${query}|${provSig}`)}`;
    const cached = await kvGetJson<{items: WebSearchResultItem[]; statuses: SourceProviderStatus[]}>(env.CACHE_KV, cacheKey);
    if (cached) {
      return cached;
    }

    const tasks: Array<Promise<{items: WebSearchResultItem[]; status: SourceProviderStatus}>> = [];
    const statuses: SourceProviderStatus[] = [];

    if (env.BRAVE_SEARCH_API_KEY) tasks.push(queryBraveSearch(query, env, budget));
    if (env.TAVILY_API_KEY) tasks.push(queryTavilySearch(query, env, budget));
    if (env.SERPER_API_KEY) tasks.push(querySerperSearch(query, env, budget));
    if (env.SEARXNG_BASE_URL) tasks.push(querySearxngSearch(query, env, budget));

    tasks.push(queryDuckDuckGoLite(query, budget));
    tasks.push(queryRedditOpenSearch(query, budget));
    tasks.push(queryHackerNewsAlgolia(query, budget));

    const settled = await Promise.all(tasks);
    const allItems: WebSearchResultItem[] = [];
    for (const res of settled) {
      statuses.push(res.status);
      allItems.push(...res.items);
    }

    if (!env.BRAVE_SEARCH_API_KEY && !env.TAVILY_API_KEY && !env.SERPER_API_KEY && !env.SEARXNG_BASE_URL) {
      statuses.push({
        provider: 'Optional Search APIs (Brave/Tavily/Serper)',
        category: 'web_search',
        status: 'unconfigured',
        resultCount: 0,
        detail: 'Using keyless open web search channels.',
      });
    }

    const out = {items: allItems, statuses};
    await kvPutJson(env.CACHE_KV, cacheKey, out, 1200);
    return out;
  }

  async search(
    query: string,
    categoryHint: string,
    env: WorkerEnv,
    budget: RequestBudget,
  ): Promise<{candidates: RawCandidate[]; statuses: SourceProviderStatus[]}> {
    const provSig = `${Boolean(env.BRAVE_SEARCH_API_KEY)}|${Boolean(env.TAVILY_API_KEY)}|${Boolean(env.SERPER_API_KEY)}|${Boolean(env.SEARXNG_BASE_URL)}`;
    const cacheKey = `cache:web:${await sha256Hex(`${query}|${categoryHint}|${provSig}`)}`;
    const cached = await kvGetJson<{candidates: RawCandidate[]; statuses: SourceProviderStatus[]}>(env.CACHE_KV, cacheKey);
    if (cached) {
      return cached;
    }

    const {items: allItems, statuses} = await this.searchRawSnippets(query, env, budget);

    const candidates: RawCandidate[] = allItems
      .filter((item) => item.title.length >= 3 && !isListicleOrArticleTitle(item.title))
      .slice(0, 12)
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
              snippet: item.snippet.slice(0, 180),
              verified: true,
            },
          ],
        };
      });

    const out = {candidates, statuses};
    await kvPutJson(env.CACHE_KV, cacheKey, out, 1200);
    return out;
  }
}
