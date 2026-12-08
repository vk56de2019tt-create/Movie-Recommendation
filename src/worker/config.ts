import type {ProviderStatusCategory} from '../shared/types';
import type {WorkerEnv} from './env';

export type ConfigSourceLayer = 'worker_binding' | 'process_env' | 'unset';

export const DEFAULT_NIM_MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
export const DEFAULT_NIM_BASE_URL = 'https://integrate.api.nvidia.com/v1';

const PLACEHOLDER_VALUES = new Set([
  'MY_NVIDIA_NIM_API_KEY',
  'MY_SERPER_API_KEY',
  'MY_TMDB_API_KEY',
  'MY_YOUTUBE_API_KEY',
  'MY_BRAVE_SEARCH_API_KEY',
  'MY_TAVILY_API_KEY',
  'MY_APP_URL',
  'YOUR_API_KEY',
  'REPLACE_ME',
]);

export type ServerConfigKey =
  | 'NVIDIA_NIM_API_KEY'
  | 'NVIDIA_NIM_BASE_URL'
  | 'NVIDIA_NIM_MODEL'
  | 'SERPER_API_KEY'
  | 'TMDB_API_KEY'
  | 'YOUTUBE_API_KEY'
  | 'BRAVE_SEARCH_API_KEY'
  | 'TAVILY_API_KEY'
  | 'SEARXNG_BASE_URL'
  | 'BETTER_AUTH_SECRET'
  | 'BETTER_AUTH_URL';

function readProcessEnv(): Record<string, string | undefined> | undefined {
  try {
    const g = globalThis as unknown as {process?: {env?: Record<string, string | undefined>}};
    if (g.process && g.process.env) {
      return g.process.env;
    }
  } catch {
    // ignore in restricted isolates
  }
  return undefined;
}

function cleanSecretValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || PLACEHOLDER_VALUES.has(trimmed)) return '';
  return trimmed;
}

/**
 * Resolves a server-side secret or configuration value.
 * Priority:
 * 1. Cloudflare Worker `env` binding (production Worker / Wrangler .dev.vars)
 * 2. Server-side `process.env` (AI Studio host env / Node / Bun / nodejs_compat)
 * Never reads browser-exposed `import.meta.env` or client bundles.
 */
export function resolveServerConfigValue(
  env: Partial<WorkerEnv> | undefined,
  key: ServerConfigKey,
): {value: string; source: ConfigSourceLayer} {
  const fromBinding = cleanSecretValue(env?.[key]);
  if (fromBinding) {
    return {value: fromBinding, source: 'worker_binding'};
  }

  const procEnv = readProcessEnv();
  const fromProcess = cleanSecretValue(procEnv?.[key]);
  if (fromProcess) {
    return {value: fromProcess, source: 'process_env'};
  }

  return {value: '', source: 'unset'};
}

export interface ResolvedRuntimeConfig {
  nim: {
    configured: boolean;
    apiKey: string;
    baseUrl: string;
    model: string;
    source: ConfigSourceLayer;
  };
  serper: {
    configured: boolean;
    apiKey: string;
    source: ConfigSourceLayer;
  };
  tmdb: {configured: boolean; apiKey: string; source: ConfigSourceLayer};
  youtube: {configured: boolean; apiKey: string; source: ConfigSourceLayer};
  braveSearch: {configured: boolean; apiKey: string; source: ConfigSourceLayer};
  tavily: {configured: boolean; apiKey: string; source: ConfigSourceLayer};
  searxng: {configured: boolean; baseUrl: string; source: ConfigSourceLayer};
  betterAuth: {configured: boolean; secret: string; baseUrl: string; source: ConfigSourceLayer};
}

