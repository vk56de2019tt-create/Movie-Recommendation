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

export type NimRole = 'analysis' | 'ranking' | 'deep_research' | 'verification';

/**
 * NIM subagent routing. Every AI stage runs on NVIDIA NIM; Nemotron Nano Omni Reasoning
 * (with enable_thinking=false) leads all roles with Nemotron Lightning as secondary fallback.
 */
const NIM_ROLE_MODELS: Record<NimRole, string[]> = {
  analysis: ['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', 'nvidia/nemotron-3.5-lightning-30b-a3b'],
  ranking: ['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', 'nvidia/nemotron-3.5-lightning-30b-a3b'],
  deep_research: ['nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3.5-lightning-30b-a3b'],
  verification: ['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', 'nvidia/nemotron-3.5-lightning-30b-a3b'],
};

const NIM_ROLE_ENV_KEYS: Record<NimRole, keyof WorkerEnv> = {
  analysis: 'NVIDIA_NIM_ANALYSIS_MODEL',
  ranking: 'NVIDIA_NIM_RANKING_MODEL',
  deep_research: 'NVIDIA_NIM_DEEP_RESEARCH_MODEL',
  verification: 'NVIDIA_NIM_VERIFICATION_MODEL',
};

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
  modelUsed?: string;
  primaryModel?: string;
  role?: NimRole;
  attemptCount?: number;
  fallbackModelUsed?: boolean;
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

interface CircuitEntry {
  failures: number;
  openUntil: number;
  lastCategory: ProviderStatusCategory;
  lastMessage: string;
}

// Request-scoped circuit breaker: a failing NIM subagent is not hammered again
// within the same request budget. State is garbage-collected with the budget.
const circuitByBudget = new WeakMap<RequestBudget, Map<string, CircuitEntry>>();

function circuitFor(budget: RequestBudget): Map<string, CircuitEntry> {
  let map = circuitByBudget.get(budget);
  if (!map) {
    map = new Map();
    circuitByBudget.set(budget, map);
  }
  return map;
}

export class NimClient {
  private readonly config: NimConfig | null;
  private readonly rawEnv: Partial<WorkerEnv> | undefined;
  private readonly role: NimRole;

  constructor(env: Partial<WorkerEnv> | undefined, role: NimRole = 'analysis') {
    this.rawEnv = env;
    this.config = getNimConfig(env);
    this.role = role;
  }

  get isConfigured(): boolean {
    return this.config !== null;
  }

  get modelName(): string {
    return this.models[0] || this.config?.model || resolveRuntimeConfig(this.rawEnv).nim.model;
  }

  get activeRole(): NimRole {
    return this.role;
  }

  private get models(): string[] {
    if (!this.config) return [];
    const envKey = NIM_ROLE_ENV_KEYS[this.role];
    const explicit = this.rawEnv?.[envKey];
    const base = this.config.model;
    const roleDefaults = NIM_ROLE_MODELS[this.role];
    const primary = typeof explicit === 'string' && explicit.trim() ? explicit.trim() : roleDefaults[0];
    const fallback = roleDefaults.find((model) => model !== primary) || base;
    return [...new Set([primary, fallback, base].filter((model): model is string => Boolean(model)))].slice(0, 3);
  }

  get configSource(): ConfigSourceLayer {
    return this.config?.source || 'unset';
  }

  forRole(role: NimRole): NimClient {
    return role === this.role ? this : new NimClient(this.rawEnv, role);
  }

