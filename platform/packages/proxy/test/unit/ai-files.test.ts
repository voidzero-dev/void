import { ProxyKeyring } from '@void/platform/platform-key';
import { deriveProxyToken } from '@voidcloud/api/proxy-token';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import worker from '../../src/index.ts';

const ROOT = 'test-secret-key';
const PROJECT_ID = 'proj_000000000001';
const PLATFORM_PROXY_KEY = await ProxyKeyring.serialize(ROOT);
const AI_TOKEN = await deriveProxyToken(ProxyKeyring.fromRoot(ROOT), PROJECT_ID, 1);

type ConvertedFile = { name: string; mimeType: string; bytes: Uint8Array };

/** Reads files the way Cloudflare's binding does: `blob.type` and `await blob.arrayBuffer()`. */
function createProxyEnv() {
  const received: Array<ConvertedFile> = [];
  const toMarkdown = vi.fn(async (files: unknown) => {
    const list = (Array.isArray(files) ? files : [files]) as Array<{ name: string; blob: Blob }>;
    const results: Array<{ name: string; data: string }> = [];
    for (const { name, blob } of list) {
      received.push({
        name,
        mimeType: blob.type,
        bytes: new Uint8Array(await blob.arrayBuffer()),
      });
      results.push({ name, data: `# ${name}` });
    }
    return Array.isArray(files) ? results : results[0];
  });
  const run = vi.fn(async (_model: string, _inputs: unknown) => ({ ok: true }));
  const gateway = vi.fn(() => ({ getUrl: async () => 'https://gateway.test/v1/a/void/openai' }));
  const env = {
    AI: { toMarkdown, run, gateway },
    PLATFORM_PROXY_KEY,
    ROUTING: { get: vi.fn(async () => null) },
    API: { fetch: vi.fn(async () => Response.json({ principal: 'session' })) },
    DISPATCH: { get: vi.fn() },
    CF_ACCOUNT_ID: 'test-account',
    CF_API_TOKEN: 'test-token',
  };
  return { env, received, toMarkdown, run };
}