export function resolveRuntimeConfig(env: Partial<WorkerEnv> | undefined): ResolvedRuntimeConfig {
  const nimKey = resolveServerConfigValue(env, 'NVIDIA_NIM_API_KEY');
  const nimUrl = resolveServerConfigValue(env, 'NVIDIA_NIM_BASE_URL');
  const nimModel = resolveServerConfigValue(env, 'NVIDIA_NIM_MODEL');
  const serper = resolveServerConfigValue(env, 'SERPER_API_KEY');
  const tmdb = resolveServerConfigValue(env, 'TMDB_API_KEY');
  const youtube = resolveServerConfigValue(env, 'YOUTUBE_API_KEY');
  const brave = resolveServerConfigValue(env, 'BRAVE_SEARCH_API_KEY');
  const tavily = resolveServerConfigValue(env, 'TAVILY_API_KEY');
  const searxng = resolveServerConfigValue(env, 'SEARXNG_BASE_URL');
  const authSecret = resolveServerConfigValue(env, 'BETTER_AUTH_SECRET');
  const authUrl = resolveServerConfigValue(env, 'BETTER_AUTH_URL');

  return {
    nim: {
      configured: Boolean(nimKey.value),
      apiKey: nimKey.value,
      baseUrl: (nimUrl.value || DEFAULT_NIM_BASE_URL).replace(/\/+$/, ''),
      model: nimModel.value || DEFAULT_NIM_MODEL,
      source: nimKey.source,
    },
    serper: {
      configured: Boolean(serper.value),
      apiKey: serper.value,
      source: serper.source,
    },
    tmdb: {configured: Boolean(tmdb.value), apiKey: tmdb.value, source: tmdb.source},
    youtube: {configured: Boolean(youtube.value), apiKey: youtube.value, source: youtube.source},
    braveSearch: {configured: Boolean(brave.value), apiKey: brave.value, source: brave.source},
    tavily: {configured: Boolean(tavily.value), apiKey: tavily.value, source: tavily.source},
    searxng: {
      configured: Boolean(searxng.value),
      baseUrl: searxng.value.replace(/\/+$/, ''),
      source: searxng.source,
    },
    betterAuth: {
      configured: authSecret.value.length >= 16,
      secret: authSecret.value,
      baseUrl: authUrl.value,
      source: authSecret.source,
    },
  };
}

/**
 * Redacts any configured secret strings or bearer tokens before diagnostic text is logged or returned.
 */
export function sanitizeDiagnosticDetail(rawText: string, env?: Partial<WorkerEnv>): string {
  let clean = rawText
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/nvapi-[A-Za-z0-9_-]+/gi, '[REDACTED]');

  if (env) {
    const cfg = resolveRuntimeConfig(env);
    const secrets = [
      cfg.nim.apiKey,
      cfg.serper.apiKey,
      cfg.tmdb.apiKey,
      cfg.youtube.apiKey,
      cfg.braveSearch.apiKey,
      cfg.tavily.apiKey,
      cfg.betterAuth.secret,
    ].filter((s) => s.length >= 8);

    for (const s of secrets) {
      if (clean.includes(s)) {
        clean = clean.split(s).join('[REDACTED]');
      }
    }
  }
  return clean.slice(0, 220);
}

export interface LiveProviderProbeResult {
  provider: 'nvidia_nim' | 'serper';
  visibleToRuntime: boolean;
  configSource: ConfigSourceLayer;
  model?: string;
  statusCategory: ProviderStatusCategory;
  reachable: boolean;
  httpStatus?: number;
  latencyMs?: number;
  detail: string;
}

