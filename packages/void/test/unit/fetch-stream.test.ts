import { describe, expect, it, vi, beforeEach } from 'vite-plus/test';

// Mock ofetch before importing the module
vi.mock('ofetch', () => {
  return {
    ofetch: Object.assign(vi.fn(), {
      raw: vi.fn(),
    }),
    FetchError: class FetchError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'FetchError';
      }
    },
  };
});

declare module 'void/routes' {
  interface RouteMap {
    '/api/stream/[...path]': RouteMap['/api/stream/:path{.+}'];
    '/api/chat': {
      POST: { input: { body: { messages: Array<unknown> } }; output: unknown };
    };
    '/api/stream': {
      POST: { input: Record<never, never>; output: unknown };
    };
    '/api/stream/:path{.+}': {
      POST: { input: { params: { path: string } }; output: unknown };
    };
  }
}

import { ofetch } from 'ofetch';
import { fetchStream } from '../../src/runtime/client/fetch-stream.ts';
import { UsageLimit } from '../../src/runtime/limits/index.ts';

function makeSSEStream(chunks: Array<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('fetchStream', () => {
  it.each(['/api/stream/[...path]', '/api/stream/:path{.+}'] as const)(
    'expands catch-all tokens in %s',
    async (path) => {
      vi.mocked(ofetch.raw).mockResolvedValue({ _data: null } as never);
      await fetchStream(path, { params: { path: 'docs/start here' } }).next();
      expect(ofetch.raw).toHaveBeenCalledWith('/api/stream/docs/start%20here', expect.anything());
    },
  );
  it('parses Workers AI JSON SSE format', async () => {
    const stream = makeSSEStream([
      'data: {"response":"Hello"}\n\n',
      'data: {"response":" world"}\n\n',
      'data: [DONE]\n\n',
    ]);

    vi.mocked(ofetch.raw).mockResolvedValue({
      _data: stream,
      status: 200,
      headers: new Headers(),
    } as unknown as Awaited<ReturnType<typeof ofetch.raw>>);

    const chunks: Array<string> = [];
    for await (const chunk of fetchStream('/api/chat', {
      method: 'POST',
      body: { messages: [] },
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(['Hello', ' world']);
  });

  it('parses plain text SSE data', async () => {
    const stream = makeSSEStream(['data: hello\n\n', 'data: world\n\n', 'data: [DONE]\n\n']);

    vi.mocked(ofetch.raw).mockResolvedValue({
      _data: stream,
      status: 200,
      headers: new Headers(),
    } as unknown as Awaited<ReturnType<typeof ofetch.raw>>);

    const chunks: Array<string> = [];
    for await (const chunk of fetchStream('/api/stream', { method: 'POST' })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(['hello', 'world']);
  });

  it('handles chunked SSE data split across reads', async () => {
    const stream = makeSSEStream([
      'data: {"respo',
      'nse":"chunk1"}\n\ndata: {"response":"chunk2"}\n\n',
      'data: [DONE]\n\n',
    ]);

    vi.mocked(ofetch.raw).mockResolvedValue({
      _data: stream,
      status: 200,
      headers: new Headers(),
    } as unknown as Awaited<ReturnType<typeof ofetch.raw>>);

    const chunks: Array<string> = [];
    for await (const chunk of fetchStream('/api/stream', { method: 'POST' })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(['chunk1', 'chunk2']);
  });

  it('ignores SSE comments (lines starting with :)', async () => {
    const stream = makeSSEStream([
      ': this is a comment\n',
      'data: {"response":"hello"}\n\n',
      'data: [DONE]\n\n',
    ]);

    vi.mocked(ofetch.raw).mockResolvedValue({
      _data: stream,
      status: 200,
      headers: new Headers(),
    } as unknown as Awaited<ReturnType<typeof ofetch.raw>>);

    const chunks: Array<string> = [];
    for await (const chunk of fetchStream('/api/stream', { method: 'POST' })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(['hello']);
  });

  it('handles empty body gracefully', async () => {
    vi.mocked(ofetch.raw).mockResolvedValue({
      _data: null,
      status: 200,
      headers: new Headers(),
    } as unknown as Awaited<ReturnType<typeof ofetch.raw>>);

    const chunks: Array<string> = [];
    for await (const chunk of fetchStream('/api/stream', { method: 'POST' })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([]);
  });

  it('passes correct options to ofetch', async () => {
    const stream = makeSSEStream(['data: [DONE]\n\n']);

    vi.mocked(ofetch.raw).mockResolvedValue({
      _data: stream,
      status: 200,
      headers: new Headers(),
    } as unknown as Awaited<ReturnType<typeof ofetch.raw>>);

    for await (const _ of fetchStream('/api/chat', {
      method: 'POST',
      body: { messages: [] },
      headers: { 'x-custom': 'value' },
    })) {
      // Consume the generator to exhaust the mocked stream.
    }

    expect(ofetch.raw).toHaveBeenCalledWith('/api/chat', {
      method: 'POST',
      body: { messages: [] },
      query: undefined,
      headers: { 'x-custom': 'value' },
      signal: undefined,
      baseURL: undefined,
      responseType: 'stream',
    });
  });
});

it('keeps the terminal event type across a split CRLF', async () => {
  vi.mocked(ofetch.raw).mockResolvedValue({
    _data: makeSSEStream(['event: void:error\r', '\ndata: {"message":"Interrupted"}\r\n\r\n']),
  } as never);
  await expect(fetchStream('/api/stream').next()).rejects.toThrow('Interrupted');
});

it('rejects a terminal interruption instead of displaying it as generated text', async () => {
  vi.mocked(ofetch.raw).mockResolvedValue({
    _data: makeSSEStream([
      'data: {"response":"partial"}\n\n',
      'event: void:error\ndata: {"message":"Generation was interrupted."}\n\n',
    ]),
  } as never);
  const stream = fetchStream('/api/stream');
  expect(await stream.next()).toMatchObject({ value: 'partial' });
  await expect(stream.next()).rejects.toThrow('Generation was interrupted.');
});

it.each([false, true])(
  'preserves typed terminal limits (unterminated=%s)',
  async (unterminated) => {
    const limit = {
      code: 'usage_limit',
      resource: 'ai',
      reason: 'monthly_quota',
      message: 'Allowance exhausted',
      retryAt: '2099-01-01T00:00:00.000Z',
    };
    vi.mocked(ofetch.raw).mockResolvedValue({
      _data: makeSSEStream([
        'data: {"response":"partial"}\n\n',
        `event: void:limit\ndata: ${JSON.stringify(limit)}${unterminated ? '' : '\n\n'}`,
      ]),
    } as never);
    const stream = fetchStream('/api/stream');
    expect(await stream.next()).toMatchObject({ value: 'partial' });
    const next = stream.next();
    await expect(next).rejects.toBeInstanceOf(UsageLimit);
    await expect(next).rejects.toMatchObject(limit);
  },
);

it('preserves typed HTTP limits before streaming starts', async () => {
  const limit = new UsageLimit({
    resource: 'ai',
    reason: 'rate_limit',
    message: 'Try later',
    retryAt: '2099-01-01T00:00:00.000Z',
  });
  vi.mocked(ofetch.raw).mockRejectedValue(
    Object.assign(new Error('429'), { response: limit.response() }),
  );
  const next = fetchStream('/api/stream').next();
  await expect(next).rejects.toBeInstanceOf(UsageLimit);
  await expect(next).rejects.toMatchObject({ message: 'Try later', retryAt: limit.retryAt });
});

it('preserves ordinary HTTP errors', async () => {
  const error = Object.assign(new Error('network failed'), {
    response: new Response(null, { status: 503 }),
  });
  vi.mocked(ofetch.raw).mockRejectedValue(error);
  await expect(fetchStream('/api/stream').next()).rejects.toBe(error);
});

/** An SSE body that stays open after `chunks`, like a model still generating. */
function openSSEStream(chunks: Array<string>) {
  const encoder = new TextEncoder();
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
    },
    cancel,
  });
  return { stream, cancel };
}

describe('stopping early', () => {
  it('cancels the response body when the consumer breaks out of the loop', async () => {
    const { stream, cancel } = openSSEStream(['data: first\n\n', 'data: second\n\n']);
    vi.mocked(ofetch.raw).mockResolvedValue({ _data: stream } as never);
    for await (const chunk of fetchStream('/api/stream')) {
      expect(chunk).toBe('first');
      break;
    }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels the response body after [DONE]', async () => {
    const { stream, cancel } = openSSEStream(['data: hello\n\ndata: [DONE]\n\n']);
    vi.mocked(ofetch.raw).mockResolvedValue({ _data: stream } as never);
    const chunks: Array<string> = [];
    for await (const chunk of fetchStream('/api/stream')) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual(['hello']);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('finishes on [DONE] while a cloned response is still unread', { timeout: 1000 }, async () => {
    const { stream } = openSSEStream(['data: hello\n\ndata: [DONE]\n\n']);
    const response = new Response(stream);
    response.clone();
    vi.mocked(ofetch.raw).mockResolvedValue({ _data: response.body } as never);
    const chunks: Array<string> = [];
    for await (const chunk of fetchStream('/api/stream')) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual(['hello']);
  });

  it('rejects with the generation error when cancelling the body fails', async () => {
    const { stream, cancel } = openSSEStream([
      'event: void:error\ndata: {"message":"Model crashed."}\n\n',
    ]);
    cancel.mockRejectedValue(new Error('cleanup failed'));
    vi.mocked(ofetch.raw).mockResolvedValue({ _data: stream } as never);
    await expect(fetchStream('/api/stream').next()).rejects.toThrow('Model crashed.');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('rejects with the read error when the body fails', async () => {
    const error = new Error('connection reset');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(error);
      },
    });
    vi.mocked(ofetch.raw).mockResolvedValue({ _data: stream } as never);
    await expect(fetchStream('/api/stream').next()).rejects.toBe(error);
  });
});

it('delivers data frames without a space after the colon', async () => {
  vi.mocked(ofetch.raw).mockResolvedValue({
    _data: makeSSEStream(['data:x\n\n', 'data:  indented\n\n', 'data:{"response":"y"}']),
  } as never);
  const chunks: Array<string> = [];
  for await (const chunk of fetchStream('/api/stream')) {
    chunks.push(chunk);
  }
  expect(chunks).toEqual(['x', ' indented', 'y']);
});

it('keeps the spaces at the end of plain text frames', async () => {
  vi.mocked(ofetch.raw).mockResolvedValue({
    _data: makeSSEStream([
      ': keep-alive\n\nid: 1\ndata: Hello \n\n',
      'data: wor',
      'ld \r\n\r\ndata:  \r\r',
      'data: \n\n',
      'data: {"response":"again "} \n\n',
      'data: ! ',
    ]),
  } as never);
  const chunks: Array<string> = [];
  for await (const chunk of fetchStream('/api/stream')) {
    chunks.push(chunk);
  }
  expect(chunks).toEqual(['Hello ', 'world ', ' ', '', 'again ', '! ']);
});

it.each(['data: last\n\ndata: [DONE] \n\ndata: late\n\n', 'data: last\n\ndata: [DONE] '])(
  'finishes on [DONE] followed by a space in %j',
  async (text) => {
    vi.mocked(ofetch.raw).mockResolvedValue({ _data: makeSSEStream([text]) } as never);
    const chunks: Array<string> = [];
    for await (const chunk of fetchStream('/api/stream')) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual(['last']);
  },
);
