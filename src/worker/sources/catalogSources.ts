import type {ProviderStatusCategory, SourceProviderStatus} from '../../shared/types';
import {resolveRuntimeConfig, sanitizeDiagnosticDetail} from '../config';
import {kvGetJson, kvPutJson, sha256Hex} from '../db';
import type {RequestBudget, WorkerEnv} from '../env';
import {
  extractYearFromText,
  normalizeTitleKey,
  sanitizeHttpUrl,
  stripHtml,
  type RawCandidate,
} from './types';

import {classifyMediaType} from './candidateValidator';
import {recordProviderOutcome, shouldSkipProvider} from './providerHealth';

// Provider-specific timeouts: slow or strict endpoints get their own budget instead
// of the shared default, so one sluggish catalog cannot starve the rest of a request.
const PROVIDER_TIMEOUTS = {
  wikipedia: 9000,
  wikipediaSummary: 8000,
  wikidata: 9000,
  tvmaze: 8000,
  jikan: 4000,
  internetArchive: 9000,
  tmdb: 7000,
  youtube: 7000,
} as const;

function catalogCooldownSkipped(
  provider: string,
  category: 'structured_catalog' | 'optional_api',
  cooldownRemainingMs: number,
): {candidates: RawCandidate[]; status: SourceProviderStatus} {
  return {
    candidates: [],
    status: {
      provider,
      category,
      status: 'not_run',
      statusCategory: 'not_run',
      resultCount: 0,
      detail: `${provider} paused during ${Math.ceil(cooldownRemainingMs / 1000)}s health cooldown.`,
    },
  };
}

function catalogErrorStatus(
  provider: string,
  category: 'structured_catalog' | 'optional_api',
  resp: Response | null,
  latencyMs: number,
  env: WorkerEnv,
): SourceProviderStatus {
  if (!resp) {
    return {
      provider,
      category,
      status: 'unavailable',
      statusCategory: 'timeout',
      resultCount: 0,
      latencyMs,
    };
  }
  let statusCategory: ProviderStatusCategory = 'unreachable';
  if (resp.status === 401 || resp.status === 403) statusCategory = 'unauthorized';
  else if (resp.status === 429) statusCategory = 'rate_limited';
  else if (resp.status >= 500) statusCategory = 'server_error';
  return {
    provider,
    category,
    status: 'unavailable',
    statusCategory,
    resultCount: 0,
    httpStatus: resp.status,
    latencyMs,
    detail: sanitizeDiagnosticDetail(`HTTP ${resp.status}`, env),
  };
}

