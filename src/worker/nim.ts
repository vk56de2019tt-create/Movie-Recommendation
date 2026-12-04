import type {RequestBudget, WorkerEnv} from './env';

export interface NimConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  temperature: number;
  maxTokens: number;
}

export interface NimCallResult<T> {
  ok: boolean;
  data: T | null;
  providerLabel: string;
  errorType?: 'unconfigured' | 'budget_exhausted' | 'rate_limited' | 'timeout' | 'unavailable' | 'parse_error';
  errorMessage?: string;
}

export function getNimConfig(env: WorkerEnv): NimConfig | null {
  const apiKey = (env.NVIDIA_NIM_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_NVIDIA_NIM_API_KEY') {
    return null;
  }
  const baseUrl = (env.NVIDIA_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
  const model = (env.NVIDIA_NIM_MODEL || 'meta/llama-3.1-70b-instruct').trim();
  return {
    apiKey,
    baseUrl,
    model,
    timeoutMs: 14000,
    temperature: 0.35,
    maxTokens: 1400,
  };
}

function extractJsonObject(rawText: string): string | null {
  const cleaned = rawText
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }
  return cleaned.slice(firstBrace, lastBrace + 1);
}

export class NimClient {
  private readonly config: NimConfig | null;

  constructor(env: WorkerEnv) {
    this.config = getNimConfig(env);
  }

  get isConfigured(): boolean {
    return this.config !== null;
  }

  get modelName(): string {
    return this.config?.model || 'unconfigured';
  }

  async completeJson<T>(
    systemPrompt: string,
    userPrompt: string,
    budget: RequestBudget,
    options: {temperature?: number; maxTokens?: number; timeoutMs?: number} = {},
  ): Promise<NimCallResult<T>> {
    if (!this.config) {
      return {
        ok: false,
        data: null,
        providerLabel: 'deterministic-metadata-fallback',
        errorType: 'unconfigured',
        errorMessage: 'NVIDIA_NIM_API_KEY is not configured in Worker secrets.',
      };
    }

    const endpoint = `${this.config.baseUrl}/chat/completions`;
    const body = JSON.stringify({
      model: this.config.model,
      messages: [
        {role: 'system', content: systemPrompt},
        {role: 'user', content: userPrompt},
      ],
      temperature: options.temperature ?? this.config.temperature,
      max_tokens: options.maxTokens ?? this.config.maxTokens,
      stream: false,
    });

    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!budget.canSpend(1)) {
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: 'budget_exhausted',
          errorMessage: 'Subrequest budget reached for this Worker invocation.',
        };
      }

      const response = await budget.runFetch(
        endpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.apiKey}`,
          },
          body,
        },
        options.timeoutMs ?? this.config.timeoutMs,
      );

      if (!response) {
        if (attempt < maxAttempts) {
          continue;
        }
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: 'timeout',
          errorMessage: 'NVIDIA NIM request timed out or failed network fetch.',
        };
      }

      if (response.status === 429) {
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: 'rate_limited',
          errorMessage: 'NVIDIA NIM rate limit reached.',
        };
      }

      if (response.status >= 500) {
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: 'unavailable',
          errorMessage: `NVIDIA NIM returned status ${response.status}.`,
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: 'unavailable',
          errorMessage: `NVIDIA NIM model unavailable (HTTP ${response.status}).`,
        };
      }

      try {
        const payload = (await response.json()) as {
          choices?: Array<{message?: {content?: string}}>;
        };
        const content = payload.choices?.[0]?.message?.content;
        if (!content) {
          return {
            ok: false,
            data: null,
            providerLabel: 'deterministic-metadata-fallback',
            errorType: 'parse_error',
            errorMessage: 'Empty completion content from NVIDIA NIM.',
          };
        }
        const jsonStr = extractJsonObject(content);
        if (!jsonStr) {
          return {
            ok: false,
            data: null,
            providerLabel: 'deterministic-metadata-fallback',
            errorType: 'parse_error',
            errorMessage: 'NIM response did not contain valid JSON.',
          };
        }
        const parsed = JSON.parse(jsonStr) as T;
        return {
          ok: true,
          data: parsed,
          providerLabel: `nvidia-nim:${this.config.model}`,
        };
      } catch {
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: 'parse_error',
          errorMessage: 'Failed to parse JSON output from NVIDIA NIM.',
        };
      }
    }

    return {
      ok: false,
      data: null,
      providerLabel: 'deterministic-metadata-fallback',
      errorType: 'unavailable',
    };
  }
}