  private async postCompletion(
    bodyObj: Record<string, unknown>,
    budget: RequestBudget,
    timeoutMs: number,
  ): Promise<
    | {ok: true; payload: ChatCompletionPayload; latencyMs: number; httpStatus: number; modelUsed: string; primaryModel: string; attemptCount: number; fallbackModelUsed: boolean}
    | {
        ok: false;
        errorType: NimErrorType;
        statusCategory: ProviderStatusCategory;
        errorMessage: string;
        httpStatus?: number;
        latencyMs: number;
        modelUsed?: string;
        primaryModel?: string;
        attemptCount: number;
      }
  > {
    if (!this.config) {
      return {
        ok: false,
        errorType: 'unconfigured',
        statusCategory: 'unconfigured',
        errorMessage: 'NVIDIA_NIM_API_KEY is not visible to the server runtime.',
        latencyMs: 0,
        attemptCount: 0,
      };
    }

    const endpoint = `${this.config.baseUrl}/chat/completions`;
    const models = this.models;
    const primaryModel = models[0] || this.config.model;
    const circuit = circuitFor(budget);
    const circuitKey = this.role;
    const existingCircuit = circuit.get(circuitKey);
    if (existingCircuit && existingCircuit.openUntil > Date.now()) {
      return {
        ok: false,
        errorType: existingCircuit.lastCategory === 'rate_limited' ? 'rate_limited' : 'unavailable',
        statusCategory: existingCircuit.lastCategory,
        errorMessage: `NIM ${this.role} circuit open after repeated failures: ${existingCircuit.lastMessage}`,
        latencyMs: 0,
        primaryModel,
        attemptCount: 0,
      };
    }
    let totalLatencyMs = 0;
    let totalAttempts = 0;
    let lastError: {
      errorType: NimErrorType;
      statusCategory: ProviderStatusCategory;
      errorMessage: string;
      httpStatus?: number;
    } = {
      errorType: 'unavailable',
      statusCategory: 'unreachable',
      errorMessage: 'NVIDIA NIM request failed.',
    };

    for (let modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
      const model = models[modelIndex];
      const modelTimeout = modelIndex === 0 ? timeoutMs : Math.max(4500, Math.min(timeoutMs, 5500));
      const maxAttempts = 2;
      const isNemotronReasoning =
        model.includes('nemotron') && (model.includes('reasoning') || model.includes('ultra'));

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (!budget.canSpend(1)) {
          return {
            ok: false,
            errorType: 'budget_exhausted',
            statusCategory: 'budget_skipped',
            errorMessage: 'Worker subrequest budget exhausted before NIM call.',
            latencyMs: totalLatencyMs,
            modelUsed: model,
            primaryModel,
            attemptCount: totalAttempts,
          };
        }

        totalAttempts += 1;
        const requestPayload: Record<string, unknown> = {...bodyObj, model};
        if (isNemotronReasoning) {
          requestPayload.chat_template_kwargs = {enable_thinking: false};
        } else {
          delete requestPayload.chat_template_kwargs;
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
            body: JSON.stringify(requestPayload),
          },
          modelTimeout,
        );
        const latencyMs = Date.now() - started;
        totalLatencyMs += latencyMs;

        if (!response) {
          lastError = {
            errorType: 'timeout',
            statusCategory: 'timeout',
            errorMessage: `NVIDIA NIM ${model} timed out or failed network fetch.`,
          };
          break;
        }

        if (response.status === 401 || response.status === 403) {
          circuit.set(circuitKey, {
            failures: 2,
            openUntil: Date.now() + 60_000,
            lastCategory: 'unauthorized',
            lastMessage: `NVIDIA NIM rejected API credentials (HTTP ${response.status}).`,
          });
          return {
            ok: false,
            errorType: 'unauthorized',
            statusCategory: 'unauthorized',
            errorMessage: `NVIDIA NIM rejected API credentials (HTTP ${response.status}).`,
            httpStatus: response.status,
            latencyMs: totalLatencyMs,
            modelUsed: model,
            primaryModel,
            attemptCount: totalAttempts,
          };
        }

        if (response.status === 429) {
          lastError = {
            errorType: 'rate_limited',
            statusCategory: 'rate_limited',
            errorMessage: `NVIDIA NIM rate limit reached for ${model} (HTTP 429).`,
            httpStatus: 429,
          };
          // Do not retry a rate-limited model; move to a different NIM subagent/model.
          break;
        }

        if (response.status >= 500) {
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          lastError = {
            errorType: 'unavailable',
            statusCategory: 'server_error',
            errorMessage: `NVIDIA NIM server error for ${model} (HTTP ${response.status}).`,
            httpStatus: response.status,
          };
          break;
        }

        if (!response.ok) {
          if (response.status === 404) {
            lastError = {
              errorType: 'unavailable',
              statusCategory: 'unreachable',
              errorMessage: `NVIDIA NIM model ${model} is unavailable (HTTP 404).`,
              httpStatus: 404,
            };
            break;
          }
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
            statusCategory: response.status === 202 ? 'invalid_response' : 'unreachable',
            errorMessage: `NVIDIA NIM request failed (${detail}).`,
            httpStatus: response.status,
            latencyMs: totalLatencyMs,
            modelUsed: model,
            primaryModel,
            attemptCount: totalAttempts,
          };
        }