export async function searchWikipedia(
  query: string,
  _categoryHint: string,
  env: WorkerEnv,
  budget: RequestBudget,
  limit = 7,
): Promise<{candidates: RawCandidate[]; status: SourceProviderStatus}> {
  const health = shouldSkipProvider('Wikipedia');
  if (health.skip) {
    return catalogCooldownSkipped('Wikipedia', 'structured_catalog', health.cooldownRemainingMs);
  }
  const cacheKey = `cache:wiki:v4:${await sha256Hex(`${query}|${limit}`)}`;
  const cached = await kvGetJson<RawCandidate[]>(env.CACHE_KV, cacheKey);
  if (cached) {
    return {
      candidates: cached,
      status: {
        provider: 'Wikipedia',
        category: 'structured_catalog',
        status: cached.length ? 'ok' : 'empty',
        statusCategory: cached.length ? 'ok' : 'zero_results',
        resultCount: cached.length,
      },
    };
  }
  if (!budget.canSpend(1)) {
    return {
      candidates: [],
      status: {
        provider: 'Wikipedia',
        category: 'structured_catalog',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${limit}&format=json&origin=*`;
  const resp = await budget.runFetch(url, {}, PROVIDER_TIMEOUTS.wikipedia);
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const errStatus = catalogErrorStatus('Wikipedia', 'structured_catalog', resp, latencyMs, env);
    recordProviderOutcome('Wikipedia', errStatus.statusCategory);
    return {
      candidates: [],
      status: errStatus,
    };
  }

  try {
    const json = (await resp.json()) as {
      query?: {search?: Array<{title: string; snippet: string; pageid: number}>};
    };
    const rows = json.query?.search || [];
    const candidates: RawCandidate[] = rows
      .filter(
        (r) =>
          !/^(List of |Lists of |Category:|Template:|Portal:|Index of |Outline of )/i.test(r.title) &&
          !/\((?:disambiguation|franchise|soundtrack|TV episode|episode)\)/i.test(r.title),
      )
      .map((r) => {
        const cleanSnippet = stripHtml(r.snippet);
        const cleanTitle = r.title
          .replace(
            /\s*\((?:\d{4}\s+)?(?:(?:american|british|canadian|australian|japanese|korean|south\s+korean|french|german|italian|spanish|indian|irish|danish|swedish|norwegian|mexican|brazilian|chinese)\s+)?(?:film|TV series|television series|miniseries|animated series|anime|web series|documentary|short film)\)\s*$/i,
            '',
          )
          .trim();
        const year = extractYearFromText(`${r.title} ${cleanSnippet}`);
        const pageUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`;
        // Do NOT default unknown Wikipedia entries to 'movies'
        const inferredCat = classifyMediaType(r.title, cleanSnippet, 'unknown');
        const isAnim = /animat|cartoon|anime|stop-motion|cel/i.test(`${r.title} ${cleanSnippet}`);
        return {
          normalizedKey: normalizeTitleKey(cleanTitle, year),
          title: cleanTitle,
          categoryHint: inferredCat,
          year,
          format: isAnim ? 'animation' : 'unknown',
          genres: [],
          moods: [],
          themes: [],
          description: cleanSnippet,
          popularityHint: 'unknown',
          sources: [
            {
              source: 'Wikipedia',
              url: pageUrl,
              title: r.title,
              snippet: cleanSnippet,
              verified: true,
            },
          ],
        };
      });

    const outStatus: SourceProviderStatus = {
      provider: 'Wikipedia',
      category: 'structured_catalog',
      status: candidates.length ? 'ok' : 'empty',
      statusCategory: candidates.length ? 'ok' : 'zero_results',
      resultCount: candidates.length,
      httpStatus: resp.status,
      latencyMs,
    };
    recordProviderOutcome('Wikipedia', outStatus.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, candidates, 1800);
    return {
      candidates,
      status: outStatus,
    };
  } catch {
    recordProviderOutcome('Wikipedia', 'invalid_response');
    return {
      candidates: [],
      status: {
        provider: 'Wikipedia',
        category: 'structured_catalog',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        httpStatus: resp.status,
        latencyMs,
      },
    };
  }
}

export async function investigateWikipediaPage(
  pageTitle: string,
  env: WorkerEnv,
  budget: RequestBudget,
): Promise<{extract: string; image?: string | null; url: string} | null> {
  const cleanSegment = encodeURIComponent(pageTitle.replace(/ /g, '_'));
  const cacheKey = `cache:wikisum:v2:${await sha256Hex(cleanSegment)}`;
  const cached = await kvGetJson<{extract: string; image?: string | null; url: string}>(env.CACHE_KV, cacheKey);
  if (cached) {
    return cached;
  }
  if (!budget.canSpend(1)) {
    return null;
  }
  const resp = await budget.runFetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${cleanSegment}`, {}, PROVIDER_TIMEOUTS.wikipediaSummary);
  if (!resp || !resp.ok) {
    return null;
  }
  try {
    const data = (await resp.json()) as {
      extract?: string;
      thumbnail?: {source?: string};
      content_urls?: {desktop?: {page?: string}};
    };
    if (!data.extract) {
      return null;
    }
    const result = {
      extract: data.extract,
      image: sanitizeHttpUrl(data.thumbnail?.source),
      url: sanitizeHttpUrl(data.content_urls?.desktop?.page) || `https://en.wikipedia.org/wiki/${cleanSegment}`,
    };
    await kvPutJson(env.CACHE_KV, cacheKey, result, 3600);
    return result;
  } catch {
    return null;
  }
}