/** `void/ai` as an app gets it, connected to the proxy's real handler. */
async function connect(
  route: 'service binding' | 'HTTPS',
  proxyEnv: ReturnType<typeof createProxyEnv>['env'],
  {
    upstream,
    oldProxy,
    body,
  }: { upstream?: typeof fetch; oldProxy?: boolean; body?: ReadableStream } = {},
) {
  vi.resetModules();
  const { envContext } = await import('../../../../../packages/void/src/runtime/env/raw.ts');
  const { ai } = await import('../../../../../packages/void/src/runtime/ai/index.ts');
  const requests: Array<{ path: string; body: string }> = [];
  const send = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push({ path, body: String(init?.body) });
    // An older proxy handles the new route like any other route that it doesn't have.
    const target = oldProxy ? url.replace('toMarkdown-files', 'missing-route') : url;
    return await worker.fetch(
      new Request(target, body ? ({ ...init, body, duplex: 'half' } as RequestInit) : init),
      proxyEnv,
    );
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    typeof input === 'string' && input.startsWith('https://proxy.example.com/')
      ? await send(input, init)
      : await upstream!(input, init),
  );
  const appEnv =
    route === 'HTTPS'
      ? {
          __VOID_TOKEN: 'user-token',
          __VOID_PROJECT_ID: PROJECT_ID,
          __VOID_PROXY_URL: 'https://proxy.example.com',
        }
      : {
          __VOID_PROXY: { fetch: send },
          __PROJECT_ID: PROJECT_ID,
          __VOID_PROXY_TOKEN: AI_TOKEN,
        };
  const app = <T>(call: (client: typeof ai) => Promise<T>) =>
    envContext.run({ ...appEnv, OPENAI_API_KEY: 'sk-test' }, () => call(ai));
  return Object.assign(app, { requests });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(['service binding', 'HTTPS'] as const)('files through the AI proxy (%s)', (route) => {
  it('converts a list of files', async () => {
    const { env, received } = createProxyEnv();
    const app = await connect(route, env);
    const result = await app((ai) =>
      ai.toMarkdown([
        {
          name: 'a.pdf',
          blob: new Blob([Uint8Array.of(0, 255, 128)], { type: 'application/pdf' }),
        },
        { name: 'b.html', blob: new File(['<p>'], 'other.html', { type: 'text/html' }) },
      ]),
    );
    expect(received).toEqual([
      { name: 'a.pdf', mimeType: 'application/pdf', bytes: Uint8Array.of(0, 255, 128) },
      { name: 'b.html', mimeType: 'text/html', bytes: Uint8Array.of(60, 112, 62) },
    ]);
    expect(result).toEqual([
      { name: 'a.pdf', data: '# a.pdf' },
      { name: 'b.html', data: '# b.html' },
    ]);
  });

  it('converts one file and returns one result', async () => {
    const { env, received } = createProxyEnv();
    const app = await connect(route, env);
    const result = await app((ai) =>
      ai.toMarkdown({ name: 'a.txt', blob: new Blob(['hi'], { type: 'text/plain' }) }),
    );
    expect(received).toEqual([
      { name: 'a.txt', mimeType: 'text/plain', bytes: Uint8Array.of(104, 105) },
    ]);
    expect(result).toEqual({ name: 'a.txt', data: '# a.txt' });
  });

  it('converts only the part of a buffer that the Blob was made from', async () => {
    const { env, received } = createProxyEnv();
    const app = await connect(route, env);
    const part = Uint8Array.of(9, 9, 1, 2, 9).subarray(2, 4);
    await app((ai) => ai.toMarkdown({ name: 'a.bin', blob: new Blob([part]) }));
    expect(received).toEqual([{ name: 'a.bin', mimeType: '', bytes: Uint8Array.of(1, 2) }]);
  });

  it('names a file that is not a Blob and sends nothing', async () => {
    const { env } = createProxyEnv();
    const app = await connect(route, env);
    await expect(
      app((ai) => ai.toMarkdown([{ name: 'a.pdf', blob: Uint8Array.of(1) as never }])),
    ).rejects.toThrow("ai: ai.toMarkdown() needs a Blob as 'blob' for 'a.pdf'. For bytes");
    await expect(app((ai) => ai.toMarkdown(Uint8Array.of(1) as never))).rejects.toThrow(
      "ai: ai.toMarkdown() needs a Blob as 'blob'. For bytes",
    );
    expect(app.requests).toEqual([]);
  });

  it.each([undefined, null, 5])('passes a document with the name %s on', async (name) => {
    const { env, received } = createProxyEnv();
    const app = await connect(route, env);
    // A direct deployment also leaves it to Cloudflare to accept or refuse the name.
    await app((ai) => ai.toMarkdown([{ name: name as never, blob: new Blob(['x']) }]));
    expect(received).toEqual([{ name, mimeType: '', bytes: Uint8Array.of(120) }]);
  });

  it("reports Cloudflare's reason when it can't convert a file", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { env, toMarkdown } = createProxyEnv();
    toMarkdown.mockRejectedValue(new Error('Unsupported file type: bad'));
    const app = await connect(route, env);
    await expect(
      app((ai) => ai.toMarkdown({ name: 'a.bad', blob: new Blob(['x']) })),
    ).rejects.toThrow(
      `ai: Proxy request failed with 502: '{"error":"Unsupported file type: bad"}'.`,
    );
  });

  it("doesn't keep the encoded files while Cloudflare converts them", async () => {
    const { env, toMarkdown } = createProxyEnv();
    const app = await connect(route, env);
    const parse = vi.spyOn(JSON, 'parse');
    let held = '';
    toMarkdown.mockImplementation(async () => {
      held = JSON.stringify(parse.mock.results);
      return [];
    });
    const blob = new Blob(['some file']);
    await app((ai) => ai.toMarkdown([{ name: 'a.txt', blob }]));
    await app((ai) => ai.toMarkdown({ name: 'b.txt', blob }));
    expect(held).toContain('b.txt');
    expect(held).not.toContain(btoa('some file'));
  });

  it('says that an upload took too long', async () => {
    const { env } = createProxyEnv();
    const app = await connect(route, env, { body: new ReadableStream() });
    vi.useFakeTimers();
    const error = app((ai) => ai.toMarkdown({ name: 'a.txt', blob: new Blob(['x']) })).catch(
      String,
    );
    await vi.waitFor(() => expect(app.requests).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await error).toBe(
      'Error: ai: The files for ai.toMarkdown() took too long to reach the Void platform. Try again, or send fewer or smaller files in one call.',
    );
  });

  it('stops reading a stream for a provider when the signal aborts', async () => {
    const { env } = createProxyEnv();
    const app = await connect(route, env);
    const controller = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const call = app((ai) =>
      ai.provider('openai').fetch('/audio', {
        body,
        signal: controller.signal,
      }),
    );
    expect(body.locked).toBe(true);
    controller.abort(new Error('stopped'));
    await expect(call).rejects.toThrow('stopped');
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(app.requests).toEqual([]);
  });

  it('stops reading a stream for a provider above the limit', async () => {
    const { env } = createProxyEnv();
    const app = await connect(route, env);
    const cancel = vi.fn();
    let chunks = 0;
    const body = new ReadableStream({
      pull(controller) {
        chunks++;
        controller.enqueue(new Uint8Array(1024 * 1024));
        if (chunks === 12) {
          controller.close();
        }
      },
      cancel,
    });
    await expect(app((ai) => ai.provider('openai').fetch('/audio', { body }))).rejects.toThrow(
      'ai: The stream for ai.provider().fetch() is too large. A Void platform takes about 6 MiB in one request.',
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(chunks).toBeLessThan(10);
    expect(app.requests).toEqual([]);
  });

  it('reads model input getters once when sending a request', async () => {
    const { env, run } = createProxyEnv();
    const app = await connect(route, env);
    const prompts = ['first', 'second'];
    await app((ai) =>
      ai.run('@cf/model', {
        get prompt() {
          return prompts.shift();
        },
      }),
    );
    expect(run.mock.calls[0][1]).toEqual({ prompt: 'first' });
    expect(prompts).toEqual(['second']);
  });

  it('checks only the model inputs that JSON sends', async () => {
    const { env, run } = createProxyEnv();
    const app = await connect(route, env);
    const upload = { file: new Blob(['x']), toJSON: () => ({ id: 1 }) };
    await app((ai) => ai.run('@cf/model', { upload }));
    expect(run.mock.calls[0][1]).toEqual({ upload: { id: 1 } });

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(app((ai) => ai.run('@cf/model', circular))).rejects.toThrow(
      'Converting circular structure to JSON',
    );
  });

  it('sends the bytes of a stream as a provider body', async () => {
    const { env } = createProxyEnv();
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    const app = await connect(route, env, { upstream });
    await app((ai) =>
      ai.provider('openai').fetch('/audio', { body: new Blob([Uint8Array.of(0, 255)]).stream() }),
    );
    const sent = new Response(upstream.mock.calls[0][1]!.body);
    expect([...new Uint8Array(await sent.arrayBuffer())]).toEqual([0, 255]);
  });

  it('passes app data that looks like an encoded file on unchanged', async () => {
    const { env, run, toMarkdown } = createProxyEnv();
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    const app = await connect(route, env, { upstream });
    const data = { __voidFile: true, data: 'AAAA', name: 'a.pdf', type: 'application/pdf' };
    await app((ai) => ai.run('@cf/model', { data, list: [data] }));
    expect(run.mock.calls[0][1]).toEqual({ data, list: [data] });

    await app((ai) => ai.provider('openai').fetch('/chat', { body: { data } }));
    expect(JSON.parse(String(upstream.mock.calls[0][1]!.body))).toEqual({ data });

    // Not a file, so it is refused instead of converted.
    await expect(app((ai) => ai.toMarkdown([data as never]))).rejects.toThrow('needs a Blob');
    expect(toMarkdown).not.toHaveBeenCalled();
  });

  it.each([
    ['Blob', () => new Blob(['x'])],
    ['Blob', () => ({ toJSON: () => ({ file: new Blob(['x']) }) })],
    ['Blob', () => new File(['x'], 'x.wav')],
    ['ArrayBuffer', () => new ArrayBuffer(1)],
    ['DataView', () => new DataView(new ArrayBuffer(1))],
    ['ReadableStream', () => new Blob(['x']).stream()],
    ['FormData', () => new FormData()],
  ])('refuses a %s in model inputs instead of sending {}', async (type, value) => {
    const { env } = createProxyEnv();
    const app = await connect(route, env);
    const inputs = { audio: { body: value(), contentType: 'audio/wav' } };
    const message = new RegExp(`can't take the ${type} in this call.* Array\\.from\\(bytes\\)`);
    await expect(app((ai) => ai.run('@cf/model', inputs))).rejects.toThrow(message);
    await expect(app((ai) => ai.stream('@cf/model', inputs))).rejects.toThrow(message);
    await expect(app((ai) => ai.image('@cf/model', { list: [value()] }))).rejects.toThrow(message);
    expect(app.requests).toEqual([]);
  });

  it('rejects a batch that cannot fit before reading any file', async () => {
    const { env } = createProxyEnv();
    const app = await connect(route, env);
    // The raw bytes would fit in 6 MiB. Each file has its own base64 padding.
    const blob = new Blob([new Uint8Array(2 * 1024 * 1024 - 1)]);
    const read = vi.spyOn(blob, 'arrayBuffer');
    const files = ['a', 'b', 'c'].map((name) => ({ name, blob }));
    await expect(app((ai) => ai.toMarkdown(files))).rejects.toThrow('too large');
    expect(read).not.toHaveBeenCalled();
    expect(app.requests).toEqual([]);
  });

  it('accepts files up to the request limit and names the limit above it', async () => {
    const { env, received } = createProxyEnv();
    const app = await connect(route, env);
    // The name fills the request up to an exact size.
    const convert = (blob: Blob, nameLength: number) =>
      app((ai) => ai.toMarkdown([{ name: 'n'.repeat(nameLength), blob }]));
    const limit = 8 * 1024 * 1024;
    const bytes = new Uint8Array(6 * 1024 * 1024 - 3000).fill(7);
    const blob = new Blob([bytes], { type: 'application/pdf' });
    await convert(new Blob([], { type: blob.type }), 1);
    const nameLength = limit - app.requests[0].body.length - (bytes.length / 3) * 4 + 1;

    await convert(blob, nameLength - 1);
    await convert(blob, nameLength);
    await expect(convert(blob, nameLength + 1)).rejects.toThrow(
      'ai: The files for ai.toMarkdown() are too large. This Void platform takes about 6 MiB of files in one call.',
    );
    expect(app.requests.slice(1).map(({ body }) => body.length)).toEqual([
      limit - 1,
      limit,
      limit + 1,
    ]);
    expect(received.map((file) => file.bytes.length)).toEqual([0, bytes.length, bytes.length]);
  });

  it.each([
    ['small', 10],
    ['larger than an older proxy reads', 1024 * 1024],
  ])('asks for a platform upgrade when the proxy is older (%s file)', async (_name, size) => {
    const { env, toMarkdown } = createProxyEnv();
    const app = await connect(route, env, { oldProxy: true });
    await expect(
      app((ai) => ai.toMarkdown({ name: 'a.pdf', blob: new Blob([new Uint8Array(size)]) })),
    ).rejects.toThrow(
      'ai: This Void platform cannot convert files with ai.toMarkdown() yet. Ask its administrator to upgrade with `void platform upgrade`.',
    );
    expect(toMarkdown).not.toHaveBeenCalled();
  });

  it('sends calls without files to the routes that an older proxy has', async () => {
    const { env } = createProxyEnv();
    const app = await connect(route, env, { oldProxy: true });
    const inputs = { image: [1, 2], bytes: Uint8Array.of(5), text: 'hi', missing: undefined };
    await app((ai) => ai.run('@cf/model', inputs));
    await app((ai) => ai.toMarkdown([]));
    expect(app.requests.map(({ path }) => path)).toEqual(['/ai/run', '/ai/toMarkdown']);
    expect(JSON.parse(app.requests[0].body).inputs).toEqual({
      image: [1, 2],
      bytes: { 0: 5 },
      text: 'hi',
    });
    expect(JSON.parse(app.requests[1].body).inputs).toEqual([]);
  });

  it('keeps file contents out of errors and logs', async () => {
    const log = (['log', 'warn', 'error'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const { env, toMarkdown } = createProxyEnv();
    toMarkdown.mockRejectedValue(new Error('conversion failed'));
    const app = await connect(route, env);
    const error = await app((ai) =>
      ai.toMarkdown({ name: 'a.txt', blob: new Blob(['private text']) }),
    ).catch(String);
    const output = JSON.stringify([error, log.map((spy) => spy.mock.calls)]);
    expect(output).toContain('conversion failed');
    expect(output).not.toContain('private text');
    expect(output).not.toContain(btoa('private text'));
  });
});

describe('/ai/toMarkdown-files', () => {
  it.each([
    ['a plain value', 'secret-value', 'invalid file'],
    ['a document without a file', { name: 'secret-value' }, 'invalid file'],
    ['a list with a plain value', ['secret-value'], 'invalid file'],
    [
      'broken base64',
      { name: 'a.pdf', blob: { __voidFile: true, data: 'secret-value!' } },
      'invalid file data',
    ],
  ])('refuses %s without repeating it', async (_name, inputs, error) => {
    const { env, toMarkdown } = createProxyEnv();
    const response = await worker.fetch(
      new Request('https://proxy/ai/toMarkdown-files', {
        method: 'POST',
        body: JSON.stringify({ inputs, projectId: PROJECT_ID, aiToken: AI_TOKEN }),
      }),
      env,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(toMarkdown).not.toHaveBeenCalled();
  });
});
