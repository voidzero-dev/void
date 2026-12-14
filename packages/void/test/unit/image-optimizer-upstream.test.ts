import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { html } from '../../src/runtime/html.ts';
import { ImageResponse } from '../../src/runtime/image/generate/image-response.ts';
import { IMAGES_BINDING_MAX_INPUT_BYTES } from '../../src/runtime/image/optimize/config.ts';
import {
  ImageError,
  INTERNAL_INVALID,
  NOT_ALLOWED,
  UPSTREAM_INVALID,
  UPSTREAM_TIMED_OUT,
} from '../../src/runtime/image/optimize/optimizer/image-error.ts';
import {
  fetchRemoteImage,
  loadLocalImage,
} from '../../src/runtime/image/optimize/optimizer/upstream.ts';
import type {
  LocalImageLoader,
  RemoteImageOptions,
} from '../../src/runtime/image/optimize/optimizer/upstream.ts';
import { UsageLimit } from '../../src/runtime/limits/index.ts';

const JPEG = Uint8Array.of(0xff, 0xd8, 0xff);
const PNG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

async function failure(
  promise: Promise<unknown>,
): Promise<{ status: number; message: string; retryAfter?: string | null }> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ImageError);
  const { statusCode: status, message, retryAfter } = error as ImageError;
  return retryAfter === undefined ? { status, message } : { status, message, retryAfter };
}

/** A body of `total` bytes sent in 1 MB chunks, made only as it is read. */
function chunked(total: number): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(1_000_000);
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      const size = Math.min(chunk.byteLength, total - sent);
      if (size === 0) {
        controller.close();
        return;
      }
      sent += size;
      controller.enqueue(chunk.subarray(0, size));
    },
  });
}

