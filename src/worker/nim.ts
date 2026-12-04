import type {RequestBudget, WorkerEnv} from './env';

export interface NimConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  temperature: number;
  maxTokens: number;
}

export type NimErrorType =
  | 'unconfigured'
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
  errorMessage?: string;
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

export const DEFAULT_NIM_MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';

export function getNimConfig(env: WorkerEnv): NimConfig | null {
  const apiKey = (env.NVIDIA_NIM_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_NVIDIA_NIM_API_KEY') {
    return null;
  }
  const baseUrl = (env.NVIDIA_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
  const model = (env.NVIDIA_NIM_MODEL || DEFAULT_NIM_MODEL).trim();
  return {
    apiKey,
    baseUrl,
    model,
    timeoutMs: 28000,
    temperature: 0.25,
    maxTokens: 4096,
  };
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

  constructor(env: WorkerEnv) {
    this.config = getNimConfig(env);
  }

  get isConfigured(): boolean {
    return this.config !== null;
  }

  get modelName(): string {
    return this.config?.model || DEFAULT_NIM_MODEL;
  }

  private async postCompletion(
    bodyObj: Record<string, unknown>,
    budget: RequestBudget,
    timeoutMs: number,
  ): Promise<{ok: true; payload: ChatCompletionPayload} | {ok: false; errorType: NimErrorType; errorMessage: string}> {
    if (!this.config) {
      return {
        ok: false,
        errorType: 'unconfigured',
        errorMessage: 'NVIDIA_NIM_API_KEY is not configured in Worker secrets.',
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
          errorMessage: 'Worker subrequest budget exhausted before NIM call.',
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
        timeoutMs,
      );

      if (!response) {
        return {
          ok: false,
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
          errorType: 'rate_limited',
          errorMessage: 'NVIDIA NIM rate limit reached (HTTP 429).',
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
          errorMessage: `NVIDIA NIM server error (HTTP ${response.status}).`,
        };
      }

      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const errText = await response.text();
          if (errText) detail = `${detail}: ${errText.slice(0, 140)}`;
        } catch {
          // ignore
        }
        return {
          ok: false,
          errorType: 'unavailable',
          errorMessage: `NVIDIA NIM unavailable (${detail}).`,
        };
      }

      try {
        const payload = (await response.json()) as ChatCompletionPayload;
        return {ok: true, payload};
      } catch {
        return {
          ok: false,
          errorType: 'invalid_response',
          errorMessage: 'NVIDIA NIM returned malformed JSON payload.',
        };
      }
    }

    return {
      ok: false,
      errorType: 'unavailable',
      errorMessage: 'NVIDIA NIM request failed after retries.',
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
        errorMessage: 'NVIDIA_NIM_API_KEY is not configured in Worker secrets.',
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
        errorMessage: res.errorMessage,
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
        errorMessage: 'NIM returned empty message content.',
      };
    }

    const jsonStr = extractJsonObject(rawContent);
    if (!jsonStr) {
      return {
        ok: false,
        data: null,
        providerLabel: 'deterministic-metadata-fallback',
        errorType: 'invalid_response',
        errorMessage: 'NIM output did not contain a valid JSON object.',
      };
    }

    try {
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
        errorType: 'invalid_response',
        errorMessage: 'NIM JSON output could not be parsed.',
      };
    }
  }

  /**
   * Executes a bounded OpenAI-compatible tool-calling loop with Nemotron 3 Omni.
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
        errorMessage: 'NVIDIA_NIM_API_KEY is not configured in Worker secrets.',
        toolsInvoked: [],
      };
    }

    const messages: Array<Record<string, unknown>> = [
      {role: 'system', content: systemPrompt},
      {role: 'user', content: userPrompt},
    ];
    const toolsInvoked: string[] = [];
    const maxRounds = options.maxRounds ?? 1;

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
      if (!res.ok) {
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: res.errorType,
          errorMessage: res.errorMessage,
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

        for (const call of toolCalls.slice(0, 6)) {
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
            content: JSON.stringify(toolResult).slice(0, 3500),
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
          errorMessage: 'NIM tool-agent final reply did not contain valid JSON.',
          toolsInvoked,
        };
      }

      try {
        const parsed = JSON.parse(jsonStr) as T;
        return {
          ok: true,
          data: parsed,
          providerLabel: `nvidia-nim:${this.config.model}`,
          toolsInvoked,
        };
      } catch {
        return {
          ok: false,
          data: null,
          providerLabel: 'deterministic-metadata-fallback',
          errorType: 'invalid_response',
          errorMessage: 'NIM tool-agent returned unparseable JSON.',
          toolsInvoked,
        };
      }
    }

    return {
      ok: false,
      data: null,
      providerLabel: 'deterministic-metadata-fallback',
      errorType: 'invalid_response',
      errorMessage: 'NIM tool loop completed without returning final JSON.',
      toolsInvoked,
    };
  }
}
