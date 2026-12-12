import axios, { AxiosInstance } from 'axios';
import { config } from '../config';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: unknown;
  };
}

interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  stream?: boolean;
  tools?: ToolSchema[];
  tool_choice?: string;
}

export interface NativeToolCall {
  id: string;
  name: string;
  args: Record<string, any>;
}

export type StreamEvent =
  | { type: 'text_delta'; content: string }
  | { type: 'done'; content: string; toolCalls: NativeToolCall[] };

export interface StreamChatOptions {
  temperature?: number;
  maxTokens?: number;
  tools?: ToolSchema[];
}

interface ChatCompletionResponse {
  choices: Array<{
    message: {
      role: string;
      content: string;
    };
    finish_reason?: string;
  }>;
}

export class NativeToolsUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NativeToolsUnsupportedError';
  }
}

function isToolsRejection(error: any, sentTools: boolean): boolean {
  if (!sentTools) return false;
  const status = error?.response?.status;
  return status === 400 || status === 404;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function resolvePrimaryLlm(): { baseUrl: string; apiKey: string; model: string } {
  const llm = config.llm;
  return {
    baseUrl: (llm?.baseUrl || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, ''),
    apiKey: llm?.apiKey || config.nvidiaApiKey || '',
    model: llm?.model || config.nvidiaModel || 'meta/llama-3.1-70b-instruct',
  };
}

function llmProviderName(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return 'LLM';
  }
}

function extendFirst(current: string, incoming: string): string {
  if (!current) return incoming;
  if (incoming.length > current.length && incoming.startsWith(current)) return incoming;
  return current;
}

async function postStreamRequest(
  client: AxiosInstance,
  request: ChatCompletionRequest,
  name: string,
  maxRetries: number,
): Promise<any> {
  let lastError: any = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await client.post('/chat/completions', request, { responseType: 'stream' });
      return response.data;
    } catch (error: any) {
      lastError = error;
      const status = error.response?.status;
      const retryAfter = error.response?.headers?.['retry-after'];

      if (isToolsRejection(error, Boolean(request.tools))) {
        throw new NativeToolsUnsupportedError(
          `${name} rejected native tools (${status}): ${error.response?.data?.error?.message || error.message}`,
        );
      }

      if (status === 429) {
        const backoffMs = retryAfter
          ? parseInt(retryAfter, 10) * 1000
          : Math.min(2000 * Math.pow(2, attempt - 1) + Math.random() * 1000, 30000);
        console.log(`[${name}] 429 rate limited, attempt ${attempt}/${maxRetries}, retrying in ${backoffMs}ms`);
        if (attempt < maxRetries) {
          await delay(backoffMs);
          continue;
        }
      }

      if (status && status >= 400 && status < 500 && status !== 429) {
        throw new Error(`${name} stream client error ${status}: ${error.response?.data?.error?.message || error.message}`);
      }

      if (attempt < maxRetries) {
        await delay(Math.min(1000 * Math.pow(2, attempt - 1), 10000));
      }
    }
  }

  throw new Error(`${name} stream request failed after ${maxRetries} attempts: ${lastError?.message}`);
}

async function* emitStreamEvents(rawStream: any, emitDeltas: boolean): AsyncGenerator<StreamEvent> {
  let fullText = '';
  const pending = new Map<number, { id: string; name: string; argsJson: string }>();

  const applyFrame = (payload: string): StreamEvent[] => {
    let frame: any;
    try {
      frame = JSON.parse(payload);
    } catch {
      return [];
    }
    const choice = frame?.choices?.[0];
    if (!choice) return [];
    const delta = choice.delta;
    const events: StreamEvent[] = [];

    if (typeof delta?.content === 'string' && delta.content.length > 0) {
      fullText += delta.content;
      if (emitDeltas) events.push({ type: 'text_delta', content: delta.content });
    }

    if (Array.isArray(delta?.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const index = typeof tc.index === 'number' ? tc.index : 0;
        const entry = pending.get(index) ?? { id: '', name: '', argsJson: '' };
        if (tc.id) entry.id = extendFirst(entry.id, tc.id);
        if (tc.function?.name) entry.name = extendFirst(entry.name, tc.function.name);
        if (tc.function?.arguments) entry.argsJson += tc.function.arguments;
        pending.set(index, entry);
      }
    }

    return events;
  };

  const takePayload = (line: string): string | null => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return null;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return null;
    return payload;
  };

  let buffer = '';
  for await (const chunk of rawStream) {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const payload = takePayload(line);
      if (payload === null) continue;
      for (const event of applyFrame(payload)) yield event;
    }
  }
  const lastPayload = takePayload(buffer);
  if (lastPayload !== null) {
    for (const event of applyFrame(lastPayload)) yield event;
  }

  const toolCalls: NativeToolCall[] = [...pending.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, entry]) => {
      let args: Record<string, any> = {};
      if (entry.argsJson.trim()) {
        try {
          args = JSON.parse(entry.argsJson);
        } catch {
          console.warn(`[LLM] Could not parse streamed tool arguments for "${entry.name}": ${entry.argsJson}`);
        }
      }
      return { id: entry.id, name: entry.name, args };
    })
    .filter((call) => call.name);

  yield { type: 'done', content: fullText, toolCalls };
}