const never = (): Promise<never> => new Promise(() => {});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('fetchRemoteImage', () => {
  /** A remote origin whose paths answer with the given responses. */
  function origin(routes: Record<string, () => Response | Promise<Response>>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const route = routes[new URL(url).pathname];
      return route ? route() : new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } });
    });
    const options = (extra: Partial<RemoteImageOptions> = {}): RemoteImageOptions => ({
      dangerouslyAllowLocalIp: false,
      fetch,
      ...extra,
    });
    return { calls, options };
  }
  const redirect =
    (location: string, status = 302) =>
    () =>
      new Response(null, { status, headers: { location } });

  it('fetches without client headers and returns the type, policy and validator', async () => {
    const { calls, options } = origin({
      '/a.png': () =>
        new Response(PNG, {
          headers: {
            'content-type': 'image/png',
            'cache-control': 'public, max-age=600',
            etag: '"upstream"',
          },
        }),
    });
    expect(await fetchRemoteImage('https://images.test/a.png', options())).toEqual({
      bytes: PNG,
      contentType: 'image/png',
      cacheControl: 'public, max-age=600',
      etag: Buffer.from('"upstream"').toString('base64url'),
    });
    expect(calls).toEqual([
      {
        url: 'https://images.test/a.png',
        init: expect.objectContaining({
          method: 'GET',
          redirect: 'manual',
          headers: { accept: '*/*', 'accept-language': '*', 'sec-fetch-mode': 'cors' },
        }),
      },
    ]);
  });

  it.each(['127.0.0.1', 'localhost', '[::1]', '169.254.169.254'])(
    'refuses the private host %s before connecting unless allowed',
    async (host) => {
      const { calls, options } = origin({});
      expect(await failure(fetchRemoteImage(`http://${host}/a.jpg`, options()))).toEqual({
        status: 400,
        message: NOT_ALLOWED,
      });
      expect(calls).toEqual([]);
      await fetchRemoteImage(`http://${host}/a.jpg`, options({ dangerouslyAllowLocalIp: true }));
      expect(calls).toHaveLength(1);
    },
  );

  it('follows up to 3 redirects, cancels their bodies and answers 508 past that', async () => {
    let cancelled = false;
    const { calls, options } = origin({
      '/0': () =>
        new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), {
          status: 301,
          headers: { location: '/1' },
        }),
      '/1': redirect('https://cdn.images.test/2', 307),
      '/2': redirect('/3', 308),
      '/loop': redirect('/loop'),
    });
    expect((await fetchRemoteImage('https://images.test/0', options())).bytes).toEqual(JPEG);
    expect(calls.map((call) => call.url)).toEqual([
      'https://images.test/0',
      'https://images.test/1',
      'https://cdn.images.test/2',
      'https://cdn.images.test/3',
    ]);
    expect(cancelled).toBe(true);

    calls.length = 0;
    expect(await failure(fetchRemoteImage('https://images.test/loop', options()))).toEqual({
      status: 508,
      message: UPSTREAM_INVALID,
    });
    expect(calls).toHaveLength(4);
  });

  it.each<[string, string, { status: number; message: string }]>([
    ['a private literal', 'http://[::ffff:7f00:1]/', { status: 400, message: NOT_ALLOWED }],
    // A DNS name that resolves to a private address passes the literal check.
    ['a refused host', 'http://169.254.169.254.nip.io/', { status: 400, message: NOT_ALLOWED }],
    ['an unparsable location', 'http://[bad', { status: 500, message: UPSTREAM_INVALID }],
    ['a non-HTTP location', 'ftp://images.test/a.jpg', { status: 500, message: UPSTREAM_INVALID }],
  ])('fails a redirect to %s without fetching it', async (_name, location, expected) => {
    const { calls, options } = origin({ '/r': redirect(location) });
    // The endpoint refuses targets outside remotePatterns; each hop is also checked for a private literal.
    const isAllowedRedirect = (url: URL) => !url.hostname.endsWith('nip.io');
    expect(
      await failure(fetchRemoteImage('https://images.test/r', options({ isAllowedRedirect }))),
    ).toEqual(expected);
    expect(calls).toHaveLength(1);
  });

  it.each<[string, () => Response | Promise<Response>, { status: number; message: string }]>([
    [
      'a 404',
      () => new Response('no', { status: 404 }),
      { status: 404, message: UPSTREAM_INVALID },
    ],
    [
      'a 503',
      () => new Response('no', { status: 503 }),
      { status: 503, message: UPSTREAM_INVALID },
    ],
    ['an empty body', () => new Response(null), { status: 400, message: UPSTREAM_INVALID }],
    [
      'a connection failure',
      () => Promise.reject(new TypeError('fetch failed')),
      { status: 500, message: UPSTREAM_INVALID },
    ],
    [
      'a body over 20 MB',
      () => new Response(chunked(IMAGES_BINDING_MAX_INPUT_BYTES + 1)),
      { status: 413, message: UPSTREAM_INVALID },
    ],
  ])('fails on %s', async (_name, answer, expected) => {
    const { options } = origin({ '/a.jpg': answer });
    expect(await failure(fetchRemoteImage('https://images.test/a.jpg', options()))).toEqual(
      expected,
    );
  });

  it('reads a body of exactly 20 MB', async () => {
    const { options } = origin({
      '/a.jpg': () => new Response(chunked(IMAGES_BINDING_MAX_INPUT_BYTES)),
    });
    const { bytes } = await fetchRemoteImage('https://images.test/a.jpg', options());
    expect(bytes.byteLength).toBe(IMAGES_BINDING_MAX_INPUT_BYTES);
  });

  it('answers 504 when the headers or the body stall', async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(JPEG),
    });
    const { options } = origin({
      // A fetch rejects when its signal aborts.
      '/headers': () => never(),
      '/body': () => new Response(stalled),
    });
    const abortable = options({ timeoutMs: 20 });
    const fetch = abortable.fetch!;
    abortable.fetch = (url, init) =>
      Promise.race([
        fetch(url, init),
        new Promise<never>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
      ]);
    for (const path of ['/headers', '/body']) {
      expect(await failure(fetchRemoteImage(`https://images.test${path}`, abortable))).toEqual({
        status: 504,
        message: UPSTREAM_TIMED_OUT,
      });
    }
  });
});

