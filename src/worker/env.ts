import type {D1Database, KVNamespace} from '@cloudflare/workers-types';

export interface WorkerEnv {
  DB: D1Database;
  CACHE_KV?: KVNamespace;
  ASSETS?: {fetch: (request: Request) => Promise<Response>};
  NVIDIA_NIM_API_KEY?: string;
  NVIDIA_NIM_BASE_URL?: string;
  NVIDIA_NIM_MODEL?: string;
  NVIDIA_NIM_ANALYSIS_MODEL?: string;
  NVIDIA_NIM_RANKING_MODEL?: string;
  NVIDIA_NIM_DEEP_RESEARCH_MODEL?: string;
  NVIDIA_NIM_VERIFICATION_MODEL?: string;
  TMDB_API_KEY?: string;
  YOUTUBE_API_KEY?: string;
  BRAVE_SEARCH_API_KEY?: string;
  TAVILY_API_KEY?: string;
  SERPER_API_KEY?: string;
  SEARXNG_BASE_URL?: string;
  WORKSPACE_SECRETS_ENCRYPTION_KEY?: string;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
}

/**
 * Enforces Cloudflare Workers Free Tier runtime constraints:
 * - <= 50 external subrequests per invocation (capped safely at 36)
 * - <= 6 simultaneous outgoing connections (capped safely at 4)
 */
export class RequestBudget {
  private used = 0;
  private active = 0;
  private queue: Array<() => void> = [];
  readonly maxSubrequests: number;
  readonly maxConcurrent: number;

  constructor(maxSubrequests = 32, maxConcurrent = 4) {
    this.maxSubrequests = maxSubrequests;
    this.maxConcurrent = Math.min(maxConcurrent, 5);
  }

  get count(): number {
    return this.used;
  }

  get remaining(): number {
    return Math.max(0, this.maxSubrequests - this.used);
  }

  canSpend(n = 1): boolean {
    return this.used + n <= this.maxSubrequests;
  }

  async runFetch(
    url: string,
    init: RequestInit = {},
    timeoutMs = 6500,
    externalSignal?: AbortSignal,
  ): Promise<Response | null> {
    if (!this.canSpend(1) || externalSignal?.aborted) {
      return null;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }

    await this.acquireSlot();
    if (externalSignal?.aborted) {
      this.releaseSlot();
      return null;
    }
    this.used += 1;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, {once: true});
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(parsed.toString(), {
        ...init,
        signal: controller.signal,
        headers: {
          'User-Agent': 'Reelmark-Discovery/1.0 (+https://reelmark.pages.dev)',
          ...(init.headers || {}),
        },
      });
      return response;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      this.releaseSlot();
    }
  }

  private acquireSlot(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) {
      next();
    }
  }
}
