import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecutionContext } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { resolveImageConfig } from '../../src/image-config.ts';
import type { ImageConfig, ResolvedImageConfig } from '../../src/runtime/image/optimize/config.ts';
import { handleImageRequest } from '../../src/runtime/image/optimize/optimizer/handler.ts';
import type {
  ImageCacheLike,
  ImageRequestOptions,
  ImagesBindingLike,
} from '../../src/runtime/image/optimize/optimizer/handler.ts';
import { getImageEtag } from '../../src/runtime/image/optimize/optimizer/headers.ts';
import type { LocalImageLoader } from '../../src/runtime/image/optimize/optimizer/upstream.ts';
import { createImageEndpoint } from '../../src/runtime/routing/image.ts';

const fixture = (name: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(readFileSync(join(import.meta.dirname, '../fixtures/images', name)));
const OUTPUTS: Record<string, Uint8Array<ArrayBuffer>> = {
  'image/webp': fixture('test.webp'),
  'image/avif': fixture('test.avif'),
  'image/jpeg': fixture('test.jpg'),
  'image/png': fixture('test.png'),
};
const CHROME = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';
const SAFARI = 'image/png,image/svg+xml,image/*;q=0.8,video/*;q=0.8,*/*;q=0.5';
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const HTML = new TextEncoder().encode('<!doctype html><html><body>app</body></html>');
const INTERNAL_INVALID = '"url" parameter is valid but internal response is invalid';
const IMMUTABLE = 'public, max-age=315360000, immutable';
const YEAR = 'public, max-age=31536000';
const browser = (seconds: number): string => `public, max-age=${seconds}, must-revalidate`;

const config = (images?: ImageConfig, dev = false): ResolvedImageConfig =>
  resolveImageConfig(images, { root: '/', dev });

type BindingCall = { source?: Uint8Array; transforms: Array<unknown>; output?: unknown };

function fakeBinding(failure?: unknown): { binding: ImagesBindingLike; calls: Array<BindingCall> } {
  const calls: Array<BindingCall> = [];
  const binding: ImagesBindingLike = {
    input(stream) {
      const call: BindingCall = { transforms: [] };
      calls.push(call);
      const transformer = {
        transform(transform: { width: number; fit: 'scale-down' }) {
          call.transforms.push(transform);
          return transformer;
        },
        async output(options: { format: string; quality: number }) {
          call.output = options;
          call.source = new Uint8Array(await new Response(stream).arrayBuffer());
          if (failure !== undefined) {
            // oxlint-disable-next-line typescript/only-throw-error -- The binding fails with whatever the test supplies.
            throw failure;
          }
          return { image: () => new Response(OUTPUTS[options.format]).body! };
        },
      };
      return transformer;
    },
  };
  return { binding, calls };
}

/** The Cache API, optionally stripping `Cache-Tag` on reads as Cloudflare does. */
function fakeCache(stripTags = false) {
  const entries = new Map<string, Response>();
  const failing = { match: false, put: false };
  const cache: ImageCacheLike = {
    async match(request) {
      if (failing.match) {
        throw new Error('cache unavailable');
      }
      const hit = entries.get(request.url)?.clone();
      if (hit && stripTags) {
        hit.headers.delete('cache-tag');
      }
      return hit;
    },
    async put(request, response) {
      if (failing.put) {
        throw new Error('cache unavailable');
      }
      entries.set(request.url, new Response(await response.arrayBuffer(), response));
    },
  };
  const edge = (match: string): string | null | undefined =>
    [...entries].find(([key]) => key.includes(match))?.[1].headers.get('cache-control');
  return { cache, entries, failing, edge };
}

type Source = { body?: Uint8Array; headers?: Record<string, string>; static?: boolean };

/**
 * Local sources as the Worker loads them: `static` files are answered by the
 * asset fallback (`fromAssets`), the others by an application route.
 */
function local(sources: Record<string, Source>): LocalImageLoader & { requests: Array<Request> } {
  const requests: Array<Request> = [];
  const load = async (request: Request) => {
    requests.push(request);
    const source = sources[new URL(request.url).pathname];
    return source
      ? {
          response: new Response((source.body ?? fixture('test.png')).slice(), {
            headers: source.headers,
          }),
          fromAssets: source.static === true,
        }
      : { response: new Response('not found', { status: 404 }), fromAssets: false };
  };
  return Object.assign(load, { requests });
}

const request = (query: string, headers: Record<string, string> = {}, method = 'GET'): Request =>
  new Request(`https://app.test/_void/image?${query}`, { headers, method });

const png = { '/test.png': { static: true } };

/** Runs the handler and settles its cache writes. */
async function run(req: Request, overrides: Partial<ImageRequestOptions> = {}): Promise<Response> {
  const pending: Array<Promise<unknown>> = [];
  const response = await handleImageRequest(req, {
    config: config(),
    loadLocal: local(png),
    binding: fakeBinding().binding,
    waitUntil: (promise) => pending.push(promise),
    ...overrides,
  });
  await Promise.all(pending);
  return response;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('handleImageRequest', () => {
  it('accepts only GET and HEAD', async () => {
    const response = await run(request('url=/test.png&w=64&q=75', {}, 'POST'));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
  });

  it.each<[string, ImageConfig]>([
    ['unoptimized', { unoptimized: true }],
    ['a custom loader', { loader: 'custom' }],
  ])('answers 404 when %s images bypass the endpoint', async (_name, images) => {
    expect((await run(request('url=/test.png&w=64&q=75'), { config: config(images) })).status).toBe(
      404,
    );
  });

  it.each([
    ['w=64&q=75', '"url" parameter is required'],
    ['url=/test.png&w=1000&q=75', '"w" parameter (width) of 1000 is not allowed'],
    ['url=/test.png&w=64&q=50', '"q" parameter (quality) of 50 is not allowed'],
    ['url=%2F_void%2Fimage&w=64&q=75', '"url" parameter cannot be recursive'],
    ['url=https%3A%2F%2Fevil.test%2Fa.png&w=64&q=75', '"url" parameter is not allowed'],
  ])('answers %s with 400 and the Next.js message', async (query, message) => {
    const loadLocal = local(png);
    const response = await run(request(query), { loadLocal });
    expect([response.status, await response.text()]).toEqual([400, message]);
    expect(loadLocal.requests).toEqual([]);
  });

  it('resizes a local source with the Images binding and sends Next.js headers', async () => {
    const { binding, calls } = fakeBinding();
    const loadLocal = local(png);
    const response = await run(
      request('url=/test.png&w=64&q=75', { accept: 'image/webp,*/*', cookie: 'session=secret' }),
      { binding, loadLocal },
    );
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body).toEqual(OUTPUTS['image/webp']);
    expect(Object.fromEntries(response.headers)).toEqual({
      vary: 'Accept',
      'cache-control': browser(14_400),
      etag: `"${await getImageEtag(OUTPUTS['image/webp'])}"`,
      'content-type': 'image/webp',
      'content-disposition': 'attachment; filename="test.webp"',
      'content-security-policy': `script-src 'none'; frame-src 'none'; sandbox;`,
      'x-content-type-options': 'nosniff',
      'x-void-image-cache': 'MISS',
      'content-length': String(body.byteLength),
    });
    expect(calls).toEqual([
      {
        source: fixture('test.png'),
        transforms: [{ width: 64, fit: 'scale-down' }],
        output: { format: 'image/webp', quality: 75 },
      },
    ]);
    // The source request carries none of the client's headers.
    expect([...loadLocal.requests[0].headers]).toEqual([]);
  });

  it.each<[string, string, number, string, boolean]>([
    ['test.png', SAFARI, 64, 'image/png', true],
    ['test.jpg', SAFARI, 64, 'image/jpeg', true],
    ['test.webp', SAFARI, 64, 'image/jpeg', true],
    ['test.avif', SAFARI, 64, 'image/jpeg', true],
    // The binding cannot encode GIF, so the original is served.
    ['test.gif', SAFARI, 64, 'image/gif', false],
    ['test.gif', CHROME, 64, 'image/avif', true],
    ['test.jpg', 'image/webp', 64, 'image/webp', true],
    // Cloudflare does not encode AVIF this wide.
    ['test.jpg', CHROME, 1920, 'image/webp', true],
  ])('serves %s to Accept %s at %d as %s', async (file, accept, width, type, transformed) => {
    const { binding, calls } = fakeBinding();
    const response = await run(request(`url=/${file}&w=${width}&q=75`, { accept }), {
      binding,
      config: config({ formats: ['image/avif', 'image/webp'] }),
      loadLocal: local({ [`/${file}`]: { body: fixture(file), static: true } }),
    });
    expect(response.headers.get('content-type')).toBe(type);
    expect(calls).toHaveLength(transformed ? 1 : 0);
    if (!transformed) {
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture(file));
    }
  });

  it.each([
    ['an SPA fallback page', HTML],
    ['TIFF', fixture('test.tiff')],
    ['ICO', Uint8Array.of(0, 0, 1, 0, 1, 0, 16, 16)],
  ])('rejects %s as not an image', async (_name, body) => {
    const response = await run(request('url=/file.png&w=64&q=75'), {
      loadLocal: local({ '/file.png': { body, static: true } }),
    });
    expect([response.status, await response.text()]).toEqual([
      400,
      "The requested resource isn't a valid image.",
    ]);
  });

  it('serves SVG unchanged only with dangerouslyAllowSvg', async () => {
    const loadLocal = local({ '/icon.svg': { body: SVG, static: true } });
    const rejected = await run(request('url=/icon.svg&w=64&q=75'), { loadLocal });
    expect([rejected.status, await rejected.text()]).toEqual([
      400,
      '"url" parameter is valid but image type is not allowed',
    ]);
    const { binding, calls } = fakeBinding();
    const allowed = await run(request('url=/icon.svg&w=64&q=75', { accept: 'image/webp' }), {
      loadLocal,
      binding,
      config: config({ dangerouslyAllowSvg: true }),
    });
    expect(allowed.headers.get('content-type')).toBe('image/svg+xml');
    expect(allowed.headers.get('content-security-policy')).toBe(
      `script-src 'none'; frame-src 'none'; sandbox;`,
    );
    expect(allowed.headers.get('content-disposition')).toBe('attachment; filename="icon.svg"');
    expect(new Uint8Array(await allowed.arrayBuffer())).toEqual(SVG);
    expect(calls).toEqual([]);
  });

  it.each(['animated.gif', 'animated.png', 'animated.webp'])(
    'serves the animated %s unchanged and warns once',
    async (file) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { binding, calls } = fakeBinding();
      const loadLocal = local({ [`/${file}`]: { body: fixture(file), static: true } });
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await run(request(`url=/${file}&w=64&q=75`, { accept: 'image/webp' }), {
          binding,
          loadLocal,
        });
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture(file));
      }
      expect(calls).toEqual([]);
      expect(warn.mock.calls).toEqual([
        [
          `[void] The requested resource "/${file}" is an animated image so it will not be optimized. Consider adding the "unoptimized" property to the <Image>.`,
        ],
      ]);
    },
  );

  it('passes the status of a missing local source through', async () => {
    const missing = await run(request('url=/nope.png&w=64&q=75'));
    expect([missing.status, await missing.text()]).toEqual([404, INTERNAL_INVALID]);
  });

  it('serves originals with a capped TTL and warns once when the binding is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loadLocal = local({
      '/test.png': { static: true, headers: { 'cache-control': 'max-age=99999', etag: '"v1"' } },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await run(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }), {
        loadLocal,
        binding: undefined,
        bindingName: 'MEDIA',
      });
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('cache-control')).toBe(browser(14_400));
      expect(response.headers.get('etag')).toBe(`"${Buffer.from('"v1"').toString('base64url')}"`);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture('test.png'));
    }
    expect(warn.mock.calls).toEqual([
      [
        '[void] Image optimization is unavailable because the Worker has no Images binding (env.MEDIA), so /_void/image serves original images.',
      ],
    ]);
  });

  it('serves the original when the binding fails and warns once per error code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const failure of [
      Object.assign(new Error('IMAGES_TRANSFORM_ERROR 9422: monthly limit'), { code: 9422 }),
      { code: 9422, message: 'IMAGES_TRANSFORM_ERROR 9422: monthly limit' },
      { code: 9520, message: 'IMAGES_TRANSFORM_ERROR 9520: unsupported' },
      new TypeError('stream consumed'),
    ]) {
      const response = await run(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }), {
        binding: fakeBinding(failure).binding,
      });
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('etag')).toBe(`"${await getImageEtag(fixture('test.png'))}"`);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture('test.png'));
    }
    expect(warn.mock.calls.map((call: Array<unknown>) => call[0])).toEqual([
      '[void] The Cloudflare Images Free allowance is used up, so /_void/image serves the original image for new sizes until next month (error 9422).',
      '[void] Cloudflare Images could not transform an image (error 9520: IMAGES_TRANSFORM_ERROR 9520: unsupported), so /_void/image serves the original image.',
      '[void] Image transformation failed (stream consumed), so /_void/image serves the original image.',
    ]);
  });

  describe('cache policy', () => {
    const DIGEST = 'a'.repeat(32);
    const remoteConfig = config({
      remotePatterns: [{ hostname: 'images.test' }],
      defaultCacheTtl: 1800,
      minimumRemoteCacheTtl: 3600,
    });
    const file = (headers?: Record<string, string>): Partial<ImageRequestOptions> => ({
      loadLocal: local({ '/test.png': { static: true, headers } }),
    });
    const publicFile = (headers?: Record<string, string>): Partial<ImageRequestOptions> => ({
      ...file(headers),
      digests: { '/test.png': DIGEST },
    });
    const route = (headers?: Record<string, string>): Partial<ImageRequestOptions> => ({
      loadLocal: local({ '/test.png': { headers } }),
    });
    const remote = (headers?: Record<string, string>): Partial<ImageRequestOptions> => ({
      config: remoteConfig,
      fetch: async () => new Response(fixture('test.png'), { headers }),
    });
    const failing = { binding: fakeBinding({ code: 9422 }).binding };
    const DEFAULT = 'public, max-age=0, must-revalidate';

    // [source, options, browser Cache-Control, edge Cache-Control (null: not stored)]
    it.each<[string, Partial<ImageRequestOptions>, string, string | null]>([
      // `public/` files: keyed by content, kept a year at the edge.
      [
        'a public file with the provider default',
        publicFile({ 'cache-control': DEFAULT }),
        browser(14_400),
        YEAR,
      ],
      [
        'a public file with authored max-age',
        publicFile({ 'cache-control': 'public, max-age=600' }),
        browser(600),
        YEAR,
      ],
      [
        'a public file with no-store',
        publicFile({ 'cache-control': 'no-store' }),
        'no-store',
        null,
      ],
      [
        'a static file without a digest',
        file({ 'cache-control': DEFAULT }),
        browser(14_400),
        'public, max-age=14400',
      ],
      // `?image` imports: fingerprinted, so immutable.
      [
        'an immutable static file',
        file({ 'cache-control': 'public, max-age=31536000, immutable' }),
        IMMUTABLE,
        YEAR,
      ],
      [
        'a route that says immutable',
        route({ 'cache-control': 'public, max-age=60, immutable' }),
        browser(60),
        'public, max-age=60',
      ],
      // Routes: their own Cache-Control.
      ['a route without Cache-Control', route(), browser(14_400), 'public, max-age=14400'],
      [
        'a route with s-maxage',
        route({ 'cache-control': 'public, max-age=60, s-maxage=600' }),
        browser(600),
        'public, max-age=600',
      ],
      ['a route with the provider default', route({ 'cache-control': DEFAULT }), browser(0), null],
      [
        'a route with no-store',
        route({ 'cache-control': 'public, no-store, max-age=3600' }),
        'public, no-store, max-age=3600',
        null,
      ],
      ['a route with no-cache', route({ 'cache-control': 'no-cache' }), 'no-cache', null],
      [
        'a route with private',
        route({ 'cache-control': 'private, max-age=60' }),
        'private, max-age=60',
        null,
      ],
      [
        'a route opting out on fallback',
        { ...route({ 'cache-control': 'no-store' }), ...failing },
        'no-store',
        null,
      ],
      // Remote: upstream Cache-Control with the minimumRemoteCacheTtl floor.
      [
        'a remote source below the floor',
        remote({ 'cache-control': 'public, max-age=60' }),
        browser(3600),
        'public, max-age=3600',
      ],
      [
        'a remote source above the floor',
        remote({ 'cache-control': 'max-age=86400' }),
        browser(86_400),
        'public, max-age=86400',
      ],
      [
        'a remote source with no-store',
        remote({ 'cache-control': 'no-store' }),
        browser(3600),
        'public, max-age=3600',
      ],
      // Fallbacks: never immutable, never a year, at most defaultCacheTtl.
      [
        'a public file fallback',
        { ...publicFile(), ...failing },
        browser(14_400),
        'public, max-age=14400',
      ],
      [
        'an immutable file fallback',
        { ...file({ 'cache-control': 'public, immutable, max-age=31536000' }), ...failing },
        browser(14_400),
        'public, max-age=14400',
      ],
      [
        'a route fallback',
        { ...route({ 'cache-control': 'max-age=86400' }), ...failing },
        browser(14_400),
        'public, max-age=14400',
      ],
      [
        'a remote fallback',
        { ...remote({ 'cache-control': 'max-age=86400' }), ...failing },
        browser(3600),
        'public, max-age=3600',
      ],
      // Development: no cache, and browsers revalidate.
      ['a dev request', { ...publicFile(), config: config(undefined, true) }, browser(0), null],
    ])('caches %s', async (_name, options, expected, edge) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { cache, entries, edge: stored } = fakeCache();
      const url = options.fetch ? encodeURIComponent('https://images.test/a.png') : '/test.png';
      const response = await run(request(`url=${url}&w=64&q=75`), { cache, ...options });
      expect(response.headers.get('cache-control')).toBe(expected);
      expect(stored('w=64') ?? null).toBe(edge);
      if (edge === null) {
        expect([...entries.keys()].filter((key) => key.includes('w=64'))).toEqual([]);
      }
    });
  });

  it('keys entries by validated parameters, the negotiated format and a public digest', async () => {
    const { cache, entries } = fakeCache();
    const { binding, calls } = fakeBinding();
    const loadLocal = local({ ...png, '/my%20photo.png': { static: true } });
    const options = { binding, loadLocal, cache, digests: { '/my photo.png': 'bbb' } };
    const first = await run(
      request('url=/test.png&w=64&q=75&extra=1', { accept: 'image/webp' }),
      options,
    );
    const second = await run(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }), options);
    expect([first, second].map((r) => r.headers.get('x-void-image-cache'))).toEqual([
      'MISS',
      'HIT',
    ]);
    expect(second.headers.get('etag')).toBe(first.headers.get('etag'));
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(OUTPUTS['image/webp']);
    // The Cache API ignores Vary, so another negotiated format is another entry.
    await run(request('url=/test.png&w=64&q=75', { accept: SAFARI }), options);
    // A percent-encoded public path finds its digest.
    await run(request('url=%2Fmy%2520photo.png&w=64&q=75'), options);
    expect([...entries.keys()]).toEqual([
      'https://app.test/_void/image?url=%2Ftest.png&w=64&q=75&__void_img_fmt=image%2Fwebp&__void_img_v=2',
      'https://app.test/_void/image?url=%2Ftest.png&w=64&q=75&__void_img_fmt=auto&__void_img_v=2',
      'https://app.test/_void/image?url=%2Fmy%2520photo.png&w=64&q=75&__void_img_fmt=auto&__void_img_v=2&__void_img_src=bbb',
    ]);
    expect(calls).toHaveLength(3);
    expect(loadLocal.requests).toHaveLength(3);
  });

  it('keeps a public image across deployments until its file changes', async () => {
    const { cache } = fakeCache();
    const query = 'url=/test.png&w=64&q=75';
    const deploy = (body: Uint8Array, digest: string) => {
      const loadLocal = local({ '/test.png': { body, static: true } });
      return { loadLocal, options: { cache, loadLocal, digests: { '/test.png': digest } } };
    };
    await run(request(query), deploy(fixture('test.png'), 'one').options);
    const same = deploy(fixture('test.png'), 'one');
    expect((await run(request(query), same.options)).headers.get('x-void-image-cache')).toBe('HIT');
    expect(same.loadLocal.requests).toEqual([]);
    const replaced = await run(request(query), deploy(fixture('test.jpg'), 'two').options);
    expect(replaced.headers.get('x-void-image-cache')).toBe('MISS');
    expect(replaced.headers.get('content-type')).toBe('image/jpeg');
  });

  it('serves a hit with the stored immutable and fallback flags, without loading the source', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cache } = fakeCache();
    const headers = { 'cache-control': 'public, max-age=31536000, immutable' };
    const loadLocal = local({ '/assets/a-1.png': { static: true, headers } });
    const get = async (width: number, binding = fakeBinding().binding) =>
      (
        await run(request(`url=/assets/a-1.png&w=${width}&q=75`, { accept: 'image/webp' }), {
          cache,
          loadLocal,
          binding,
        })
      ).headers;
    await get(64);
    await get(128, fakeBinding({ code: 9422 }).binding);
    loadLocal.requests.length = 0;
    const hits = [await get(64), await get(128)];
    expect(hits.map((h) => [h.get('x-void-image-cache'), h.get('cache-control')])).toEqual([
      ['HIT', IMMUTABLE],
      // The original served after a failed transform is tried again after defaultCacheTtl.
      ['HIT', browser(14_400)],
    ]);
    expect(loadLocal.requests).toEqual([]);
  });

  it('answers a matching If-None-Match with 304 and only the caching headers', async () => {
    const first = await run(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }));
    const etag = first.headers.get('etag')!;
    for (const tag of [etag, etag.slice(1, -1), `W/${etag}`]) {
      const response = await run(
        request('url=/test.png&w=64&q=75', { accept: 'image/webp', 'if-none-match': tag }),
      );
      expect(response.status).toBe(304);
      expect(Object.fromEntries(response.headers)).toEqual({
        vary: 'Accept',
        'cache-control': browser(14_400),
        etag,
      });
      expect(await response.text()).toBe('');
    }
    const other = await run(
      request('url=/test.png&w=64&q=75', { accept: SAFARI, 'if-none-match': etag }),
    );
    expect(other.status).toBe(200);
  });

  it('answers HEAD with headers only', async () => {
    const response = await run(
      request('url=/test.png&w=64&q=75', { accept: 'image/webp' }, 'HEAD'),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(OUTPUTS['image/webp'].byteLength));
    expect(response.body).toBeNull();
  });

  describe('stored source of a route image', () => {
    const SOURCE_KEY = 'https://app.test/_void/image?url=%2Froute.png&__void_img_source=2';
    const HOUR = 3_600_000;

    function setup(headers?: Record<string, string>, source: Source = {}) {
      const { cache, entries } = fakeCache();
      const loadLocal = local({ '/route.png': { headers, ...source } });
      const get = (width: number, overrides: Partial<ImageRequestOptions> = {}) =>
        run(request(`url=%2Froute.png&w=${width}&q=75`, { accept: CHROME }), {
          cache,
          loadLocal,
          ...overrides,
        });
      return { entries, loadLocal, get };
    }

    it('keeps it for the time the route allows and gives later images the time left', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const { entries, loadLocal, get } = setup({ 'cache-control': 'public, max-age=86400' });
      const policy = async (width: number) => (await get(width)).headers.get('cache-control');

      expect(await policy(64)).toBe(browser(86_400));
      expect(entries.get(SOURCE_KEY)!.headers.get('cache-control')).toBe('public, max-age=86400');
      // Ten hours left: the image gets the remaining ten hours, with no floor.
      now.mockReturnValue(1_000_000 + 14 * HOUR);
      expect(await policy(128)).toBe(browser(36_000));
      now.mockReturnValue(1_000_000 + 23 * HOUR);
      expect(await policy(256)).toBe(browser(3600));
      expect(loadLocal.requests).toHaveLength(1);
      // Past its time the route answers again, and the new bytes are kept.
      now.mockReturnValue(1_000_000 + 24 * HOUR);
      expect(await policy(384)).toBe(browser(86_400));
      now.mockReturnValue(1_000_000 + 25 * HOUR);
      await get(640);
      expect(loadLocal.requests).toHaveLength(2);
    });

    it.each<[string, Record<string, string> | undefined, Source?]>([
      ['no Cache-Control', undefined],
      ['max-age without public', { 'cache-control': 'max-age=3600' }],
      ['public, max-age=0', { 'cache-control': 'public, max-age=0' }],
      ['private', { 'cache-control': 'public, private, max-age=3600' }],
      ['a cookie', { 'cache-control': 'public, max-age=3600', 'set-cookie': 'a=1' }],
      ['a static file', { 'cache-control': 'public, max-age=3600' }, { static: true }],
    ])('asks the source for every image when it is %s', async (_name, headers, source) => {
      const { entries, loadLocal, get } = setup(headers, source);
      await get(64);
      await get(128);
      expect(loadLocal.requests).toHaveLength(2);
      expect(entries.has(SOURCE_KEY)).toBe(false);
    });

    it('keeps nothing for a public file with a digest or a response that is not an image', async () => {
      const marked = { 'cache-control': 'public, max-age=3600' };
      const digested = setup(marked);
      await digested.get(64, { digests: { '/route.png': 'abc' } });
      expect(digested.entries.has(SOURCE_KEY)).toBe(false);
      const page = setup(marked, { body: HTML });
      expect((await page.get(64)).status).toBe(400);
      expect(page.entries.size).toBe(0);
    });
  });

  it('stores Cache-Tag on variants and route sources, with local tags only', async () => {
    const { cache, entries } = fakeCache(true);
    const tags = (match: string) =>
      [...entries].find(([key]) => key.includes(match))?.[1].headers.get('cache-tag');
    const loadLocal = local({
      '/og/hello': { headers: { 'cache-control': 'public, max-age=3600', 'cache-tag': 'og, x y' } },
      '/badge.png': {},
    });
    const options = { cache, loadLocal, config: config({ localPatterns: [{ pathname: '/**' }] }) };
    const first = await run(request('url=/og/hello&w=64&q=75'), options);
    // The second width is made from the stored source, whose read lost its Cache-Tag.
    await run(request('url=/og/hello&w=128&q=75'), options);
    expect(first.headers.has('cache-tag')).toBe(false);
    expect(loadLocal.requests).toHaveLength(1);
    for (const key of ['__void_img_source=', 'w=64', 'w=128']) {
      expect(tags(key)).toBe('void:image,void:image:/og/hello,og');
    }
    await run(request('url=%2Fbadge.png%3Flabel%3DA&w=64&q=75'), options);
    expect(tags('badge.png')).toBe(
      'void:image,void:image:/badge.png,void:image:/badge.png?label=A',
    );
    await run(request(`url=${encodeURIComponent('https://images.test/a.jpg')}&w=64&q=75`), {
      cache,
      config: config({ remotePatterns: [{ hostname: 'images.test' }] }),
      fetch: async () => new Response(fixture('test.jpg'), { headers: { 'cache-tag': 'foreign' } }),
    });
    expect(tags('images.test')).toBe('void:image,void:image:https://images.test/a.jpg');
  });

  it('answers 429 with Retry-After for a route that hit a usage limit and caches nothing', async () => {
    const { cache, entries } = fakeCache();
    const loadLocal = vi.fn<LocalImageLoader>(async () => ({
      response: new Response('{}', { status: 429, headers: { 'retry-after': '42' } }),
      fromAssets: false,
    }));
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await run(request('url=%2Fog.png&w=64&q=75'), { cache, loadLocal });
      expect([response.status, response.headers.get('retry-after')]).toEqual([429, '42']);
    }
    expect(loadLocal).toHaveBeenCalledTimes(2);
    expect(entries.size).toBe(0);
  });

  it('fails open when the cache throws and stores nothing without waitUntil', async () => {
    const { cache, entries, failing } = fakeCache();
    failing.match = true;
    failing.put = true;
    expect((await run(request('url=/test.png&w=64&q=75'), { cache })).status).toBe(200);
    failing.match = false;
    failing.put = false;
    await run(request('url=/test.png&w=64&q=75'), { cache, waitUntil: undefined });
    expect(entries.size).toBe(0);
  });

  it('refuses a remote redirect outside remotePatterns and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetch = vi.fn(async (input: string) =>
      input.startsWith('https://images.test/r')
        ? new Response(null, {
            status: 302,
            headers: { location: new URL(input).searchParams.get('to')! },
          })
        : new Response(fixture('test.jpg')),
    );
    const options = {
      fetch,
      config: config({ remotePatterns: [{ hostname: 'images.test' }, { hostname: 'cdn.test' }] }),
    };
    const via = (target: string) =>
      request(
        `url=${encodeURIComponent(`https://images.test/r?to=${encodeURIComponent(target)}`)}&w=64&q=75`,
      );
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await run(via('http://127.0.0.1.nip.io:5432/'), options);
      expect([refused.status, await refused.text()]).toEqual([
        400,
        '"url" parameter is not allowed',
      ]);
    }
    expect(warn.mock.calls).toEqual([
      [
        "[void] An image source redirected to http://127.0.0.1.nip.io:5432, which image.remotePatterns doesn't allow, so /_void/image refused it. Add the redirect target to image.remotePatterns to optimize it.",
      ],
    ]);
    expect((await run(via('https://cdn.test/a.jpg'), options)).status).toBe(200);
    expect(fetch).toHaveBeenLastCalledWith('https://cdn.test/a.jpg', expect.anything());
  });
});