describe('loadLocalImage', () => {
  const image = (headers?: Record<string, string>) =>
    new Response(JPEG, { headers: { 'content-type': 'image/jpeg', ...headers } });
  const loader = (
    answer: (request: Request) => Response | Promise<Response>,
    fromAssets = false,
  ): LocalImageLoader & { requests: Array<Request> } => {
    const requests: Array<Request> = [];
    return Object.assign(
      async (request: Request) => {
        requests.push(request);
        return { response: await answer(request), fromAssets };
      },
      { requests },
    );
  };

  it('requests the source with an empty GET and reports whether a static file answered', async () => {
    const load = loader(() => image({ 'cache-control': 'public, max-age=0', etag: 'W/"1"' }), true);
    expect(await loadLocalImage(load, '/my photo.jpg?x=1', 'https://app.test/_void/image')).toEqual(
      {
        bytes: JPEG,
        contentType: 'image/jpeg',
        cacheControl: 'public, max-age=0',
        etag: Buffer.from('W/"1"').toString('base64url'),
        fromAssets: true,
      },
    );
    const [request] = load.requests;
    expect([request.method, request.url, [...request.headers]]).toEqual([
      'GET',
      'https://app.test/my%20photo.jpg?x=1',
      [],
    ]);
  });

  it('reports the shared cache time and Cache-Tag only for what a route answered', async () => {
    const headers = { 'cache-control': 'public, max-age=3600', 'cache-tag': 'og' };
    const route = await loadLocalImage(
      loader(() => image(headers)),
      '/a',
      'https://app.test/',
    );
    expect(route).toMatchObject({ sharedMaxAge: 3600, cacheTag: 'og' });
    expect(route).not.toHaveProperty('fromAssets');
    const file = await loadLocalImage(
      loader(() => image(headers), true),
      '/a',
      'https://app.test/',
    );
    expect(file).not.toHaveProperty('sharedMaxAge');
    expect(file).toMatchObject({ fromAssets: true, cacheTag: 'og' });
  });

  it.each<[string, () => Response | Promise<Response>, { status: number; message: string }]>([
    [
      'a guard',
      () => new Response('Unauthorized', { status: 401 }),
      { status: 401, message: INTERNAL_INVALID },
    ],
    [
      'a redirect',
      () => new Response(null, { status: 302, headers: { location: '/login' } }),
      { status: 500, message: INTERNAL_INVALID },
    ],
    [
      'a 404',
      () => new Response('none', { status: 404 }),
      { status: 404, message: INTERNAL_INVALID },
    ],
    ['an empty body', () => new Response(null), { status: 400, message: INTERNAL_INVALID }],
    [
      'a body over 20 MB',
      () => new Response(chunked(IMAGES_BINDING_MAX_INPUT_BYTES + 1)),
      { status: 413, message: INTERNAL_INVALID },
    ],
    [
      'a throw',
      () => Promise.reject(new Error('boom')),
      { status: 500, message: UPSTREAM_INVALID },
    ],
    ['no answer', never, { status: 504, message: UPSTREAM_TIMED_OUT }],
    [
      'a stalled body',
      () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(JPEG) })),
      { status: 504, message: UPSTREAM_TIMED_OUT },
    ],
  ])('fails on %s', async (_name, answer, expected) => {
    expect(
      await failure(loadLocalImage(loader(answer), '/a.png', 'https://app.test/', 20)),
    ).toEqual(expected);
  });

  it('applies the timeout to an image that renders while its body is read', async () => {
    let renders = 0;
    const generated = (renderMs: number) =>
      loader(
        () =>
          new ImageResponse(html`<b>badge</b>`, {
            width: 320,
            height: 64,
            renderer: async () => {
              renders++;
              await new Promise((resolve) => {
                setTimeout(resolve, renderMs);
              });
              return PNG;
            },
          }),
      );
    // The route answers at once; only reading the body starts the render.
    expect(await failure(loadLocalImage(generated(500), '/b', 'https://app.test/', 20))).toEqual({
      status: 504,
      message: UPSTREAM_TIMED_OUT,
    });
    expect((await loadLocalImage(generated(5), '/b', 'https://app.test/')).bytes).toEqual(PNG);
    expect(renders).toBe(2);
  });

  it('keeps a usage limit as 429 with its Retry-After, however the source reports it', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00Z'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const limit = (): UsageLimit =>
      new UsageLimit({
        resource: 'browser',
        reason: 'rate_limit',
        message: 'Browser Run is rate limited.',
        retryAt: '2026-01-01T00:00:42Z',
      });
    const limited = { status: 429, message: INTERNAL_INVALID, retryAfter: '42' };
    const load = (answer: () => Response | Promise<Response>) =>
      failure(loadLocalImage(loader(answer), '/og.png', 'https://app.test/'));

    // The render starts when the body is read and fails with the limit.
    const lazy = () =>
      new ImageResponse(html`<b>og</b>`, {
        width: 320,
        height: 64,
        renderer: async () => {
          throw limit();
        },
      });
    expect(await load(lazy)).toEqual(limited);
    // The route awaited the render, and Void answered 429 for the limit.
    expect(await load(() => limit().response())).toEqual(limited);
    // The application let the limit escape.
    expect(await load(() => Promise.reject(limit()))).toEqual(limited);
    // Any 429 keeps its Retry-After; other statuses do not get one.
    expect(await load(() => new Response('slow', { status: 429 }))).toEqual({
      status: 429,
      message: INTERNAL_INVALID,
    });
    expect(
      await load(() => new Response('down', { status: 503, headers: { 'retry-after': '5' } })),
    ).toEqual({ status: 503, message: INTERNAL_INVALID });
  });
});
