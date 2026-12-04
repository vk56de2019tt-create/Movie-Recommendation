import type {ProviderStatusCategory} from '../shared/types';
import {
  DEFAULT_NIM_MODEL,
  resolveRuntimeConfig,
  sanitizeDiagnosticDetail,
  type ConfigSourceLayer,
} from './config';
import type {RequestBudget, WorkerEnv} from './env';

export {DEFAULT_NIM_MODEL};

export interface NimConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  temperature: number;
  maxTokens: number;
  source: ConfigSourceLayer;
}

export type NimErrorType =
  | 'unconfigured'
  | 'unauthorized'
  | 'budget_exhausted'
  | 'rate_limited'
  | 'timeout'
  | 'unavailable'
  | 'invalid_response';

export interface NimCallResult<T> {
  ok: boolean;
  data: T | null;
  providerLabel: string;
  errorType?: NimErrorType;
  statusCategory?: ProviderStatusCategory;
  errorMessage?: string;
  httpStatus?: number;
  latencyMs?: number;
  toolsInvoked?: string[];
}

export interface NimToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type NimToolExecutor = (name: string, args: Record<string, unknown>) => Promise<unknown>;

export function getNimConfig(env: Partial<WorkerEnv> | undefined): NimConfig | null {
  const cfg = resolveRuntimeConfig(env);
  if (!cfg.nim.configured) {
    return null;
  }
  return {
    apiKey: cfg.nim.apiKey,
    baseUrl: cfg.nim.baseUrl,
    model: cfg.nim.model,
    timeoutMs: 28000,
    temperature: 0.25,
    maxTokens: 16384,
    source: cfg.nim.source,
  };
}

function errorTypeToStatusCategory(errType: NimErrorType): ProviderStatusCategory {
  switch (errType) {
    case 'unconfigured':
      return 'unconfigured';
    case 'unauthorized':
      return 'unauthorized';
    case 'rate_limited':
      return 'rate_limited';
    case 'timeout':
      return 'timeout';
    case 'budget_exhausted':
      return 'budget_skipped';
    case 'invalid_response':
      return 'invalid_response';
    default:
      return 'unreachable';
  }
}

function extractJsonObject(rawText: string): string | null {
  const cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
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

interface ChatCompletionPayload {
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: {name: string; arguments: string};
      }>;
    };
  }>;
  error?: {message?: string};
}

export class NimClient {
  private readonly config: NimConfig | null;
  private readonly rawEnv: Partial<WorkerEnv> | undefined;

  constructor(env: Partial<WorkerEnv> | undefined) {
    this.rawEnv = env;
    this.config = getNimConfig(env);
  }

  get isConfigured(): boolean {
    return this.config !== null;
  }

  get modelName(): string {
    return this.config?.model || resolveRuntimeConfig(this.rawEnv).nim.model;
  }

  get configSource(): ConfigSourceLayer {
    return this.config?.source || 'unset';
  }

  private async postCompletion(
    bodyObj: Record<string, unknown>,
    budget: RequestBudget,
    timeoutMs: number,
  ): Promise<
    | {ok: true; payload: ChatCompletionPayload; latencyMs: number; httpStatus: number}
    | {
        ok: false;
        errorType: NimErrorType;
        statusCategory: ProviderStatusCategory;
        errorMessage: string;
        httpStatus?: number;
        latencyMs: number;
      }
  > {
    if (!this.config) {
      return {
        ok: false,
        errorType: 'unconfigured',
        statusCategory: 'unconfigured',
        errorMessage: 'NVIDIA_NIM_API_KEY is not visible to the server runtime.',
        latencyMs: 0,
      };
    }

    const endpoint = `${this.config.baseUrl}/chat/completions`;
    const body = JSON.stringify(bodyObj);
    const maxAttempts = 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!budget.canSpend(1)) {
        return {
          ok: false,
          errorType: 'budget_exhausted',
          statusCategory: 'budget_skipped',
          errorMessage: 'Worker subrequest budget exhausted before NIM call.',
          latencyMs: 0,
        };
      }