export async function searchWikidata(
  query: string,
  categoryHint: string,
  env: WorkerEnv,
  budget: RequestBudget,
  limit = 6,
): Promise<{candidates: RawCandidate[]; status: SourceProviderStatus}> {
  const health = shouldSkipProvider('Wikidata');
  if (health.skip) {
    return catalogCooldownSkipped('Wikidata', 'structured_catalog', health.cooldownRemainingMs);
  }
  const cacheKey = `cache:wd:v2:${await sha256Hex(`${query}|${limit}`)}`;
  const cached = await kvGetJson<RawCandidate[]>(env.CACHE_KV, cacheKey);
  if (cached) {
    return {
      candidates: cached,
      status: {
        provider: 'Wikidata',
        category: 'structured_catalog',
        status: cached.length ? 'ok' : 'empty',
        statusCategory: cached.length ? 'ok' : 'zero_results',
        resultCount: cached.length,
      },
    };
  }
  if (!budget.canSpend(1)) {
    return {
      candidates: [],
      status: {
        provider: 'Wikidata',
        category: 'structured_catalog',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(query)}&language=en&type=item&limit=${limit}&format=json&origin=*`;
  const resp = await budget.runFetch(url, {}, PROVIDER_TIMEOUTS.wikidata);
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const errStatus = catalogErrorStatus('Wikidata', 'structured_catalog', resp, latencyMs, env);
    recordProviderOutcome('Wikidata', errStatus.statusCategory);
    return {
      candidates: [],
      status: errStatus,
    };
  }

  try {
    const json = (await resp.json()) as {
      search?: Array<{id: string; label: string; description?: string; concepturi?: string}>;
    };
    const watchableRe = /film|movie|series|anime|cartoon|documentary|animation|short|television|video|special|comedy/i;
    const rows = (json.search || []).filter((item) => watchableRe.test(item.description || ''));
    const candidates: RawCandidate[] = rows.map((item) => {
      const desc = item.description || '';
      const year = extractYearFromText(desc);
      const inferred = classifyMediaType(item.label, desc, 'unknown');
      return {
        normalizedKey: normalizeTitleKey(item.label, year),
        title: item.label,
        categoryHint: inferred,
        year,
        format: /animat|cartoon|anime/i.test(desc) ? 'animation' : 'unknown',
        genres: [],
        moods: [],
        themes: [],
        description: desc,
        popularityHint: 'unknown',
        sources: [
          {
            source: 'Wikidata',
            url: sanitizeHttpUrl(item.concepturi) || `https://www.wikidata.org/wiki/${item.id}`,
            title: item.label,
            snippet: desc,
            verified: true,
          },
        ],
      };
    });

    const outStatus: SourceProviderStatus = {
      provider: 'Wikidata',
      category: 'structured_catalog',
      status: candidates.length ? 'ok' : 'empty',
      statusCategory: candidates.length ? 'ok' : 'zero_results',
      resultCount: candidates.length,
      httpStatus: resp.status,
      latencyMs,
    };
    recordProviderOutcome('Wikidata', outStatus.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, candidates, 1800);
    return {
      candidates,
      status: outStatus,
    };
  } catch {
    recordProviderOutcome('Wikidata', 'invalid_response');
    return {
      candidates: [],
      status: {
        provider: 'Wikidata',
        category: 'structured_catalog',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        httpStatus: resp.status,
        latencyMs,
      },
    };
  }
}