export async function probeProviderConnectivity(
  env: Partial<WorkerEnv> | undefined,
): Promise<{
  checkedAt: string;
  runtimeEnvironment: string;
  nim: LiveProviderProbeResult;
  serper: LiveProviderProbeResult;
}> {
  const cfg = resolveRuntimeConfig(env);

  const probeNim = async (): Promise<LiveProviderProbeResult> => {
    if (!cfg.nim.configured) {
      return {
        provider: 'nvidia_nim',
        visibleToRuntime: false,
        configSource: 'unset',
        model: cfg.nim.model,
        statusCategory: 'unconfigured',
        reachable: false,
        detail: 'NVIDIA_NIM_API_KEY is not visible to the server runtime.',
      };
    }

    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const isNemotronReasoning =
        cfg.nim.model.includes('nemotron') && cfg.nim.model.includes('reasoning');
      const body: Record<string, unknown> = {
        model: cfg.nim.model,
        messages: [{role: 'user', content: 'Return JSON: {"ok":true}'}],
        max_tokens: 32,
        temperature: 0,
        stream: false,
      };
      if (isNemotronReasoning) {
        body.chat_template_kwargs = {enable_thinking: false};
      }
      const resp = await fetch(`${cfg.nim.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.nim.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;

      if (resp.status === 401 || resp.status === 403) {
        return {
          provider: 'nvidia_nim',
          visibleToRuntime: true,
          configSource: cfg.nim.source,
          model: cfg.nim.model,
          statusCategory: 'unauthorized',
          reachable: true,
          httpStatus: resp.status,
          latencyMs,
          detail: `NIM rejected credentials (HTTP ${resp.status}).`,
        };
      }
      if (resp.status === 429) {
        return {
          provider: 'nvidia_nim',
          visibleToRuntime: true,
          configSource: cfg.nim.source,
          model: cfg.nim.model,
          statusCategory: 'rate_limited',
          reachable: true,
          httpStatus: resp.status,
          latencyMs,
          detail: 'NIM rate limit reached (HTTP 429).',
        };
      }
      if (resp.status >= 500) {
        return {
          provider: 'nvidia_nim',
          visibleToRuntime: true,
          configSource: cfg.nim.source,
          model: cfg.nim.model,
          statusCategory: 'server_error',
          reachable: true,
          httpStatus: resp.status,
          latencyMs,
          detail: `NIM upstream server error (HTTP ${resp.status}).`,
        };
      }
      if (!resp.ok) {
        return {
          provider: 'nvidia_nim',
          visibleToRuntime: true,
          configSource: cfg.nim.source,
          model: cfg.nim.model,
          statusCategory: 'unreachable',
          reachable: true,
          httpStatus: resp.status,
          latencyMs,
          detail: `NIM returned HTTP ${resp.status}.`,
        };
      }
      const payload = (await resp.json()) as {choices?: Array<{message?: {content?: string | null}}>};
      const hasChoice = Boolean(payload.choices?.[0]?.message?.content);
      return {
        provider: 'nvidia_nim',
        visibleToRuntime: true,
        configSource: cfg.nim.source,
        model: cfg.nim.model,
        statusCategory: hasChoice ? 'ok' : 'invalid_response',
        reachable: true,
        httpStatus: resp.status,
        latencyMs,
        detail: hasChoice
          ? `Connected to ${cfg.nim.model} (${latencyMs}ms).`
          : 'NIM responded HTTP 200 but omitted completion choices.',
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      return {
        provider: 'nvidia_nim',
        visibleToRuntime: true,
        configSource: cfg.nim.source,
        model: cfg.nim.model,
        statusCategory: isTimeout ? 'timeout' : 'unreachable',
        reachable: false,
        latencyMs,
        detail: isTimeout ? 'NIM probe timed out after 12s.' : 'NIM endpoint unreachable from runtime.',
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const probeSerper = async (): Promise<LiveProviderProbeResult> => {
    if (!cfg.serper.configured) {
      return {
        provider: 'serper',
        visibleToRuntime: false,
        configSource: 'unset',
        statusCategory: 'unconfigured',
        reachable: false,
        detail: 'SERPER_API_KEY is not visible to the server runtime.',
      };
    }

    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const resp = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-KEY': cfg.serper.apiKey,
        },
        body: JSON.stringify({q: 'Reacher television series', num: 2}),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;

      if (resp.status === 401 || resp.status === 403) {
        return {
          provider: 'serper',
          visibleToRuntime: true,
          configSource: cfg.serper.source,
          statusCategory: 'unauthorized',
          reachable: true,
          httpStatus: resp.status,
          latencyMs,
          detail: `Serper rejected credentials (HTTP ${resp.status}).`,
        };
      }
      if (resp.status === 429) {
        return {
          provider: 'serper',
          visibleToRuntime: true,
          configSource: cfg.serper.source,
          statusCategory: 'rate_limited',
          reachable: true,
          httpStatus: resp.status,
          latencyMs,
          detail: 'Serper rate limit reached (HTTP 429).',
        };
      }
      if (resp.status >= 500) {
        return {
          provider: 'serper',
          visibleToRuntime: true,
          configSource: cfg.serper.source,
          statusCategory: 'server_error',
          reachable: true,
          httpStatus: resp.status,
          latencyMs,
          detail: `Serper server error (HTTP ${resp.status}).`,
        };
      }
      if (!resp.ok) {
        return {
          provider: 'serper',
          visibleToRuntime: true,
          configSource: cfg.serper.source,
          statusCategory: 'unreachable',
          reachable: true,
          httpStatus: resp.status,
          latencyMs,
          detail: `Serper returned HTTP ${resp.status}.`,
        };
      }

      const json = (await resp.json()) as {organic?: Array<unknown>};
      const count = Array.isArray(json.organic) ? json.organic.length : 0;
      return {
        provider: 'serper',
        visibleToRuntime: true,
        configSource: cfg.serper.source,
        statusCategory: count > 0 ? 'ok' : 'zero_results',
        reachable: true,
        httpStatus: resp.status,
        latencyMs,
        detail:
          count > 0
            ? `Serper returned ${count} organic results (${latencyMs}ms).`
            : `Serper connected cleanly (0 results, ${latencyMs}ms).`,
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      return {
        provider: 'serper',
        visibleToRuntime: true,
        configSource: cfg.serper.source,
        statusCategory: isTimeout ? 'timeout' : 'unreachable',
        reachable: false,
        latencyMs,
        detail: isTimeout ? 'Serper probe timed out after 9s.' : 'Serper endpoint unreachable from runtime.',
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const [nim, serper] = await Promise.all([probeNim(), probeSerper()]);
  return {
    checkedAt: new Date().toISOString(),
    runtimeEnvironment: 'Cloudflare Worker (Vite / Workerd)',
    nim,
    serper,
  };
}