      const started = Date.now();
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
        timeoutMs,
      );
      const latencyMs = Date.now() - started;

      if (!response) {
        return {
          ok: false,
          errorType: 'timeout',
          statusCategory: 'timeout',
          errorMessage: 'NVIDIA NIM request timed out or failed network fetch.',
          latencyMs,
        };
      }

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          errorType: 'unauthorized',
          statusCategory: 'unauthorized',
          errorMessage: `NVIDIA NIM rejected API credentials (HTTP ${response.status}).`,
          httpStatus: response.status,
          latencyMs,
        };
      }

      if (response.status === 429) {
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
        return {
          ok: false,
          errorType: 'rate_limited',
          statusCategory: 'rate_limited',
          errorMessage: 'NVIDIA NIM rate limit reached (HTTP 429).',
          httpStatus: 429,
          latencyMs,
        };
      }

      if (response.status >= 500) {
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        return {
          ok: false,
          errorType: 'unavailable',
          statusCategory: 'server_error',
          errorMessage: `NVIDIA NIM server error (HTTP ${response.status}).`,
          httpStatus: response.status,
          latencyMs,
        };
      }

      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const errText = await response.text();
          if (errText) {
            detail = `${detail}: ${sanitizeDiagnosticDetail(errText, this.rawEnv).slice(0, 140)}`;
          }
        } catch {
          // ignore
        }
        return {
          ok: false,
          errorType: 'unavailable',
          statusCategory: 'unreachable',
          errorMessage: `NVIDIA NIM request failed (${detail}).`,
          httpStatus: response.status,
          latencyMs,
        };
      }

      try {
        const payload = (await response.json()) as ChatCompletionPayload;
        return {ok: true, payload, latencyMs, httpStatus: response.status};
      } catch {
        return {
          ok: false,
          errorType: 'invalid_response',
          statusCategory: 'invalid_response',
          errorMessage: 'NVIDIA NIM returned malformed JSON payload.',
          httpStatus: response.status,
          latencyMs,
        };
      }
    }

    return {
      ok: false,
      errorType: 'unavailable',
      statusCategory: 'unreachable',
      errorMessage: 'NVIDIA NIM request failed after retries.',
      latencyMs: 0,
    };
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
        statusCategory: 'unconfigured',
        errorMessage: 'NVIDIA_NIM_API_KEY is not visible to the server runtime.',
      };
    }

    const isNemotronReasoning =
      this.config.model.includes('nemotron') && this.config.model.includes('reasoning');
    const bodyObj: Record<string, unknown> = {
      model: this.config.model,
      messages: [
        {role: 'system', content: systemPrompt},
        {role: 'user', content: userPrompt},
      ],
      temperature: options.temperature ?? this.config.temperature,
      max_tokens: options.maxTokens ?? this.config.maxTokens,
      stream: false,
    };
    if (isNemotronReasoning) {
      bodyObj.chat_template_kwargs = {enable_thinking: false};
    }

    const res = await this.postCompletion(bodyObj, budget, options.timeoutMs ?? this.config.timeoutMs);

    if (!res.ok) {
      return {
        ok: false,
        data: null,
        providerLabel: 'deterministic-metadata-fallback',
        errorType: res.errorType,
        statusCategory: res.statusCategory,
        errorMessage: res.errorMessage,
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
      };
    }

    const msg = res.payload.choices?.[0]?.message;
    const rawContent = msg?.content || msg?.reasoning_content || '';
    if (!rawContent) {
      return {
        ok: false,
        data: null,
        providerLabel: 'deterministic-metadata-fallback',
        errorType: 'invalid_response',
        statusCategory: 'invalid_response',
        errorMessage: 'NIM returned empty message content.',
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
      };
    }

    const jsonStr = extractJsonObject(rawContent);
    if (!jsonStr) {
      return {
        ok: false,
        data: null,
        providerLabel: 'deterministic-metadata-fallback',
        errorType: 'invalid_response',
        statusCategory: 'invalid_response',
        errorMessage: 'NIM output did not contain a valid JSON object.',
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
      };
    }

    try {
      const parsed = JSON.parse(jsonStr) as T;
      return {
        ok: true,
        data: parsed,
        providerLabel: `nvidia-nim:${this.config.model}`,
        statusCategory: 'ok',
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
      };
    } catch {
      return {
        ok: false,
        data: null,
        providerLabel: 'deterministic-metadata-fallback',
        errorType: 'invalid_response',
        statusCategory: 'invalid_response',
        errorMessage: 'NIM JSON output could not be parsed.',
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
      };
    }
  }

  /**
   * Executes a bounded OpenAI-compatible tool-calling loop with Nemotron.
   * Respects Cloudflare Worker subrequest budgets and returns all invoked tool names.
   */
  async completeWithTools<T>(
    systemPrompt: string,
    userPrompt: string,
    tools: NimToolDefinition[],
    executor: NimToolExecutor,
    budget: RequestBudget,
    options: {maxRounds?: number; maxTokens?: number; timeoutMs?: number; temperature?: number} = {},
  ): Promise<NimCallResult<T>> {
    if (!this.config) {
      return {
        ok: false,
        data: null,
        providerLabel: 'deterministic-metadata-fallback',
        errorType: 'unconfigured',
        statusCategory: 'unconfigured',
        errorMessage: 'NVIDIA_NIM_API_KEY is not visible to the server runtime.',
        toolsInvoked: [],
      };
    }

    const messages: Array<Record<string, unknown>> = [
      {role: 'system', content: systemPrompt},
      {role: 'user', content: userPrompt},
    ];
    const toolsInvoked: string[] = [];
    const maxRounds = options.maxRounds ?? 3;
    let totalLatencyMs = 0;

    for (let round = 0; round <= maxRounds; round += 1) {
      const includeTools = round < maxRounds && tools.length > 0;
      const isNemotronReasoning =
        this.config.model.includes('nemotron') && this.config.model.includes('reasoning');
      const body: Record<string, unknown> = {
        model: this.config.model,
        messages,
        temperature: options.temperature ?? this.config.temperature,
        max_tokens: options.maxTokens ?? this.config.maxTokens,
        stream: false,
      };
      if (isNemotronReasoning) {
        body.chat_template_kwargs = {enable_thinking: false};
      }
      if (includeTools) {
        body.tools = tools;
        body.tool_choice = 'auto';
      }

      const res = await this.postCompletion(body, budget, options.timeoutMs ?? this.config.timeoutMs);
      totalLatencyMs += res.latencyMs;

      if (!res.ok) {
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: res.errorType,
          statusCategory: errorTypeToStatusCategory(res.errorType),
          errorMessage: res.errorMessage,
          httpStatus: res.httpStatus,
          latencyMs: totalLatencyMs,
          toolsInvoked,
        };
      }

      const msg = res.payload.choices?.[0]?.message;
      const toolCalls = msg?.tool_calls;

      if (includeTools && toolCalls && toolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: msg?.content || '',
          tool_calls: toolCalls,
        });

        for (const call of toolCalls.slice(0, 8)) {
          const toolName = call.function.name;
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }
          toolsInvoked.push(toolName);
          let toolResult: unknown;
          try {
            toolResult = await executor(toolName, parsedArgs);
          } catch (err) {
            toolResult = {error: err instanceof Error ? err.message : 'Tool execution error'};
          }
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: toolName,
            content: JSON.stringify(toolResult).slice(0, 32000),
          });
        }
        continue;
      }

      const finalText = msg?.content || msg?.reasoning_content || '';
      const jsonStr = extractJsonObject(finalText);
      if (!jsonStr) {
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: 'invalid_response',
          statusCategory: 'invalid_response',
          errorMessage: 'NIM tool-agent final reply did not contain valid JSON.',
          httpStatus: res.httpStatus,
          latencyMs: totalLatencyMs,
          toolsInvoked,
        };
      }

      try {
        const parsed = JSON.parse(jsonStr) as T;
        return {
          ok: true,
          data: parsed,
          providerLabel: `nvidia-nim:${this.config.model}`,
          statusCategory: 'ok',
          httpStatus: res.httpStatus,
          latencyMs: totalLatencyMs,
          toolsInvoked,
        };
      } catch {
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: 'invalid_response',
          statusCategory: 'invalid_response',
          errorMessage: 'NIM tool-agent returned unparseable JSON.',
          httpStatus: res.httpStatus,
          latencyMs: totalLatencyMs,
          toolsInvoked,
        };
      }
    }

    return {
      ok: false,
      data: null,
      providerLabel: 'deterministic-metadata-fallback',
      errorType: 'invalid_response',
      statusCategory: 'invalid_response',
      errorMessage: 'NIM tool loop completed without returning final JSON.',
      latencyMs: totalLatencyMs,
      toolsInvoked,
    };
  }
}
