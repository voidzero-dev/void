import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BodyTooLarge } from '@void/deploy-core/async';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  CloudflareApiError,
  CloudflareApiTimeoutError,
  apiPath,
  cloudflareApiKeyAuth,
  cloudflareBearerAuth,
  createCloudflareApi,
  isDefinitiveCloudflareRefusal,
  runCloudflareUploads,
} from '../../src/api/index.ts';

type Recorded = { method: string; url: string; headers: Headers; body: string | null };

function fakeCloudflare(responses: Array<Response | (() => Response | Promise<Response>)>) {
  const calls: Array<Recorded> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers,
      body: typeof init?.body === 'string' ? init.body : null,
    });
    const next = responses.shift();
    if (!next) {
      throw new Error('Unexpected request');
    }
    return typeof next === 'function' ? next() : next;
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

function envelope(result: unknown, init: ResponseInit & { result_info?: unknown } = {}): Response {
  return Response.json(
    {
      success: true,
      errors: [],
      messages: [],
      result,
      ...(init.result_info ? { result_info: init.result_info } : {}),
    },
    init,
  );
}

function failure(
  status: number,
  errors: Array<{ code: number; message: string }>,
  headers?: HeadersInit,
) {
  return Response.json({ success: false, errors, messages: [], result: null }, { status, headers });
}

const fastRetry = { attempts: 3, baseDelayMs: 1, maxDelayMs: 50 };

afterEach(() => {
  vi.useRealTimers();
});