describe('createImageEndpoint', () => {
  function context() {
    const pending: Array<Promise<unknown>> = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    return { ctx, settled: () => Promise.all(pending) };
  }
  const query = () => request('url=/test.png&w=64&q=75', { accept: 'image/webp' });

  it('reads the binding from the env and caches through caches.default', async () => {
    const { cache, entries } = fakeCache();
    vi.stubGlobal('caches', { default: cache });
    const { binding, calls } = fakeBinding();
    const { ctx, settled } = context();
    const endpoint = createImageEndpoint({ config: config() });
    expect(endpoint.path).toBe('/_void/image');

    const first = await endpoint.handle(query(), { IMAGES: binding }, ctx, local(png));
    await settled();
    const second = await endpoint.handle(query(), { IMAGES: binding }, ctx, local(png));
    expect([first, second].map((r) => r.headers.get('x-void-image-cache'))).toEqual([
      'MISS',
      'HIT',
    ]);
    expect(calls).toHaveLength(1);
    expect(entries.size).toBe(1);
  });

  it('reads a custom binding name and awaits a Void Platform binding in a named cache', async () => {
    const { cache, entries } = fakeCache();
    const open = vi.fn(async (_name: string) => cache);
    vi.stubGlobal('caches', { default: { match: vi.fn(), put: vi.fn() }, open });
    const { binding, calls } = fakeBinding();
    // The platform's Images binding is a service binding: every call returns a promise.
    const rpc: ImagesBindingLike = {
      input: (stream) => {
        const transformer = binding.input(stream);
        return {
          transform: (transform) => transformer.transform(transform),
          output: async (options) => {
            const result = await transformer.output(options);
            return { image: async () => result.image() };
          },
        };
      },
    };
    const { ctx, settled } = context();
    const endpoint = createImageEndpoint({ config: config(), cacheName: 'void:image' });
    const env = { __VOID_IMAGES_BINDING: 'MEDIA', MEDIA: rpc };
    const first = await endpoint.handle(query(), env, ctx, local(png));
    await settled();
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(OUTPUTS['image/webp']);
    expect(calls).toHaveLength(1);
    expect(entries.size).toBe(1);
    expect(open).toHaveBeenCalledWith('void:image');
  });

  it('uses no cache in development and treats a value without input() as no binding', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cache, entries } = fakeCache();
    vi.stubGlobal('caches', { default: cache });
    const { ctx, settled } = context();
    const dev = createImageEndpoint({ config: config(undefined, true) });
    await dev.handle(query(), { IMAGES: fakeBinding().binding }, ctx, local(png));
    const prod = createImageEndpoint({ config: config(), digests: { '/test.png': 'abc' } });
    const response = await prod.handle(query(), { IMAGES: { input: 'no' } }, ctx, local(png));
    await settled();
    expect(response.headers.get('content-type')).toBe('image/png');
    expect([...entries.keys()]).toEqual([expect.stringContaining('__void_img_src=abc')]);
  });
});