export async function searchTVMaze(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  limit = 6,
): Promise<{candidates: RawCandidate[]; status: SourceProviderStatus}> {
  const health = shouldSkipProvider('TVMaze');
  if (health.skip) {
    return catalogCooldownSkipped('TVMaze', 'structured_catalog', health.cooldownRemainingMs);
  }
  const cacheKey = `cache:tvmaze:v2:${await sha256Hex(`${query}|${limit}`)}`;
  const cached = await kvGetJson<RawCandidate[]>(env.CACHE_KV, cacheKey);
  if (cached) {
    return {
      candidates: cached,
      status: {
        provider: 'TVMaze',
        category: 'structured_catalog',
        status: cached.length ? 'ok' : 'empty',
        statusCategory: cached.length ? 'ok' : 'zero_results',
        resultCount: cached.length,
      },
    };
  }
  if (!budget.canSpend(1)) {
    return {
      candidates: [],
      status: {
        provider: 'TVMaze',
        category: 'structured_catalog',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const resp = await budget.runFetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(query)}`, {}, PROVIDER_TIMEOUTS.tvmaze);
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const errStatus = catalogErrorStatus('TVMaze', 'structured_catalog', resp, latencyMs, env);
    recordProviderOutcome('TVMaze', errStatus.statusCategory);
    return {
      candidates: [],
      status: errStatus,
    };
  }

  try {
    const rows = (await resp.json()) as Array<{
      show: {
        name: string;
        type?: string;
        language?: string;
        genres?: string[];
        averageRuntime?: number;
        premiered?: string;
        url?: string;
        officialSite?: string;
        network?: {country?: {name?: string}};
        webChannel?: {name?: string; country?: {name?: string}};
        image?: {medium?: string};
        summary?: string;
      };
    }>;

    const candidates: RawCandidate[] = rows.slice(0, limit).map(({show}) => {
      const year = extractYearFromText(show.premiered);
      const summary = stripHtml(show.summary);
      const isAnim = (show.type || '').toLowerCase() === 'animation' || (show.genres || []).some((g) => /anime|animation/i.test(g));
      const webName = (show.webChannel?.name || '').toLowerCase();
      const isIndieWebChannel = Boolean(show.webChannel) && /\b(youtube|vimeo|nebula|dropout|twitch|rooster teeth|newgrounds)\b/i.test(webName);
      const cat =
        show.type === 'Animation'
          ? 'animated_series'
          : show.type === 'Documentary'
            ? 'documentaries'
            : isIndieWebChannel
              ? 'web_series'
              : 'television_series';
      return {
        normalizedKey: normalizeTitleKey(show.name, year),
        title: show.name,
        categoryHint: cat,
        year,
        runtimeMinutes: show.averageRuntime ?? null,
        country: show.network?.country?.name || show.webChannel?.country?.name || null,
        language: show.language || null,
        format: isAnim ? 'animation' : 'live_action',
        genres: show.genres || [],
        moods: [],
        themes: [],
        description: summary || `${show.type || 'Series'} (${show.language || 'Unknown language'})`,
        posterUrl: sanitizeHttpUrl(show.image?.medium),
        popularityHint: 'unknown',
        sources: [
          {
            source: 'TVMaze',
            url: sanitizeHttpUrl(show.url) || 'https://www.tvmaze.com',
            title: show.name,
            snippet: summary.slice(0, 1000),
            verified: true,
          },
        ],
      };
    });

    const outStatus: SourceProviderStatus = {
      provider: 'TVMaze',
      category: 'structured_catalog',
      status: candidates.length ? 'ok' : 'empty',
      statusCategory: candidates.length ? 'ok' : 'zero_results',
      resultCount: candidates.length,
      httpStatus: resp.status,
      latencyMs,
    };
    recordProviderOutcome('TVMaze', outStatus.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, candidates, 1800);
    return {
      candidates,
      status: outStatus,
    };
  } catch {
    recordProviderOutcome('TVMaze', 'invalid_response');
    return {
      candidates: [],
      status: {
        provider: 'TVMaze',
        category: 'structured_catalog',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        httpStatus: resp.status,
        latencyMs,
      },
    };
  }
}

export async function searchJikan(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  limit = 6,
): Promise<{candidates: RawCandidate[]; status: SourceProviderStatus}> {
  const health = shouldSkipProvider('Jikan (MAL)');
  if (health.skip) {
    return catalogCooldownSkipped('Jikan (MAL)', 'structured_catalog', health.cooldownRemainingMs);
  }
  const cacheKey = `cache:jikan:v2:${await sha256Hex(`${query}|${limit}`)}`;
  const cached = await kvGetJson<RawCandidate[]>(env.CACHE_KV, cacheKey);
  if (cached) {
    return {
      candidates: cached,
      status: {
        provider: 'Jikan (MAL)',
        category: 'structured_catalog',
        status: cached.length ? 'ok' : 'empty',
        statusCategory: cached.length ? 'ok' : 'zero_results',
        resultCount: cached.length,
      },
    };
  }
  if (!budget.canSpend(1)) {
    return {
      candidates: [],
      status: {
        provider: 'Jikan (MAL)',
        category: 'structured_catalog',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const resp = await budget.runFetch(
    `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(query)}&limit=${limit}&sfw=true`,
    {},
    PROVIDER_TIMEOUTS.jikan,
  );
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const errStatus = catalogErrorStatus('Jikan (MAL)', 'structured_catalog', resp, latencyMs, env);
    recordProviderOutcome('Jikan (MAL)', errStatus.statusCategory);
    return {
      candidates: [],
      status: errStatus,
    };
  }

  try {
    const json = (await resp.json()) as {
      data?: Array<{
        mal_id: number;
        url: string;
        title: string;
        title_english?: string;
        type?: string;
        episodes?: number;
        duration?: string;
        year?: number;
        aired?: {from?: string};
        members?: number;
        synopsis?: string;
        studios?: Array<{name: string}>;
        genres?: Array<{name: string}>;
        themes?: Array<{name: string}>;
        images?: {jpg?: {image_url?: string}};
      }>;
    };
    const candidates: RawCandidate[] = (json.data || []).map((a) => {
      const displayTitle = a.title_english || a.title;
      const year = a.year || extractYearFromText(a.aired?.from);
      const durMatch = a.duration?.match(/(\d+)\s*min/);
      const runtime = durMatch ? parseInt(durMatch[1], 10) : null;
      const members = a.members || 0;
      const obscurity = members > 300000 ? 'mainstream' : members > 40000 ? 'cult_indie' : 'obscure_deep_cut';
      return {
        normalizedKey: normalizeTitleKey(displayTitle, year),
        title: displayTitle,
        categoryHint: a.type === 'Movie' ? 'movies' : 'anime',
        year,
        runtimeMinutes: runtime,
        country: 'Japan',
        language: 'Japanese',
        creators: a.studios?.map((s) => s.name).join(', ') || null,
        format: 'animation',
        genres: (a.genres || []).map((g) => g.name),
        moods: [],
        themes: (a.themes || []).map((t) => t.name),
        description: (a.synopsis || '').replace(/\[Written by MAL Rewrite\]/gi, '').trim(),
        posterUrl: sanitizeHttpUrl(a.images?.jpg?.image_url),
        popularityHint: obscurity,
        sources: [
          {
            source: 'Jikan / MyAnimeList',
            url: sanitizeHttpUrl(a.url) || `https://myanimelist.net/anime/${a.mal_id}`,
            title: displayTitle,
            snippet: (a.synopsis || '').slice(0, 1000),
            verified: true,
          },
        ],
      };
    });

    const outStatus: SourceProviderStatus = {
      provider: 'Jikan (MAL)',
      category: 'structured_catalog',
      status: candidates.length ? 'ok' : 'empty',
      statusCategory: candidates.length ? 'ok' : 'zero_results',
      resultCount: candidates.length,
      httpStatus: resp.status,
      latencyMs,
    };
    recordProviderOutcome('Jikan (MAL)', outStatus.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, candidates, 1800);
    return {
      candidates,
      status: outStatus,
    };
  } catch {
    recordProviderOutcome('Jikan (MAL)', 'invalid_response');
    return {
      candidates: [],
      status: {
        provider: 'Jikan (MAL)',
        category: 'structured_catalog',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        httpStatus: resp.status,
        latencyMs,
      },
    };
  }
}