/**
 * Single OpenAI-compatible LLM client (defaults to NVIDIA NIM).
 * Streams with native `tools` when supported; degrades cleanly to a single
 * non-streamed completion when tools or streaming are rejected before first byte.
 */
export class LlmClient {
  private client: AxiosInstance;
  private model: string;
  private providerName: string;
  private maxRetries = 3;
  private toolsUnsupported = false;

  constructor() {
    const primary = resolvePrimaryLlm();
    if (!primary.apiKey) {
      console.warn('[LLM] No API key configured (LLM_API_KEY or NVIDIA_API_KEY required)');
    }
    this.model = primary.model;
    this.providerName = llmProviderName(primary.baseUrl);
    this.client = axios.create({
      baseURL: primary.baseUrl,
      headers: {
        Authorization: `Bearer ${primary.apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 60000,
    });
  }

  async createChatCompletion(
    messages: ChatMessage[],
    options: { temperature?: number; maxTokens?: number } = {},
  ): Promise<string> {
    const request: ChatCompletionRequest = {
      model: this.model,
      messages,
      temperature: options.temperature ?? 0.7,
      max_tokens: options.maxTokens ?? 1024,
      stream: false,
    };

    let lastError: any = null;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        const response = await this.client.post<ChatCompletionResponse>('/chat/completions', request);
        const content = response.data?.choices?.[0]?.message?.content;
        if (typeof content === 'string' && content.trim().length > 0) {
          return content;
        }
        throw new Error(`Empty or invalid response content from ${this.providerName}`);
      } catch (error: any) {
        lastError = error;
        const status = error.response?.status;
        const retryAfter = error.response?.headers?.['retry-after'];

        if (status === 429) {
          const backoffMs = retryAfter
            ? parseInt(retryAfter, 10) * 1000
            : Math.min(2000 * Math.pow(2, attempt - 1) + Math.random() * 1000, 30000);
          console.log(`[${this.providerName}] 429 rate limited, attempt ${attempt}/${this.maxRetries}, retrying in ${backoffMs}ms`);
          if (attempt < this.maxRetries) {
            await delay(backoffMs);
            continue;
          }
        }

        if (status && status >= 400 && status < 500 && status !== 429) {
          throw new Error(`${this.providerName} client error ${status}: ${error.response?.data?.error?.message || error.message}`);
        }

        if (attempt < this.maxRetries) {
          await delay(Math.min(1000 * Math.pow(2, attempt - 1), 10000));
        }
      }
    }

    throw new Error(`${this.providerName} request failed after ${this.maxRetries} attempts: ${lastError?.message}`);
  }

  private async degradedDone(messages: ChatMessage[], options: StreamChatOptions): Promise<StreamEvent> {
    const content = await this.createChatCompletion(messages, {
      temperature: options.temperature,
      maxTokens: options.maxTokens,
    });
    return { type: 'done', content, toolCalls: [] };
  }

  async *streamChatCompletion(
    messages: ChatMessage[],
    options: StreamChatOptions = {},
  ): AsyncGenerator<StreamEvent> {
    if (this.toolsUnsupported) {
      yield await this.degradedDone(messages, options);
      return;
    }

    const request: ChatCompletionRequest = {
      model: this.model,
      messages,
      temperature: options.temperature ?? 0.7,
      max_tokens: options.maxTokens ?? 1024,
      stream: true,
    };
    const emitDeltas = Boolean(options.tools && options.tools.length > 0);
    if (emitDeltas) {
      request.tools = options.tools;
      request.tool_choice = 'auto';
    }

    let emitted = false;
    try {
      const rawStream = await postStreamRequest(this.client, request, this.providerName, this.maxRetries);
      for await (const event of emitStreamEvents(rawStream, emitDeltas)) {
        if (event.type === 'text_delta') emitted = true;
        yield event;
      }
      return;
    } catch (error: any) {
      if (error instanceof NativeToolsUnsupportedError) {
        this.toolsUnsupported = true;
        console.log(`[LLM] ${this.providerName} rejected native tools — degrading to non-stream completion`);
        yield await this.degradedDone(messages, options);
        return;
      }
      if (emitted) {
        console.log(`[LLM] ${this.providerName} failed mid-stream: ${error.message}`);
        throw error;
      }
      console.log(`[LLM] ${this.providerName} stream failed before first byte (${error.message}) — falling back to non-stream completion`);
      yield await this.degradedDone(messages, options);
    }
  }
}

export const nvidiaClient = new LlmClient();
export default nvidiaClient;