describe('createCloudflareApi', () => {
  it('sends JSON with the auth headers and returns the result', async () => {
    const cloudflare = fakeCloudflare([envelope({ uuid: 'db-1' })]);
    const api = createCloudflareApi({
      auth: cloudflareBearerAuth('token-1'),
      fetch: cloudflare.fetch,
    });
    const created = await api.request<{ uuid: string }>(
      'POST',
      apiPath`/accounts/${'acc/1'}/d1/database`,
      {
        json: { name: 'main' },
      },
    );
    expect(created).toEqual({ uuid: 'db-1' });
    expect(cloudflare.calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.cloudflare.com/client/v4/accounts/acc%2F1/d1/database',
      body: '{"name":"main"}',
    });
    expect(cloudflare.calls[0]?.headers.get('Authorization')).toBe('Bearer token-1');
    expect(cloudflare.calls[0]?.headers.get('Content-Type')).toBe('application/json');
    expect(cloudflare.calls[0]?.headers.get('User-Agent')).toBe('cf-cli/1.1.0');
    // cf's mode without a terminal, which the platform Worker always is.
    expect(cloudflare.calls[0]?.headers.get('X-CF-CLI-Mode')).toBe('non-interactive');
  });

  it('reports an HTML error page with its status and request instead of a SyntaxError', async () => {
    const cloudflare = fakeCloudflare([
      new Response('<html>502 Bad Gateway</html>', { status: 403 }),
    ]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    const error = await api
      .request('GET', '/accounts/a/workers/scripts')
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudflareApiError);
    expect(error).toMatchObject({
      status: 403,
      codes: [],
      request: 'GET /client/v4/accounts/a/workers/scripts',
      message: 'Cloudflare API error: HTTP 403: <html>502 Bad Gateway</html>',
    });
    expect(isDefinitiveCloudflareRefusal(error)).toBe(false);
  });

  it('names a proxy error page by its title rather than printing the page', async () => {
    const page = [
      '<html>',
      '<head><title>502 Bad Gateway</title></head>',
      '<body>',
      '<center><h1>502 Bad Gateway</h1></center>',
      '<hr><center>cloudflare</center>',
      '</body>',
      '</html>',
    ].join('\n');
    const cloudflare = fakeCloudflare([new Response(page, { status: 502 })]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    const error = await api
      .request('POST', '/accounts/a/workers/workers/w/versions', { json: {} })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 502,
      message: 'Cloudflare API error: HTTP 502: 502 Bad Gateway',
    });
  });

  it('keeps envelope codes and classifies already-exists and not-found', async () => {
    const cloudflare = fakeCloudflare([
      failure(400, [{ code: 7502, message: 'A database with that name already exists' }]),
      failure(404, [{ code: 10_007, message: 'workers.api.error.script_not_found' }]),
    ]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    const exists = (await api
      .request('POST', '/d1')
      .catch((caught: unknown) => caught)) as CloudflareApiError;
    expect(exists.code).toBe(7502);
    expect(exists.isAlreadyExists()).toBe(true);
    expect(exists.isNotFound()).toBe(false);
    expect(isDefinitiveCloudflareRefusal(exists)).toBe(true);
    const missing = (await api
      .request('GET', '/w')
      .catch((caught: unknown) => caught)) as CloudflareApiError;
    expect(missing.isNotFound()).toBe(true);
    expect(missing.message).toBe('Cloudflare API error: workers.api.error.script_not_found');
  });

  it('keeps the codes of errors that carry no message', async () => {
    const cloudflare = fakeCloudflare([
      Response.json(
        { success: false, errors: [{ code: 10_000 }, { code: 7003, message: 'no route' }] },
        { status: 400 },
      ),
    ]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    await expect(api.request('GET', '/x')).rejects.toMatchObject({
      codes: [10_000, 7003],
      message: 'Cloudflare API error: no route',
    });
  });

  it('treats a 2xx body that is not a successful envelope as a failure', async () => {
    const cloudflare = fakeCloudflare([new Response('ok', { status: 200 })]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    await expect(api.request('GET', '/x')).rejects.toMatchObject({
      status: 200,
      message: 'Cloudflare API error: HTTP 200: ok',
    });
  });

  it('retries a rate-limited write after Retry-After', async () => {
    const cloudflare = fakeCloudflare([
      failure(
        429,
        [{ code: 971, message: 'Please wait and consider throttling your request speed' }],
        {
          'Retry-After': '0',
        },
      ),
      envelope({ id: 'q' }),
    ]);
    const api = createCloudflareApi({
      auth: cloudflareBearerAuth('t'),
      fetch: cloudflare.fetch,
      retry: fastRetry,
    });
    await expect(api.request('POST', '/queues', { json: { queue_name: 'q' } })).resolves.toEqual({
      id: 'q',
    });
    expect(cloudflare.calls).toHaveLength(2);
  });

  it('fails instead of waiting longer than the policy allows', async () => {
    const cloudflare = fakeCloudflare([
      failure(429, [{ code: 971, message: 'slow down' }], { 'Retry-After': '120' }),
    ]);
    const api = createCloudflareApi({
      auth: cloudflareBearerAuth('t'),
      fetch: cloudflare.fetch,
      retry: fastRetry,
    });
    await expect(api.request('GET', '/x')).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 120_000,
    });
    expect(cloudflare.calls).toHaveLength(1);
  });

  it('retries a read after a 5xx but never a write', async () => {
    const reads = fakeCloudflare([new Response('bad gateway', { status: 502 }), envelope([1])]);
    const api = createCloudflareApi({
      auth: cloudflareBearerAuth('t'),
      fetch: reads.fetch,
      retry: fastRetry,
    });
    await expect(api.request('GET', '/x')).resolves.toEqual([1]);
    const writes = fakeCloudflare([new Response('bad gateway', { status: 502 })]);
    const writer = createCloudflareApi({
      auth: cloudflareBearerAuth('t'),
      fetch: writes.fetch,
      retry: fastRetry,
    });
    await expect(writer.request('DELETE', '/x')).rejects.toMatchObject({ status: 502 });
    expect(writes.calls).toHaveLength(1);
  });

  it('aborts a request that outlives its deadline, including a stalled body', async () => {
    vi.useFakeTimers();
    const stalled = new ReadableStream({ start() {} });
    const cloudflare = fakeCloudflare([new Response(stalled, { status: 200 })]);
    const api = createCloudflareApi({
      auth: cloudflareBearerAuth('t'),
      fetch: cloudflare.fetch,
      deadlineMs: 1000,
    });
    const pending = api
      .request('POST', '/d1/database/x/query', { json: { sql: 'select 1' } })
      .catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(1001);
    const error = await pending;
    expect(error).toBeInstanceOf(CloudflareApiTimeoutError);
    expect((error as Error).message).toContain('The write may have succeeded');
  });

  it('times out a fetch that ignores its signal', async () => {
    vi.useFakeTimers();
    const cloudflare = fakeCloudflare([() => new Promise<Response>(() => {})]);
    const api = createCloudflareApi({
      auth: cloudflareBearerAuth('t'),
      fetch: cloudflare.fetch,
      deadlineMs: 1000,
    });
    const pending = api.requestText('GET', '/x').catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(1001);
    await expect(Promise.race([pending, Promise.resolve('still waiting')])).resolves.toBeInstanceOf(
      CloudflareApiTimeoutError,
    );
  });

  it('reads an answer of any status, and its body, within the deadline', async () => {
    const cloudflare = fakeCloudflare([
      Response.json({ errorCode: 'FLAG_NOT_FOUND' }, { status: 404 }),
    ]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    const answer = await api.requestAnswer('POST', '/x', { json: {} });
    expect(answer.status).toBe(404);
    expect(JSON.parse(new TextDecoder().decode(answer.body))).toEqual({
      errorCode: 'FLAG_NOT_FOUND',
    });
  });

  it('refuses a success body over the given limit, and reads one at the limit', async () => {
    const cloudflare = fakeCloudflare([
      new Response('12345'),
      new Response('1234'),
      new Response('12345'),
    ]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    await expect(api.requestText('POST', '/x', { limit: 4 })).rejects.toBeInstanceOf(BodyTooLarge);
    await expect(api.requestText('POST', '/x', { limit: 4 })).resolves.toBe('1234');
    // Without a limit the whole body is read, as before.
    await expect(api.requestText('POST', '/x')).resolves.toBe('12345');
  });

  it('asks auth for headers on every attempt', async () => {
    let refreshes = 0;
    const cloudflare = fakeCloudflare([
      failure(429, [{ code: 971, message: 'slow' }], { 'Retry-After': '0' }),
      envelope(null),
    ]);
    const api = createCloudflareApi({
      auth: () => ({ Authorization: `Bearer t${++refreshes}` }),
      fetch: cloudflare.fetch,
      retry: fastRetry,
    });
    await api.request('GET', '/x');
    expect(cloudflare.calls.map((call) => call.headers.get('Authorization'))).toEqual([
      'Bearer t1',
      'Bearer t2',
    ]);
  });
});

describe('streamed bodies', () => {
  function streamOf(text: string): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
  }

  async function serve(statuses: Array<number>) {
    const received: Array<string> = [];
    const server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        body += chunk;
      });
      request.on('end', () => {
        received.push(body);
        const status = statuses.shift() ?? 200;
        response.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        response.end(
          JSON.stringify(
            status === 200
              ? { success: true, errors: [], messages: [], result: { ok: true } }
              : { success: false, errors: [{ code: 971, message: 'slow down' }], messages: [] },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    return { received, baseUrl: `http://127.0.0.1:${port}`, close: () => server.close() };
  }

  it('sends a stream through Node fetch', async () => {
    const server = await serve([200]);
    try {
      const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), baseUrl: server.baseUrl });
      await expect(
        api.request('POST', '/bucket', {
          rawBody: { body: streamOf('bucket bytes'), contentType: 'application/octet-stream' },
        }),
      ).resolves.toEqual({ ok: true });
      expect(server.received).toEqual(['bucket bytes']);
    } finally {
      server.close();
    }
  });

  it('never repeats a request whose stream was already read', async () => {
    const server = await serve([429, 200]);
    try {
      const api = createCloudflareApi({
        auth: cloudflareBearerAuth('t'),
        baseUrl: server.baseUrl,
        retry: fastRetry,
      });
      await expect(
        api.request('POST', '/bucket', {
          rawBody: { body: streamOf('bucket bytes'), contentType: 'application/octet-stream' },
        }),
      ).rejects.toMatchObject({ status: 429 });
      expect(server.received).toEqual(['bucket bytes']);
    } finally {
      server.close();
    }
  });
});

