jest.mock('../../config', () => ({
  config: {
    port: 3004,
    nodeEnv: 'test',
    jwtSecret: 'test-jwt-secret',
    jwtIssuer: 'test-issuer',
    jwtAudience: 'test-audience',
    serviceJwtSecret: 'test-service-jwt',
    accessServiceUrl: 'http://access-service:3003',
    borrowServiceUrl: 'http://borrow-service:8000',
    scheduleServiceUrl: 'http://schedule-service:3002',
    userServiceUrl: 'http://user-service:3001',
    llm: {
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKey: 'nvidia-key',
      model: 'meta/llama-3.1-70b-instruct',
    },
    openRouter: { apiKey: '', model: '', baseUrl: 'https://openrouter.ai/api/v1' },
    nvidiaApiKey: 'nvidia-key',
    nvidiaModel: 'meta/llama-3.1-70b-instruct',
    nvidiaEmbedModel: 'nvidia/nv-embedqa-e5-v5',
    chromaDbUrl: 'http://localhost:8000',
    chromaCollection: 'library-kb',
    ai: { refreshMinutes: 15, mockMode: false },
    db: { host: 'localhost', port: 5432, database: 'aidb', schema: 'ai', user: 'test', password: 'test' },
    corsOrigins: [],
  },
}));

const mockPost = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    create: jest.fn(() => ({ post: mockPost })),
    isAxiosError: jest.fn(() => false),
  },
}));

import { Readable } from 'stream';
import { nvidiaClient } from '../../clients/nvidia';

const MODEL = 'meta/llama-3.1-70b-instruct';

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_books',
      description: 'Tim kiem sach',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
];

function sseReadable(frames: string[]): Readable {
  return Readable.from(frames.map((f) => `data: ${f}\n\n`));
}

function contentFrame(text: string, finish: string | null = null): string {
  return JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: finish }] });
}

function toolCallFrame(argsJson: string, finish: string | null = null): string {
  return JSON.stringify({
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search_books', arguments: argsJson } }],
        },
        finish_reason: finish,
      },
    ],
  });
}

function httpError(status: number, message: string): never {
  const err: any = new Error(`Request failed with status code ${status}`);
  err.response = { status, data: { error: { message } } };
  throw err;
}

async function collect(gen: AsyncGenerator<any>): Promise<any[]> {
  const out: any[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe('LlmClient.streamChatCompletion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (nvidiaClient as any).toolsUnsupported = false;
  });

  it('yields text_delta per arriving frame, then a single done event with full content', async () => {
    mockPost.mockImplementation((_url: string, request: any) => {
      if (request.stream && request.model === MODEL) {
        return Promise.resolve({
          data: sseReadable([contentFrame('Thu '), contentFrame('vien '), contentFrame('mo cua.', 'stop')]),
        });
      }
      throw new Error('unexpected request');
    });

    const events = await collect(
      nvidiaClient.streamChatCompletion([{ role: 'user', content: 'hi' }], { tools: TOOLS as any }),
    );

    expect(events.filter((e) => e.type === 'text_delta').map((e) => e.content)).toEqual([
      'Thu ',
      'vien ',
      'mo cua.',
    ]);
    const done = events[events.length - 1];
    expect(done).toEqual({ type: 'done', content: 'Thu vien mo cua.', toolCalls: [] });
  });

  it('stitches multi-frame native tool_calls arguments into a parsed object', async () => {
    mockPost.mockImplementation((_url: string, request: any) => {
      if (request.stream && request.model === MODEL) {
        return Promise.resolve({
          data: sseReadable([toolCallFrame(''), toolCallFrame('{"que'), toolCallFrame('ry":"react"}', 'tool_calls')]),
        });
      }
      throw new Error('unexpected request');
    });

    const events = await collect(
      nvidiaClient.streamChatCompletion([{ role: 'user', content: 'tim sach react' }], { tools: TOOLS as any }),
    );

    const done = events[events.length - 1];
    expect(done).toEqual({
      type: 'done',
      content: '',
      toolCalls: [{ id: 'call_1', name: 'search_books', args: { query: 'react' } }],
    });
    expect(events.some((e) => e.type === 'text_delta')).toBe(false);
  });

  it('sends tools + tool_choice + stream:true to the provider', async () => {
    mockPost.mockResolvedValue({ data: sseReadable([contentFrame('ok', 'stop')]) });

    await collect(nvidiaClient.streamChatCompletion([{ role: 'user', content: 'hi' }], { tools: TOOLS as any }));

    expect(mockPost).toHaveBeenCalledTimes(1);
    const request = mockPost.mock.calls[0][1];
    expect(request.stream).toBe(true);
    expect(request.tools).toEqual(TOOLS);
    expect(request.tool_choice).toBe('auto');
  });

  it('degrades to a single non-streamed done event when provider rejects tools (400)', async () => {
    mockPost.mockImplementation((_url: string, request: any) => {
      if (request.stream && request.tools) return Promise.reject(httpError(400, 'tools not supported'));
      if (!request.stream) {
        expect(request.tools).toBeUndefined();
        return Promise.resolve({ data: { choices: [{ message: { role: 'assistant', content: 'buffered reply' } }] } });
      }
      throw new Error('unexpected stream retry');
    });

    const events = await collect(
      nvidiaClient.streamChatCompletion([{ role: 'user', content: 'hi' }], { tools: TOOLS as any }),
    );

    expect(events).toEqual([{ type: 'done', content: 'buffered reply', toolCalls: [] }]);
  });

  it('falls back to non-stream completion when stream fails with 403 before first byte', async () => {
    mockPost.mockImplementation((_url: string, request: any) => {
      if (request.stream) return Promise.reject(httpError(403, 'forbidden on stream'));
      return Promise.resolve({ data: { choices: [{ message: { role: 'assistant', content: 'non-stream ok' } }] } });
    });

    const events = await collect(
      nvidiaClient.streamChatCompletion([{ role: 'user', content: 'hi' }], { tools: TOOLS as any }),
    );

    expect(events).toEqual([{ type: 'done', content: 'non-stream ok', toolCalls: [] }]);
  });

  it('memoizes tools-unsupported so later turns skip the doomed streaming attempt', async () => {
    let streamAttemptsWithTools = 0;
    mockPost.mockImplementation((_url: string, request: any) => {
      if (request.stream && request.tools) {
        streamAttemptsWithTools++;
        return Promise.reject(httpError(400, 'tools not supported'));
      }
      return Promise.resolve({ data: { choices: [{ message: { role: 'assistant', content: 'ok' } }] } });
    });

    await collect(nvidiaClient.streamChatCompletion([{ role: 'user', content: '1' }], { tools: TOOLS as any }));
    await collect(nvidiaClient.streamChatCompletion([{ role: 'user', content: '2' }], { tools: TOOLS as any }));

    expect(streamAttemptsWithTools).toBe(1);
  });
});