export async function searchInternetArchive(
  query: string,
  categoryHint: string,
  env: WorkerEnv,
  budget: RequestBudget,
  limit = 6,
): Promise<{candidates: RawCandidate[]; status: SourceProviderStatus}> {
  const health = shouldSkipProvider('Internet Archive');
  if (health.skip) {
    return catalogCooldownSkipped('Internet Archive', 'structured_catalog', health.cooldownRemainingMs);
  }
  const cacheKey = `cache:ia:v2:${await sha256Hex(`${query}|${limit}`)}`;
  const cached = await kvGetJson<RawCandidate[]>(env.CACHE_KV, cacheKey);
  if (cached) {
    return {
      candidates: cached,
      status: {
        provider: 'Internet Archive',
        category: 'structured_catalog',
        status: cached.length ? 'ok' : 'empty',
        statusCategory: cached.length ? 'ok' : 'zero_results',
        resultCount: cached.length,
      },
    };
  }
  if (!budget.canSpend(1)) {
    return {
      candidates: [],
      status: {
        provider: 'Internet Archive',
        category: 'structured_catalog',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const lucene = `(${query.replace(/["()]/g, ' ')}) AND mediatype:movies`;
  const url =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(lucene)}` +
    `&fl[]=identifier&fl[]=title&fl[]=description&fl[]=year&fl[]=creator&fl[]=subject&rows=${limit}&page=1&output=json`;

  const started = Date.now();
  const resp = await budget.runFetch(url, {}, PROVIDER_TIMEOUTS.internetArchive);
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const errStatus = catalogErrorStatus('Internet Archive', 'structured_catalog', resp, latencyMs, env);
    recordProviderOutcome('Internet Archive', errStatus.statusCategory);
    return {
      candidates: [],
      status: errStatus,
    };
  }

  try {
    const json = (await resp.json()) as {
      response?: {
        docs?: Array<{
          identifier: string;
          title?: string;
          description?: string | string[];
          year?: string | number;
          creator?: string | string[];
          subject?: string | string[];
        }>;
      };
    };
    const docs = json.response?.docs || [];
    const candidates: RawCandidate[] = docs
      .filter((d) => Boolean(d.title))
      .map((d) => {
        const title = String(d.title).trim();
        const desc = Array.isArray(d.description) ? d.description.join(' ') : String(d.description || '');
        const cleanDesc = stripHtml(desc).slice(0, 2000);
        const yearNum = d.year ? parseInt(String(d.year), 10) : extractYearFromText(cleanDesc);
        const year = yearNum && yearNum > 1890 && yearNum <= 2030 ? yearNum : null;
        const subjects = Array.isArray(d.subject) ? d.subject : d.subject ? [d.subject] : [];
        const creators = Array.isArray(d.creator) ? d.creator.join(', ') : d.creator || null;
        const textBlob = `${title} ${cleanDesc} ${subjects.join(' ')}`;
        const inferred = classifyMediaType(title, textBlob, 'unknown');
        return {
          normalizedKey: normalizeTitleKey(title, year),
          title,
          categoryHint: inferred,
          year,
          creators,
          format: /cartoon|animat/i.test(textBlob) ? 'animation' : 'unknown',
          genres: subjects.slice(0, 4),
          moods: [],
          themes: [],
          description: cleanDesc || 'Archival moving-image title preserved on Internet Archive.',
          popularityHint: 'obscure_deep_cut',
          sources: [
            {
              source: 'Internet Archive',
              url: `https://archive.org/details/${encodeURIComponent(d.identifier)}`,
              title,
              snippet: cleanDesc.slice(0, 1000),
              verified: true,
            },
          ],
        };
      });

    const outStatus: SourceProviderStatus = {
      provider: 'Internet Archive',
      category: 'structured_catalog',
      status: candidates.length ? 'ok' : 'empty',
      statusCategory: candidates.length ? 'ok' : 'zero_results',
      resultCount: candidates.length,
      httpStatus: resp.status,
      latencyMs,
    };
    recordProviderOutcome('Internet Archive', outStatus.statusCategory);
    await kvPutJson(env.CACHE_KV, cacheKey, candidates, 1800);
    return {
      candidates,
      status: outStatus,
    };
  } catch {
    recordProviderOutcome('Internet Archive', 'invalid_response');
    return {
      candidates: [],
      status: {
        provider: 'Internet Archive',
        category: 'structured_catalog',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        httpStatus: resp.status,
        latencyMs,
      },
    };
  }
}