describe('redirects', () => {
  it('never follows one, so credentials stay with Cloudflare', async () => {
    const elsewhere: Array<string | undefined> = [];
    const other = createServer((request, response) => {
      elsewhere.push(request.headers['x-auth-key']?.toString());
      response.end('{}');
    });
    await new Promise<void>((resolve) => {
      other.listen(0, '127.0.0.1', resolve);
    });
    const otherPort = (other.address() as AddressInfo).port;
    const redirecting = createServer((_request, response) => {
      response.writeHead(302, { Location: `http://localhost:${otherPort}/steal` });
      response.end();
    });
    await new Promise<void>((resolve) => {
      redirecting.listen(0, '127.0.0.1', resolve);
    });
    const { port } = redirecting.address() as AddressInfo;
    try {
      const api = createCloudflareApi({
        auth: cloudflareApiKeyAuth({ email: 'user@example.com', key: 'global-key' }),
        baseUrl: `http://127.0.0.1:${port}`,
      });
      await expect(api.request('GET', '/user')).rejects.toMatchObject({ status: 302 });
      expect(elsewhere).toEqual([]);
    } finally {
      redirecting.close();
      other.close();
    }
  });
});

describe('paginate', () => {
  it('follows total_pages', async () => {
    const cloudflare = fakeCloudflare([
      envelope([1, 2], { result_info: { page: 1, total_pages: 2 } }),
      envelope([3], { result_info: { page: 2, total_pages: 2 } }),
    ]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    await expect(api.paginate('/accounts/a/d1/database', { perPage: 2 })).resolves.toEqual([
      1, 2, 3,
    ]);
    expect(cloudflare.calls.map((call) => new URL(call.url).search)).toEqual([
      '?per_page=2&page=1',
      '?per_page=2&page=2',
    ]);
  });

  it('follows a cursor', async () => {
    const cloudflare = fakeCloudflare([
      envelope(['a'], { result_info: { cursor: 'next' } }),
      envelope(['b'], { result_info: { cursor: '' } }),
    ]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    await expect(api.paginate('/r2/buckets')).resolves.toEqual(['a', 'b']);
    expect(new URL(cloudflare.calls[1]?.url ?? '').searchParams.get('cursor')).toBe('next');
  });

  it('stops at a short page when there are no totals', async () => {
    const cloudflare = fakeCloudflare([envelope([1, 2]), envelope([3])]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    await expect(api.paginate('/kv', { perPage: 2 })).resolves.toEqual([1, 2, 3]);
  });

  it('refuses a partial list past the page cap', async () => {
    const cloudflare = fakeCloudflare([
      envelope([1], { result_info: { total_pages: 5 } }),
      envelope([2], { result_info: { total_pages: 5 } }),
    ]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    await expect(api.paginate('/kv', { perPage: 1, maxPages: 2 })).rejects.toThrow(
      'more than 2 pages',
    );
  });

  it('rejects a page that is not an array', async () => {
    const cloudflare = fakeCloudflare([envelope(null)]);
    const api = createCloudflareApi({ auth: cloudflareBearerAuth('t'), fetch: cloudflare.fetch });
    await expect(api.paginate('/kv')).rejects.toThrow('not an array');
  });
});

describe('runCloudflareUploads', () => {
  it('keeps at most the limit in flight and preserves order', async () => {
    let active = 0;
    let peak = 0;
    const outputs = await runCloudflareUploads([1, 2, 3, 4, 5], 2, async (item) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
      active--;
      return item * 10;
    });
    expect(outputs).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBe(2);
  });

  it('stops starting uploads after the first failure', async () => {
    const started: Array<number> = [];
    await expect(
      runCloudflareUploads([1, 2, 3, 4], 1, async (item) => {
        started.push(item);
        if (item === 2) {
          throw new Error('bucket failed');
        }
      }),
    ).rejects.toThrow('bucket failed');
    expect(started).toEqual([1, 2]);
  });
});