        try {
          const payload = (await response.json()) as ChatCompletionPayload;
          circuit.delete(circuitKey);
          return {
            ok: true,
            payload,
            latencyMs: totalLatencyMs,
            httpStatus: response.status,
            modelUsed: model,
            primaryModel,
            attemptCount: totalAttempts,
            fallbackModelUsed: modelIndex > 0,
          };
        } catch {
          lastError = {
            errorType: 'invalid_response',
            statusCategory: 'invalid_response',
            errorMessage: `NVIDIA NIM model ${model} returned malformed JSON payload.`,
            httpStatus: response.status,
          };
          break;
        }
      }
    }

    const previous = circuit.get(circuitKey);
    const failures = (previous?.failures || 0) + 1;
    circuit.set(circuitKey, {
      failures,
      openUntil: failures >= 2 ? Date.now() + 60_000 : 0,
      lastCategory: lastError.statusCategory,
      lastMessage: lastError.errorMessage,
    });

    return {
      ok: false,
      errorType: lastError.errorType,
      statusCategory: lastError.statusCategory,
      errorMessage: lastError.errorMessage,
      httpStatus: lastError.httpStatus,
      latencyMs: totalLatencyMs,
      modelUsed: models[models.length - 1],
      primaryModel,
      attemptCount: totalAttempts,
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
        modelUsed: res.modelUsed,
        primaryModel: res.primaryModel,
        role: this.role,
        attemptCount: res.attemptCount,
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
        modelUsed: res.modelUsed,
        primaryModel: res.primaryModel,
        role: this.role,
        attemptCount: res.attemptCount,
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
        modelUsed: res.modelUsed,
        primaryModel: res.primaryModel,
        role: this.role,
        attemptCount: res.attemptCount,
      };
    }

    try {
      const parsed = JSON.parse(jsonStr) as T;
      return {
        ok: true,
        data: parsed,
        providerLabel: `nvidia-nim:${res.modelUsed || this.modelName}`,
        statusCategory: 'ok',
        httpStatus: res.httpStatus,
        latencyMs: res.latencyMs,
        modelUsed: res.modelUsed,
        primaryModel: res.primaryModel,
        role: this.role,
        attemptCount: res.attemptCount,
        fallbackModelUsed: res.fallbackModelUsed,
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
        modelUsed: res.modelUsed,
        primaryModel: res.primaryModel,
        role: this.role,
        attemptCount: res.attemptCount,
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
        role: this.role,
        attemptCount: 0,
      };
    }

    const messages: Array<Record<string, unknown>> = [
      {role: 'system', content: systemPrompt},
      {role: 'user', content: userPrompt},
    ];
    const toolsInvoked: string[] = [];
    const maxRounds = options.maxRounds ?? 3;
    let totalLatencyMs = 0;
    let totalAttempts = 0;
    let lastPrimaryModel = this.modelName;
    let lastModelUsed: string | undefined;
    let lastFallbackUsed = false;

    for (let round = 0; round <= maxRounds; round += 1) {
      const includeTools = round < maxRounds && tools.length > 0;
      const body: Record<string, unknown> = {
        model: this.config.model,
        messages,
        temperature: options.temperature ?? this.config.temperature,
        max_tokens: options.maxTokens ?? this.config.maxTokens,
        stream: false,
      };
      if (includeTools) {
        body.tools = tools;
        body.tool_choice = 'auto';
      }

      const res = await this.postCompletion(body, budget, options.timeoutMs ?? this.config.timeoutMs);
      totalLatencyMs += res.latencyMs;
      totalAttempts += res.attemptCount;
      if (res.primaryModel) lastPrimaryModel = res.primaryModel;
      if (res.modelUsed) lastModelUsed = res.modelUsed;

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
          modelUsed: lastModelUsed,
          primaryModel: lastPrimaryModel,
          role: this.role,
          attemptCount: totalAttempts,
        };
      }
      lastFallbackUsed = lastFallbackUsed || res.fallbackModelUsed;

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
          modelUsed: lastModelUsed,
          primaryModel: lastPrimaryModel,
          role: this.role,
          attemptCount: totalAttempts,
        };
      }

      try {
        const parsed = JSON.parse(jsonStr) as T;
        return {
          ok: true,
          data: parsed,
          providerLabel: `nvidia-nim:${res.modelUsed || this.modelName}`,
          statusCategory: 'ok',
          httpStatus: res.httpStatus,
          latencyMs: totalLatencyMs,
          toolsInvoked,
          modelUsed: res.modelUsed,
          primaryModel: lastPrimaryModel,
          role: this.role,
          attemptCount: totalAttempts,
          fallbackModelUsed: lastFallbackUsed,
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
          modelUsed: lastModelUsed,
          primaryModel: lastPrimaryModel,
          role: this.role,
          attemptCount: totalAttempts,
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
      modelUsed: lastModelUsed,
      primaryModel: lastPrimaryModel,
      role: this.role,
      attemptCount: totalAttempts,
    };
  }
}