export async function searchOptionalTmdb(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  limit = 6,
): Promise<{candidates: RawCandidate[]; status: SourceProviderStatus}> {
  const cfg = resolveRuntimeConfig(env).tmdb;
  if (!cfg.configured) {
    return {
      candidates: [],
      status: {
        provider: 'TMDB (Optional)',
        category: 'optional_api',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
        detail: 'TMDB_API_KEY not configured; optional enrichment disabled.',
      },
    };
  }
  const health = shouldSkipProvider('TMDB (Optional)');
  if (health.skip) {
    return catalogCooldownSkipped('TMDB (Optional)', 'optional_api', health.cooldownRemainingMs);
  }
  if (!budget.canSpend(1)) {
    return {
      candidates: [],
      status: {
        provider: 'TMDB (Optional)',
        category: 'optional_api',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const resp = await budget.runFetch(
    `https://api.themoviedb.org/3/search/multi?api_key=${encodeURIComponent(cfg.apiKey)}&query=${encodeURIComponent(query)}&include_adult=false`,
    {},
    PROVIDER_TIMEOUTS.tmdb,
  );
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const errStatus = catalogErrorStatus('TMDB (Optional)', 'optional_api', resp, latencyMs, env);
    recordProviderOutcome('TMDB (Optional)', errStatus.statusCategory);
    return {
      candidates: [],
      status: errStatus,
    };
  }

  try {
    const json = (await resp.json()) as {
      results?: Array<{
        id: number;
        media_type: 'movie' | 'tv' | 'person';
        title?: string;
        name?: string;
        overview?: string;
        release_date?: string;
        first_air_date?: string;
        poster_path?: string;
        original_language?: string;
        popularity?: number;
      }>;
    };
    const rows = (json.results || []).filter((r) => r.media_type === 'movie' || r.media_type === 'tv').slice(0, limit);
    const candidates: RawCandidate[] = rows.map((r) => {
      const title = r.title || r.name || 'Untitled';
      const year = extractYearFromText(r.release_date || r.first_air_date);
      const pop = r.popularity || 0;
      return {
        normalizedKey: normalizeTitleKey(title, year),
        title,
        categoryHint: r.media_type === 'tv' ? 'television_series' : 'movies',
        year,
        language: r.original_language || null,
        format: 'unknown',
        genres: [],
        moods: [],
        themes: [],
        description: r.overview || '',
        posterUrl: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : null,
        popularityHint: pop > 40 ? 'mainstream' : pop > 10 ? 'cult_indie' : 'obscure_deep_cut',
        sources: [
          {
            source: 'TMDB',
            url: `https://www.themoviedb.org/${r.media_type}/${r.id}`,
            title,
            snippet: (r.overview || '').slice(0, 180),
            verified: true,
          },
        ],
      };
    });
    const outStatus: SourceProviderStatus = {
      provider: 'TMDB (Optional)',
      category: 'optional_api',
      status: candidates.length ? 'ok' : 'empty',
      statusCategory: candidates.length ? 'ok' : 'zero_results',
      resultCount: candidates.length,
      httpStatus: resp.status,
      latencyMs,
    };
    recordProviderOutcome('TMDB (Optional)', outStatus.statusCategory);
    return {
      candidates,
      status: outStatus,
    };
  } catch {
    recordProviderOutcome('TMDB (Optional)', 'invalid_response');
    return {
      candidates: [],
      status: {
        provider: 'TMDB (Optional)',
        category: 'optional_api',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        httpStatus: resp.status,
        latencyMs,
      },
    };
  }
}

export async function searchOptionalYouTube(
  query: string,
  env: WorkerEnv,
  budget: RequestBudget,
  limit = 6,
): Promise<{candidates: RawCandidate[]; status: SourceProviderStatus}> {
  const cfg = resolveRuntimeConfig(env).youtube;
  if (!cfg.configured) {
    return {
      candidates: [],
      status: {
        provider: 'YouTube Data API (Optional)',
        category: 'optional_api',
        status: 'unconfigured',
        statusCategory: 'unconfigured',
        resultCount: 0,
        detail: 'YOUTUBE_API_KEY not configured; optional creator search disabled.',
      },
    };
  }
  const health = shouldSkipProvider('YouTube Data API (Optional)');
  if (health.skip) {
    return catalogCooldownSkipped('YouTube Data API (Optional)', 'optional_api', health.cooldownRemainingMs);
  }
  if (!budget.canSpend(1)) {
    return {
      candidates: [],
      status: {
        provider: 'YouTube Data API (Optional)',
        category: 'optional_api',
        status: 'budget_skipped',
        statusCategory: 'budget_skipped',
        resultCount: 0,
      },
    };
  }

  const started = Date.now();
  const resp = await budget.runFetch(
    `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=${limit}&q=${encodeURIComponent(query)}&key=${encodeURIComponent(cfg.apiKey)}`,
    {},
    PROVIDER_TIMEOUTS.youtube,
  );
  const latencyMs = Date.now() - started;
  if (!resp || !resp.ok) {
    const errStatus = catalogErrorStatus('YouTube Data API (Optional)', 'optional_api', resp, latencyMs, env);
    recordProviderOutcome('YouTube Data API (Optional)', errStatus.statusCategory);
    return {
      candidates: [],
      status: errStatus,
    };
  }

  try {
    const json = (await resp.json()) as {
      items?: Array<{
        id?: {videoId?: string};
        snippet?: {
          title?: string;
          description?: string;
          channelTitle?: string;
          publishedAt?: string;
          thumbnails?: {medium?: {url?: string}};
        };
      }>;
    };
    const candidates: RawCandidate[] = (json.items || [])
      .filter((item) => item.id?.videoId && item.snippet?.title)
      .map((item) => {
        const title = item.snippet!.title!;
        const year = extractYearFromText(item.snippet?.publishedAt);
        const videoUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(item.id!.videoId!)}`;
        return {
          normalizedKey: normalizeTitleKey(title, year),
          title,
          categoryHint: 'youtube_videos',
          year,
          creators: item.snippet?.channelTitle || null,
          format: 'unknown',
          genres: [],
          moods: [],
          themes: [],
          description: item.snippet?.description || '',
          posterUrl: sanitizeHttpUrl(item.snippet?.thumbnails?.medium?.url),
          popularityHint: 'unknown',
          sources: [
            {
              source: 'YouTube',
              url: videoUrl,
              title,
              snippet: (item.snippet?.description || '').slice(0, 180),
              verified: true,
            },
          ],
        };
      });
    const outStatus: SourceProviderStatus = {
      provider: 'YouTube Data API (Optional)',
      category: 'optional_api',
      status: candidates.length ? 'ok' : 'empty',
      statusCategory: candidates.length ? 'ok' : 'zero_results',
      resultCount: candidates.length,
      httpStatus: resp.status,
      latencyMs,
    };
    recordProviderOutcome('YouTube Data API (Optional)', outStatus.statusCategory);
    return {
      candidates,
      status: outStatus,
    };
  } catch {
    recordProviderOutcome('YouTube Data API (Optional)', 'invalid_response');
    return {
      candidates: [],
      status: {
        provider: 'YouTube Data API (Optional)',
        category: 'optional_api',
        status: 'unavailable',
        statusCategory: 'invalid_response',
        resultCount: 0,
        httpStatus: resp.status,
        latencyMs,
      },
    };
  }
}
