import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { resolveImageConfig } from '../../src/image-config.ts';
import { withRuntimeEnv } from '../../src/runtime/env/runtime.ts';
import type { ImageConfig, ResolvedImageConfig } from '../../src/runtime/image/optimize/config.ts';
import {
  getImageEtag,
  handleImageRequest,
} from '../../src/runtime/image/optimize/optimizer/index.ts';
import type {
  ImageCacheLike,
  ImageRequestOptions,
  ImagesBindingLike,
} from '../../src/runtime/image/optimize/optimizer/index.ts';
import { createImageHandler } from '../../src/runtime/routing/index.ts';
import { intentionalNotFoundRequests } from '../../src/shared/intentional-not-found.ts';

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
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>',
);
const HTML = new TextEncoder().encode('<!doctype html><html><body>app</body></html>');

const config = (images?: ImageConfig, dev = false): ResolvedImageConfig =>
  resolveImageConfig(images, { root: '/', dev });

type BindingCall = {
  source?: Uint8Array;
  transforms: Array<unknown>;
  output?: { format: string; quality: number };
};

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
        async output(options: { format: 'image/webp'; quality: number }) {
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

function fakeAssets(
  files: Record<string, { body: Uint8Array; headers?: Record<string, string> }>,
): {
  assets: { fetch(request: Request): Promise<Response> };
  requests: Array<Request>;
} {
  const requests: Array<Request> = [];
  return {
    requests,
    assets: {
      async fetch(request) {
        requests.push(request);
        const file = files[new URL(request.url).pathname];
        return file
          ? new Response(file.body.slice(), { headers: file.headers })
          : new Response('not found', { status: 404 });
      },
    },
  };
}

function fakeCache(): {
  cache: ImageCacheLike;
  entries: Map<string, Response>;
  failing: { match: boolean; put: boolean };
} {
  const entries = new Map<string, Response>();
  const failing = { match: false, put: false };
  return {
    entries,
    failing,
    cache: {
      async match(request) {
        if (failing.match) {
          throw new Error('cache unavailable');
        }
        return entries.get(request.url)?.clone();
      },
      async put(request, response) {
        if (failing.put) {
          throw new Error('cache unavailable');
        }
        entries.set(request.url, new Response(await response.arrayBuffer(), response));
      },
    },
  };
}

function background(): {
  waitUntil: (promise: Promise<unknown>) => void;
  settled: () => Promise<void>;
} {
  const pending: Array<Promise<unknown>> = [];
  return {
    waitUntil: (promise) => pending.push(promise),
    settled: async () => {
      await Promise.all(pending);
    },
  };
}

const request = (query: string, headers: Record<string, string> = {}, method = 'GET'): Request =>
  new Request(`https://app.test/_void/image?${query}`, { headers, method });

const png = { '/test.png': { body: fixture('test.png') } };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('handleImageRequest', () => {
  const run = (req: Request, overrides: Partial<ImageRequestOptions> = {}): Promise<Response> =>
    handleImageRequest(req, {
      config: config(),
      assets: fakeAssets(png).assets,
      binding: fakeBinding().binding,
      ...overrides,
    });

  it('accepts only GET and HEAD', async () => {
    const response = await run(request('url=/test.png&w=64&q=75', {}, 'POST'));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
  });

  it.each<[string, ImageConfig]>([
    ['unoptimized', { unoptimized: true }],
    ['a custom loader', { loader: 'custom' }],
  ])('answers 404 when %s images bypass the endpoint', async (_name, images) => {
    const response = await run(request('url=/test.png&w=64&q=75'), { config: config(images) });
    expect(response.status).toBe(404);
  });

  it('answers validation errors with Next.js plain-text messages', async () => {
    const response = await run(request('url=/test.png&w=1000&q=75'));
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('"w" parameter (width) of 1000 is not allowed');
  });

  it('resizes a local source with the Images binding and sends Next.js headers', async () => {
    const { binding, calls } = fakeBinding();
    const { assets, requests } = fakeAssets({
      ...png,
    });
    const response = await run(
      request('url=/test.png&w=64&q=75', { accept: 'image/webp,*/*', cookie: 'session=secret' }),
      { binding, assets },
    );
    expect(response.status).toBe(200);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body).toEqual(OUTPUTS['image/webp']);
    expect(Object.fromEntries(response.headers)).toEqual({
      vary: 'Accept',
      'cache-control': 'public, max-age=14400, must-revalidate',
      etag: `"${await getImageEtag(OUTPUTS['image/webp'])}"`,
      'content-type': 'image/webp',
      'content-disposition': 'attachment; filename="test.webp"',
      'content-security-policy': `script-src 'none'; frame-src 'none'; sandbox;`,
      'x-content-type-options': 'nosniff',
      'x-void-image-cache': 'MISS',
      'content-length': String(body.byteLength),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      source: fixture('test.png'),
      transforms: [{ width: 64, fit: 'scale-down' }],
      output: { format: 'image/webp', quality: 75 },
    });
    // The source request carries none of the client's headers.
    expect(requests).toHaveLength(1);
    expect([...requests[0].headers]).toEqual([]);
  });

  it.each<[string, string, string, string | null]>([
    ['PNG', 'test.png', 'image/png', 'image/png'],
    ['JPEG', 'test.jpg', 'image/jpeg', 'image/jpeg'],
    ['WebP', 'test.webp', 'image/jpeg', 'image/jpeg'],
    ['AVIF', 'test.avif', 'image/jpeg', 'image/jpeg'],
    ['a static GIF', 'test.gif', 'image/gif', null],
    ['TIFF', 'test.tiff', 'image/tiff', null],
  ])(
    'keeps %s in a format the client accepts without negotiation',
    async (_name, file, type, binaryOutput) => {
      const { binding, calls } = fakeBinding();
      const response = await run(request(`url=/${file}&w=64&q=75`, { accept: SAFARI }), {
        binding,
        assets: fakeAssets({ [`/${file}`]: { body: fixture(file) } }).assets,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(type);
      expect(calls.map((call) => call.output?.format ?? null)).toEqual(
        binaryOutput ? [binaryOutput] : [],
      );
      if (!binaryOutput) {
        // The binding cannot encode this type, so the original is served.
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture(file));
      }
    },
  );

  it.each([
    ['test.gif', 'image/webp'],
    ['test.tiff', 'image/webp'],
    ['test.jpg', 'image/webp'],
  ])('converts %s to a negotiated %s', async (file, type) => {
    const { binding, calls } = fakeBinding();
    const response = await run(request(`url=/${file}&w=64&q=75`, { accept: 'image/webp' }), {
      binding,
      assets: fakeAssets({ [`/${file}`]: { body: fixture(file) } }).assets,
    });
    expect(response.headers.get('content-type')).toBe(type);
    expect(calls).toHaveLength(1);
  });

  it('negotiates formats in configured order and skips AVIF above 1200 pixels', async () => {
    const images: ImageConfig = { formats: ['image/avif', 'image/webp'] };
    const formatFor = async (width: number): Promise<string | null> => {
      const response = await run(request(`url=/test.png&w=${width}&q=75`, { accept: CHROME }), {
        config: config(images),
      });
      return response.headers.get('content-type');
    };
    expect(await formatFor(1200)).toBe('image/avif');
    expect(await formatFor(1920)).toBe('image/webp');
  });

  it.each(['animated.gif', 'animated.png', 'animated.webp'])(
    'serves the animated %s unchanged and warns once',
    async (file) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { binding, calls } = fakeBinding();
      const options = {
        binding,
        assets: fakeAssets({ [`/${file}`]: { body: fixture(file) } }).assets,
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await run(
          request(`url=/${file}&w=64&q=75`, { accept: 'image/webp' }),
          options,
        );
        expect(response.status).toBe(200);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture(file));
        expect(response.headers.get('cache-control')).toBe(
          'public, max-age=14400, must-revalidate',
        );
      }
      expect(calls).toEqual([]);
      expect(warn.mock.calls).toEqual([
        [
          `[void] The requested resource "/${file}" is an animated image so it will not be optimized. Consider adding the "unoptimized" property to the <Image>.`,
        ],
      ]);
    },
  );

  it('serves SVG unchanged only with dangerouslyAllowSvg', async () => {
    const assets = fakeAssets({ '/icon.svg': { body: SVG } }).assets;
    const rejected = await run(request('url=/icon.svg&w=64&q=75'), { assets });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toBe('"url" parameter is valid but image type is not allowed');
    const allowed = await run(request('url=/icon.svg&w=64&q=75', { accept: 'image/webp' }), {
      assets,
      config: config({ dangerouslyAllowSvg: true }),
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('content-type')).toBe('image/svg+xml');
    expect(allowed.headers.get('content-security-policy')).toBe(
      `script-src 'none'; frame-src 'none'; sandbox;`,
    );
    expect(allowed.headers.get('content-disposition')).toBe('attachment; filename="icon.svg"');
    expect(new Uint8Array(await allowed.arrayBuffer())).toEqual(SVG);
  });

  it.each([
    ['ICO', new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16]), 'image/x-icon'],
    ['BMP', new Uint8Array([0x42, 0x4d, 0, 0, 0, 0]), 'image/bmp'],
  ])('passes %s through without a transform', async (_name, body, type) => {
    const { binding, calls } = fakeBinding();
    const response = await run(request('url=/file&w=64&q=75', { accept: 'image/webp' }), {
      binding,
      assets: fakeAssets({ '/file': { body } }).assets,
    });
    expect(response.headers.get('content-type')).toBe(type);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
    expect(calls).toEqual([]);
  });

  it('rejects responses that are not images, such as an SPA fallback page', async () => {
    const response = await run(request('url=/missing.png&w=64&q=75'), {
      assets: fakeAssets({
        '/missing.png': { body: HTML, headers: { 'content-type': 'text/html' } },
      }).assets,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("The requested resource isn't a valid image.");
  });

  it('passes the source status through for a missing local file', async () => {
    const response = await run(request('url=/nope.png&w=64&q=75'));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('"url" parameter is valid but internal response is invalid');
  });

  it('uses explicit source max-age in production and max-age=0 in development', async () => {
    const assets = fakeAssets({
      '/test.png': {
        body: fixture('test.png'),
        headers: { 'cache-control': 'public, max-age=31536000' },
      },
    }).assets;
    const production = await run(request('url=/test.png&w=64&q=75'), { assets });
    expect(production.headers.get('cache-control')).toBe(
      'public, max-age=31536000, must-revalidate',
    );
    const development = await run(request('url=/test.png&w=64&q=75'), {
      assets,
      config: config(undefined, true),
    });
    expect(development.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });

  it('honors contentDispositionType and contentSecurityPolicy', async () => {
    const response = await run(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }), {
      config: config({
        contentDispositionType: 'inline',
        contentSecurityPolicy: "default-src 'none'",
      }),
    });
    expect(response.headers.get('content-disposition')).toBe('inline; filename="test.webp"');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'");
  });

  it('serves originals capped at defaultCacheTtl and warns once when the binding is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const assets = fakeAssets({
      '/test.png': {
        body: fixture('test.png'),
        headers: { 'cache-control': 'max-age=99999', etag: '"v1"' },
      },
    }).assets;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await run(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }), {
        assets,
        binding: undefined,
        bindingName: 'MEDIA',
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');
      expect(response.headers.get('etag')).toBe(`"${Buffer.from('"v1"').toString('base64url')}"`);
      expect(response.headers.get('content-disposition')).toBe('attachment; filename="test.png"');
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
    const failures: Array<unknown> = [
      Object.assign(new Error('IMAGES_TRANSFORM_ERROR 9422: monthly limit'), { code: 9422 }),
      { code: 9422, message: 'IMAGES_TRANSFORM_ERROR 9422: monthly limit' },
      { code: 9520, message: 'IMAGES_TRANSFORM_ERROR 9520: unsupported' },
      new TypeError('stream consumed'),
    ];
    for (const failure of failures) {
      const { binding, calls } = fakeBinding(failure);
      const response = await run(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }), {
        binding,
        config: config({ defaultCacheTtl: 60 }),
      });
      expect(calls).toHaveLength(1);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('cache-control')).toBe('public, max-age=60, must-revalidate');
      expect(response.headers.get('etag')).toBe(`"${await getImageEtag(fixture('test.png'))}"`);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture('test.png'));
    }
    expect(warn.mock.calls.map((call: Array<unknown>) => call[0])).toEqual([
      '[void] The Cloudflare Images Free allowance is used up, so /_void/image serves the original image for new sizes until next month (error 9422).',
      '[void] Cloudflare Images could not transform an image (error 9520: IMAGES_TRANSFORM_ERROR 9520: unsupported), so /_void/image serves the original image.',
      '[void] Image transformation failed (stream consumed), so /_void/image serves the original image.',
    ]);
  });

  it('caches responses by validated parameters and negotiated format', async () => {
    const { cache, entries } = fakeCache();
    const { binding, calls } = fakeBinding();
    const { assets, requests } = fakeAssets(png);
    const tasks = background();
    const options = { binding, assets, cache, waitUntil: tasks.waitUntil };
    const first = await run(
      request('url=/test.png&w=64&q=75&extra=1', { accept: 'image/webp' }),
      options,
    );
    await tasks.settled();
    expect(first.headers.get('x-void-image-cache')).toBe('MISS');
    expect([...entries.keys()]).toEqual([
      'https://app.test/_void/image?url=%2Ftest.png&w=64&q=75&__void_img_fmt=image%2Fwebp&__void_img_v=2',
    ]);
    const second = await run(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }), options);
    expect(second.headers.get('x-void-image-cache')).toBe('HIT');
    expect(second.headers.get('etag')).toBe(first.headers.get('etag'));
    expect(second.headers.get('content-type')).toBe('image/webp');
    expect(second.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(OUTPUTS['image/webp']);
    expect(calls).toHaveLength(1);
    expect(requests).toHaveLength(1);
    // The Cache API ignores Vary, so another negotiated format is another entry.
    const other = await run(request('url=/test.png&w=64&q=75', { accept: SAFARI }), options);
    await tasks.settled();
    expect(other.headers.get('x-void-image-cache')).toBe('MISS');
    expect(other.headers.get('content-type')).toBe('image/png');
    expect(
      [...entries.keys()].map((key) => new URL(key).searchParams.get('__void_img_fmt')),
    ).toEqual(['image/webp', 'auto']);
  });

  it('keeps cached images across deployments until a public file changes', async () => {
    const { cache, entries } = fakeCache();
    const { binding, calls } = fakeBinding();
    const { assets, requests } = fakeAssets(png);
    const tasks = background();
    const remote = vi.fn(async () => new Response(fixture('test.png')));
    const options = {
      binding,
      cache,
      waitUntil: tasks.waitUntil,
      fetch: remote,
      config: config({ remotePatterns: [{ hostname: 'images.test' }] }),
    };
    const local = 'url=/test.png&w=64&q=75';
    const external = `url=${encodeURIComponent('https://images.test/a.png')}&w=64&q=75`;
    const sourceDigest = vi.fn(() => 'digest-one');
    for (const query of [local, external]) {
      await run(request(query), { ...options, assets, sourceDigest });
    }
    await tasks.settled();
    expect([...entries.keys()]).toEqual([
      'https://app.test/_void/image?url=%2Ftest.png&w=64&q=75&__void_img_fmt=auto&__void_img_v=2&__void_img_src=digest-one',
      'https://app.test/_void/image?url=https%3A%2F%2Fimages.test%2Fa.png&w=64&q=75&__void_img_fmt=auto&__void_img_v=2',
    ]);
    expect(sourceDigest.mock.calls).toEqual([['/test.png']]);

    // A later deployment that ships the same file reads nothing and resizes nothing.
    for (const query of [local, external]) {
      const reused = await run(request(query), {
        ...options,
        assets,
        sourceDigest: () => 'digest-one',
      });
      expect(reused.headers.get('x-void-image-cache')).toBe('HIT');
    }
    expect(requests).toHaveLength(1);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);

    // A deployment that replaced the file serves the new bytes on its first request.
    const replaced = await run(request(local), {
      ...options,
      assets: fakeAssets({ '/test.png': { body: fixture('test.jpg') } }).assets,
      sourceDigest: () => 'digest-two',
    });
    expect(replaced.headers.get('x-void-image-cache')).toBe('MISS');
    expect(replaced.headers.get('content-type')).toBe('image/jpeg');
    expect(calls).toHaveLength(3);
  });

  it('keys a local source without a digest by its URL', async () => {
    const { cache, entries } = fakeCache();
    const tasks = background();
    const sourceDigest = vi.fn(() => undefined);
    const options = {
      cache,
      waitUntil: tasks.waitUntil,
      sourceDigest,
      config: config({ localPatterns: [{ pathname: '/**' }] }),
    };
    const query = `url=${encodeURIComponent('/test.png?v=1')}&w=64&q=75`;
    await run(request(query), options);
    await tasks.settled();
    expect([...entries.keys()]).toEqual([
      'https://app.test/_void/image?url=%2Ftest.png%3Fv%3D1&w=64&q=75&__void_img_fmt=auto&__void_img_v=2',
    ]);
    expect((await run(request(query), options)).headers.get('x-void-image-cache')).toBe('HIT');
    expect(sourceDigest).toHaveBeenLastCalledWith('/test.png');
  });

  it('answers 429 with Retry-After for a route that hit a usage limit and caches nothing', async () => {
    const { cache, entries } = fakeCache();
    const tasks = background();
    const fetchLocal = vi.fn(
      async (_source: Request) =>
        new Response('{}', { status: 429, headers: { 'retry-after': '42' } }),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await run(request('url=%2Fog.png&w=64&q=75'), {
        cache,
        waitUntil: tasks.waitUntil,
        fetchLocal,
      });
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('42');
      expect(await response.text()).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    }
    await tasks.settled();
    expect(fetchLocal).toHaveBeenCalledTimes(2);
    expect(entries.size).toBe(0);
  });

  describe('source of a route image', () => {
    const SOURCE_KEY = 'https://app.test/_void/image?url=%2Froute.png&__void_img_source=2';
    const HOUR = 3_600_000;

    function route(headers?: Record<string, string>, body = fixture('test.png')) {
      const { cache, entries } = fakeCache();
      const tasks = background();
      const fetchLocal = vi.fn(async (_source: Request) => new Response(body.slice(), { headers }));
      const options = { cache, waitUntil: tasks.waitUntil, fetchLocal, assets: undefined };
      const get = async (width: number, overrides: Partial<ImageRequestOptions> = {}) => {
        const response = await run(
          request(`url=%2Froute.png&w=${width}&q=75`, { accept: CHROME }),
          { ...options, ...overrides },
        );
        await tasks.settled();
        return response;
      };
      return { entries, fetchLocal, get };
    }

    it('keeps it for the time the route allows and gives later images the time left', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const { entries, fetchLocal, get } = route({ 'cache-control': 'public, max-age=86400' });

      const first = await get(64);
      expect(first.headers.get('x-void-image-cache')).toBe('MISS');
      expect(first.headers.get('cache-control')).toBe('public, max-age=86400, must-revalidate');
      expect(fetchLocal).toHaveBeenCalledTimes(1);
      expect(entries.has(SOURCE_KEY)).toBe(true);
      expect(entries.get(SOURCE_KEY)!.headers.get('cache-control')).toBe('public, max-age=86400');
      expect(new Uint8Array(await entries.get(SOURCE_KEY)!.clone().arrayBuffer())).toEqual(
        fixture('test.png'),
      );

      // Ten hours left: the image gets the remaining ten hours.
      now.mockReturnValue(1_000_000 + 14 * HOUR);
      const later = await get(128);
      expect(later.status).toBe(200);
      expect(later.headers.get('x-void-image-cache')).toBe('MISS');
      expect(later.headers.get('cache-control')).toBe('public, max-age=36000, must-revalidate');
      expect(fetchLocal).toHaveBeenCalledTimes(1);

      // One hour left: no floor on top, and the source keeps its expiry.
      now.mockReturnValue(1_000_000 + 23 * HOUR);
      const late = await get(256);
      expect(late.headers.get('cache-control')).toBe('public, max-age=3600, must-revalidate');
      expect(fetchLocal).toHaveBeenCalledTimes(1);

      // Past its time the route answers again, and the new bytes are kept.
      now.mockReturnValue(1_000_000 + 24 * HOUR);
      const renewed = await get(384);
      expect(renewed.headers.get('cache-control')).toBe('public, max-age=86400, must-revalidate');
      expect(fetchLocal).toHaveBeenCalledTimes(2);
      now.mockReturnValue(1_000_000 + 25 * HOUR);
      await get(640);
      expect(fetchLocal).toHaveBeenCalledTimes(2);
    });

    it.each<[string, Record<string, string> | undefined]>([
      ['no Cache-Control', undefined],
      ['max-age without public', { 'cache-control': 'max-age=3600' }],
      ['public without a time', { 'cache-control': 'public' }],
      ['max-age=0', { 'cache-control': 'public, max-age=0' }],
      ['private', { 'cache-control': 'public, private, max-age=3600' }],
      ['no-store', { 'cache-control': 'public, no-store, max-age=3600' }],
      ['no-cache', { 'cache-control': 'public, no-cache, max-age=3600' }],
      ['a cookie', { 'cache-control': 'public, max-age=3600', 'set-cookie': 'a=1' }],
    ])('asks the route for every image when it sends %s', async (_name, headers) => {
      const { entries, fetchLocal, get } = route(headers);
      expect((await get(64)).status).toBe(200);
      expect((await get(128)).status).toBe(200);
      expect(fetchLocal).toHaveBeenCalledTimes(2);
      expect(entries.has(SOURCE_KEY)).toBe(false);
    });

    it('keeps nothing in development, for a response that is not an image, or for a file', async () => {
      const marked = { 'cache-control': 'public, max-age=3600' };
      const dev = route(marked);
      await dev.get(64, { config: config(undefined, true) });
      expect(dev.entries.size).toBe(0);

      const page = route(marked, HTML);
      expect((await page.get(64)).status).toBe(400);
      expect(page.entries.size).toBe(0);

      // A route miss is answered by the static file.
      const file = route();
      file.fetchLocal.mockImplementation(async () => new Response('none', { status: 404 }));
      const { assets } = fakeAssets({
        '/route.png': { body: fixture('test.png'), headers: marked },
      });
      expect((await file.get(64, { assets })).status).toBe(200);
      expect(file.entries.has(SOURCE_KEY)).toBe(false);
      expect(file.entries.size).toBe(1);
    });

    it('never looks for a stored source of a file with a digest or a fingerprinted file', async () => {
      for (const overrides of [
        { sourceDigest: () => 'abc' },
        { isImmutable: () => true },
      ] satisfies Array<Partial<ImageRequestOptions>>) {
        const { entries, fetchLocal, get } = route({ 'cache-control': 'public, max-age=3600' });
        await get(64, overrides);
        await get(128, overrides);
        expect(fetchLocal).toHaveBeenCalledTimes(2);
        expect(entries.has(SOURCE_KEY)).toBe(false);
      }
    });
  });

  it('fails open when the cache throws and skips it in development or without waitUntil', async () => {
    const { cache, entries, failing } = fakeCache();
    failing.match = true;
    failing.put = true;
    const tasks = background();
    const broken = await run(request('url=/test.png&w=64&q=75'), {
      cache,
      waitUntil: tasks.waitUntil,
    });
    await tasks.settled();
    expect(broken.status).toBe(200);
    failing.match = false;
    failing.put = false;
    await run(request('url=/test.png&w=64&q=75'), { cache });
    await run(request('url=/test.png&w=64&q=75'), {
      cache,
      waitUntil: tasks.waitUntil,
      config: config(undefined, true),
    });
    await tasks.settled();
    expect(entries.size).toBe(0);
  });

  it('answers a matching If-None-Match with 304 and only the caching headers', async () => {
    const options = { config: config({ qualities: [50, 75] }) };
    const first = await run(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }), options);
    const etag = first.headers.get('etag')!;
    for (const tag of [etag, etag.slice(1, -1), `W/${etag}`]) {
      const response = await run(
        request('url=/test.png&w=64&q=75', { accept: 'image/webp', 'if-none-match': tag }),
        options,
      );
      expect(response.status).toBe(304);
      expect(Object.fromEntries(response.headers)).toEqual({
        vary: 'Accept',
        'cache-control': 'public, max-age=14400, must-revalidate',
        etag,
      });
      expect(await response.text()).toBe('');
    }
    const binding = {
      input: () => ({
        transform() {
          return this;
        },
        output: async () => ({ image: () => new Response(new Uint8Array([1, 2, 3])).body! }),
      }),
    } as unknown as ImagesBindingLike;
    const otherQuality = await run(
      request('url=/test.png&w=64&q=50', { accept: 'image/webp', 'if-none-match': etag }),
      { ...options, binding },
    );
    expect(otherQuality.status).toBe(200);
    expect(otherQuality.headers.get('etag')).not.toBe(etag);
  });

  it('answers HEAD with headers only', async () => {
    const response = await run(
      request('url=/test.png&w=64&q=75', { accept: 'image/webp' }, 'HEAD'),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('content-length')).toBe(String(OUTPUTS['image/webp'].byteLength));
    expect(response.body).toBeNull();
  });

  it('marks fingerprinted build assets immutable, including cache hits', async () => {
    const { cache, entries } = fakeCache();
    const tasks = background();
    const isImmutable = vi.fn((pathname: string) => pathname === '/assets/hero-abc123.png');
    const options = {
      cache,
      waitUntil: tasks.waitUntil,
      isImmutable,
      assets: fakeAssets({
        '/assets/hero-abc123.png': {
          body: fixture('test.png'),
          headers: { 'cache-control': 'max-age=0' },
        },
      }).assets,
    };
    const query = 'url=/assets/hero-abc123.png&w=64&q=75';
    const first = await run(request(query), options);
    await tasks.settled();
    const second = await run(request(query), options);
    for (const response of [first, second]) {
      expect(response.headers.get('cache-control')).toBe('public, max-age=315360000, immutable');
    }
    expect(second.headers.get('x-void-image-cache')).toBe('HIT');
    expect([...entries.values()][0].headers.get('cache-control')).toBe('public, max-age=31536000');
    expect(isImmutable).toHaveBeenCalledWith('/assets/hero-abc123.png');
  });

  it('keeps defaultCacheTtl for a fingerprinted original served after a failed transform', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cache, entries } = fakeCache();
    const tasks = background();
    const options = {
      cache,
      waitUntil: tasks.waitUntil,
      isImmutable: () => true,
      binding: fakeBinding({ code: 9422 }).binding,
      assets: fakeAssets({ '/assets/hero-abc123.png': { body: fixture('test.png') } }).assets,
    };
    const query = 'url=/assets/hero-abc123.png&w=64&q=75';
    const first = await run(request(query, { accept: 'image/webp' }), options);
    await tasks.settled();
    // A later request, once the transform works again, still finds the entry
    // until defaultCacheTtl passes.
    const second = await run(request(query, { accept: 'image/webp' }), {
      ...options,
      binding: fakeBinding().binding,
    });
    expect(second.headers.get('x-void-image-cache')).toBe('HIT');
    for (const response of [first, second]) {
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');
    }
    expect([...entries.values()][0].headers.get('cache-control')).toBe('public, max-age=14400');
  });

  it('honors route Cache-Control opt-outs, explicit max-age, Set-Cookie, and fallback caps', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const optOut of [
      'no-store',
      'no-cache',
      'private',
      'private, max-age=60',
      'public, no-store, max-age=3600',
    ]) {
      const { cache, entries } = fakeCache();
      const tasks = background();
      const fetchLocal = vi.fn(
        async () => new Response(fixture('test.png'), { headers: { 'cache-control': optOut } }),
      );
      const response = await run(request('url=/live.png&w=64&q=75', { accept: 'image/webp' }), {
        cache,
        waitUntil: tasks.waitUntil,
        fetchLocal,
        assets: undefined,
      });
      await tasks.settled();
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe(optOut);
      expect(entries.size).toBe(0);

      // Opt-out routes are still never cached on transform fallback.
      const fallback = await run(request('url=/live.png&w=64&q=75', { accept: 'image/webp' }), {
        cache,
        waitUntil: tasks.waitUntil,
        fetchLocal,
        assets: undefined,
        binding: fakeBinding({ code: 9422 }).binding,
      });
      await tasks.settled();
      expect(fallback.status).toBe(200);
      expect(fallback.headers.get('cache-control')).toBe(optOut);
      expect(entries.size).toBe(0);
    }

    // Explicit short max-age on a route is honored verbatim (no defaultCacheTtl floor).
    {
      const { cache, entries } = fakeCache();
      const tasks = background();
      const fetchLocal = vi.fn(
        async () =>
          new Response(fixture('test.png'), {
            headers: { 'cache-control': 'public, max-age=60', 'set-cookie': 'a=1' },
          }),
      );
      const response = await run(request('url=/short.png&w=64&q=75', { accept: 'image/webp' }), {
        cache,
        waitUntil: tasks.waitUntil,
        fetchLocal,
        assets: undefined,
      });
      await tasks.settled();
      expect(response.headers.get('cache-control')).toBe('public, max-age=60, must-revalidate');
      expect(entries.size).toBe(1);
      expect([...entries.values()][0].headers.get('cache-control')).toBe('public, max-age=60');
    }

    // A route sending Cloudflare's default static-asset string still gets max-age=0.
    {
      const { cache, entries } = fakeCache();
      const tasks = background();
      const fetchLocal = vi.fn(
        async () =>
          new Response(fixture('test.png'), {
            headers: { 'cache-control': 'public, max-age=0, must-revalidate' },
          }),
      );
      const response = await run(request('url=/zero.png&w=64&q=75'), {
        cache,
        waitUntil: tasks.waitUntil,
        fetchLocal,
        assets: undefined,
      });
      await tasks.settled();
      expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
      expect(entries.size).toBe(0);
    }
  });

  it('ignores Cloudflare default static headers and caches digest-keyed public files for one year', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cache, entries } = fakeCache();
    const tasks = background();
    const assets = fakeAssets({
      '/hero.png': {
        body: fixture('test.png'),
        headers: { 'cache-control': 'public, max-age=0, must-revalidate' },
      },
      '/authored.png': {
        body: fixture('test.png'),
        headers: { 'cache-control': 'public, max-age=600' },
      },
      '/secret.png': {
        body: fixture('test.png'),
        headers: { 'cache-control': 'no-store' },
      },
    }).assets;

    const common = {
      cache,
      waitUntil: tasks.waitUntil,
      assets,
      sourceDigest: () => 'digest-1',
    };

    // Default static header is ignored: browser gets defaultCacheTtl, edge keeps it for 1 year.
    const first = await run(request('url=/hero.png&w=64&q=75'), common);
    await tasks.settled();
    expect(first.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');
    const heroKey = [...entries.keys()][0];
    expect(entries.get(heroKey)!.headers.get('cache-control')).toBe('public, max-age=31536000');
    const hit = await run(request('url=/hero.png&w=64&q=75'), common);
    expect(hit.headers.get('x-void-image-cache')).toBe('HIT');
    expect(hit.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');

    // defaultCacheTtl: 0 disables browser caching while keeping the digest-keyed edge entry.
    const zeroBrowser = await run(request('url=/hero.png&w=128&q=75'), {
      ...common,
      config: config({ defaultCacheTtl: 0 }),
    });
    await tasks.settled();
    expect(zeroBrowser.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    const zeroKey = [...entries.keys()].find((k) => k.includes('w=128'))!;
    expect(entries.get(zeroKey)!.headers.get('cache-control')).toBe('public, max-age=31536000');

    // Authored Cache-Control on a public/ file sets the browser TTL; edge still caches for 1 year.
    const authored = await run(request('url=/authored.png&w=64&q=75'), common);
    await tasks.settled();
    expect(authored.headers.get('cache-control')).toBe('public, max-age=600, must-revalidate');
    const authoredKey = [...entries.keys()].find((k) => k.includes('authored.png'))!;
    expect(entries.get(authoredKey)!.headers.get('cache-control')).toBe('public, max-age=31536000');

    // Authored no-store on a public/ file opts out of caching and forwards no-store.
    const beforeSecret = entries.size;
    const secret = await run(request('url=/secret.png&w=64&q=75'), common);
    await tasks.settled();
    expect(secret.headers.get('cache-control')).toBe('no-store');
    expect(entries.size).toBe(beforeSecret);

    // Fallback on a digest-keyed file is not stored for one year.
    const fallback = await run(request('url=/hero.png&w=256&q=75'), {
      ...common,
      binding: fakeBinding({ code: 9422 }).binding,
    });
    await tasks.settled();
    expect(fallback.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');
    const fallbackKey = [...entries.keys()].find((k) => k.includes('w=256'))!;
    expect(entries.get(fallbackKey)!.headers.get('cache-control')).toBe('public, max-age=14400');
  });

  it('enforces minimumRemoteCacheTtl for remote sources regardless of Cache-Control', async () => {
    const { cache, entries } = fakeCache();
    const tasks = background();
    const remote = vi.fn(async (input: string) => {
      const header = new URL(input).searchParams.get('cc');
      return new Response(fixture('test.jpg'), {
        headers: header ? { 'cache-control': header } : undefined,
      });
    });
    const options = {
      cache,
      waitUntil: tasks.waitUntil,
      fetch: remote,
      config: config({
        remotePatterns: [{ protocol: 'https', hostname: 'images.test' }],
        defaultCacheTtl: 1800,
        minimumRemoteCacheTtl: 3600,
      }),
    };
    for (const [cc, expected] of [
      ['no-store', 3600],
      ['no-cache, max-age=86400', 3600],
      ['private, max-age=86400', 3600],
      ['public, max-age=60', 3600],
      ['public, max-age=86400', 86_400],
      ['', 3600],
    ] as const) {
      const url = `https://images.test/photo.jpg${cc ? `?cc=${encodeURIComponent(cc)}` : ''}`;
      const response = await run(request(`url=${encodeURIComponent(url)}&w=64&q=75`), options);
      await tasks.settled();
      expect(response.headers.get('cache-control')).toBe(
        `public, max-age=${expected}, must-revalidate`,
      );
    }
    expect(entries.size).toBe(6);
  });

  it('refuses a remote redirect to a host outside remotePatterns and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const remote = vi.fn(async (input: string) => {
      if (input.startsWith('https://images.partner.com/r')) {
        return new Response(null, {
          status: 302,
          headers: { location: new URL(input).searchParams.get('to')! },
        });
      }
      return new Response(fixture('test.jpg'));
    });
    const options = {
      fetch: remote,
      config: config({
        remotePatterns: [{ hostname: 'images.partner.com' }, { hostname: 'cdn.partner.com' }],
      }),
    };
    const via = (target: string): Request =>
      request(
        `url=${encodeURIComponent(`https://images.partner.com/r?to=${encodeURIComponent(target)}`)}&w=64&q=75`,
      );
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await run(via('http://127.0.0.1.nip.io:5432/'), options);
      expect(refused.status).toBe(400);
      expect(await refused.text()).toBe('"url" parameter is not allowed');
    }
    expect(remote).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls).toEqual([
      [
        "[void] An image source redirected to http://127.0.0.1.nip.io:5432, which image.remotePatterns doesn't allow, so /_void/image refused it. Add the redirect target to image.remotePatterns to optimize it.",
      ],
    ]);
    const followed = await run(via('https://cdn.partner.com/a.jpg'), options);
    expect(followed.status).toBe(200);
    expect(remote).toHaveBeenLastCalledWith('https://cdn.partner.com/a.jpg', expect.anything());
  });

  it('fetches allowed remote sources with the upstream max-age', async () => {
    const remote = vi.fn(
      async (_input: string, _init: RequestInit) =>
        new Response(fixture('test.jpg'), { headers: { 'cache-control': 's-maxage=86400' } }),
    );
    const response = await run(
      request(`url=${encodeURIComponent('https://images.test/photos/a.jpg?size=large')}&w=64&q=75`),
      {
        fetch: remote,
        config: config({ remotePatterns: [{ protocol: 'https', hostname: 'images.test' }] }),
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=86400, must-revalidate');
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="a.jpeg"');
    expect(remote).toHaveBeenCalledWith(
      'https://images.test/photos/a.jpg?size=large',
      expect.objectContaining({ method: 'GET', redirect: 'manual' }),
    );
  });

  it('stores Cache-Tag on cached variants and route sources, forwards local tags, and ignores remote tags', async () => {
    const { cache, entries } = fakeCache();
    // Simulate Cloudflare stripping Cache-Tag on cache.match() reads so we
    // prove a second width built from the cached source still inherits route tags.
    const strippingCache: ImageCacheLike = {
      async match(key) {
        const hit = await cache.match(key);
        if (!hit) {
          return undefined;
        }
        const headers = new Headers(hit.headers);
        headers.delete('cache-tag');
        return new Response(hit.body, { status: hit.status, headers });
      },
      put: (key, response) => cache.put(key, response),
    };
    const tasks = background();

    // 1. Local route with custom Cache-Tag: both the cached source entry and
    // every variant (including one built later from the cached source) get the tags.
    const fetchLocal = vi.fn(
      async () =>
        new Response(fixture('test.png'), {
          headers: {
            'cache-control': 'public, max-age=3600',
            'cache-tag': 'og-cards, post-hello',
          },
        }),
    );
    const localOptions = {
      cache: strippingCache,
      waitUntil: tasks.waitUntil,
      fetchLocal,
      assets: undefined,
      config: config({ localPatterns: [{ pathname: '/**' }] }),
    };
    const first = await run(request('url=/og/hello&w=64&q=75'), localOptions);
    await tasks.settled();
    expect(first.headers.has('cache-tag')).toBe(false);
    expect(first.headers.has('x-void-image-source-tags')).toBe(false);

    const secondWidth = await run(request('url=/og/hello&w=128&q=75'), localOptions);
    await tasks.settled();
    expect(secondWidth.headers.has('cache-tag')).toBe(false);
    expect(fetchLocal).toHaveBeenCalledTimes(1);

    const sourceKey = [...entries.keys()].find((k) => k.includes('__void_img_source='))!;
    const firstVariantKey = [...entries.keys()].find((k) => k.includes('w=64'))!;
    const secondVariantKey = [...entries.keys()].find((k) => k.includes('w=128'))!;
    expect(entries.get(sourceKey)!.headers.get('cache-tag')).toBe(
      'void:image,void:image:/og/hello,og-cards,post-hello',
    );
    expect(entries.get(firstVariantKey)!.headers.get('cache-tag')).toBe(
      'void:image,void:image:/og/hello,og-cards,post-hello',
    );
    expect(entries.get(secondVariantKey)!.headers.get('cache-tag')).toBe(
      'void:image,void:image:/og/hello,og-cards,post-hello',
    );

    // 2. Local source with query string gets both the pathname tag and the full-URL tag.
    await run(request('url=%2Fbadge.png%3Flabel%3DA&w=64&q=75'), {
      ...localOptions,
      fetchLocal: async () => new Response(fixture('test.png')),
    });
    await tasks.settled();
    const badgeKey = [...entries.keys()].find((k) => k.includes('badge.png'))!;
    expect(entries.get(badgeKey)!.headers.get('cache-tag')).toBe(
      'void:image,void:image:/badge.png,void:image:/badge.png?label=A',
    );

    // 3. Remote origin Cache-Tag is never forwarded into the zone's Cache-Tag.
    await run(request(`url=${encodeURIComponent('https://images.test/photo.jpg?v=2')}&w=64&q=75`), {
      cache: strippingCache,
      waitUntil: tasks.waitUntil,
      fetch: async () =>
        new Response(fixture('test.jpg'), {
          headers: { 'cache-control': 'public, max-age=3600', 'cache-tag': 'foreign-tag' },
        }),
      config: config({ remotePatterns: [{ protocol: 'https', hostname: 'images.test' }] }),
    });
    await tasks.settled();
    const remoteKey = [...entries.keys()].find((k) => k.includes('images.test'))!;
    expect(entries.get(remoteKey)!.headers.get('cache-tag')).toBe(
      'void:image,void:image:https://images.test/photo.jpg,void:image:https://images.test/photo.jpg?v=2',
    );
  });
});

describe('createImageHandler', () => {
  function app(options: Parameters<typeof createImageHandler>[0]): Hono {
    const hono = new Hono();
    hono.get('/_void/image', createImageHandler(options));
    return hono;
  }

  describe('with the app', () => {
    // Mirrors the generated route table: middleware, then the endpoint
    // (given the app), then routes; static files come from ASSETS.
    function guarded(): { hono: Hono; env: Record<string, unknown> } {
      const hono = new Hono();
      hono.use(async (c, next) => {
        if (c.req.path.startsWith('/members/') && c.req.header('cookie') !== 'session=ok') {
          return c.text('Unauthorized', 401);
        }
        if (c.req.path === '/loop.png') {
          return hono.fetch(
            new Request(new URL('/_void/image?url=%2Floop.png&w=64&q=75', c.req.url)),
            c.env,
          );
        }
        await next();
      });
      hono.get(
        '/_void/image',
        createImageHandler({ config: config(), loadManifest: async () => null }, hono),
      );
      hono.get('/route.png', () => new Response(fixture('test.jpg')));
      const files = {
        '/members/premium.png': { body: fixture('test.png') },
        '/test.png': { body: fixture('test.png') },
        '/loop.png': { body: fixture('test.png') },
      };
      return { hono, env: { ASSETS: fakeAssets(files).assets, IMAGES: fakeBinding().binding } };
    }

    it('applies middleware that guards the source path, without the client cookies', async () => {
      const { hono, env } = guarded();
      const direct = await hono.fetch(new Request('https://app.test/members/premium.png'), env);
      expect(direct.status).toBe(401);
      for (const cookie of [undefined, 'session=ok']) {
        const response = await hono.fetch(
          request('url=%2Fmembers%2Fpremium.png&w=3840&q=75', {
            accept: 'image/webp',
            ...(cookie ? { cookie } : {}),
          }),
          env,
        );
        expect(response.status).toBe(401);
        expect(await response.text()).toBe(
          '"url" parameter is valid but internal response is invalid',
        );
      }
    });

    it('does not consult ASSETS after an intentional application 404', async () => {
      const { assets, requests } = fakeAssets({});
      const hono = new Hono();
      hono.all(
        '/_void/image',
        createImageHandler(
          { config: config() },
          {
            fetch(source) {
              intentionalNotFoundRequests.add(source);
              return new Response(null, { status: 404 });
            },
          },
        ),
      );
      const response = await hono.fetch(request('url=/test.png&w=64&q=75'), { ASSETS: assets });
      expect(response.status).toBe(404);
      expect(requests).toHaveLength(0);
    });

    it('falls back to ASSETS on a route miss, and uses what routes serve', async () => {
      const { hono, env } = guarded();
      const asset = await hono.fetch(
        request('url=/test.png&w=64&q=75', { accept: 'image/webp' }),
        env,
      );
      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toBe('image/webp');
      const route = await hono.fetch(request('url=/route.png&w=64&q=75', { accept: SAFARI }), env);
      expect(route.status).toBe(200);
      expect(route.headers.get('content-type')).toBe('image/jpeg');
    });

    it('answers a source request rewritten back to the endpoint without recursing', async () => {
      const { hono, env } = guarded();
      const response = await hono.fetch(request('url=/loop.png&w=64&q=75'), env);
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    });
  });

  it('uses ASSETS and IMAGES from the Worker env and caches through caches.default', async () => {
    const { cache, entries } = fakeCache();
    vi.stubGlobal('caches', { default: cache });
    const { binding, calls } = fakeBinding();
    const tasks = background();
    const ctx = { waitUntil: tasks.waitUntil, passThroughOnException() {}, props: {} };
    const env = { ASSETS: fakeAssets(png).assets, IMAGES: binding };
    const hono = app({ config: config(), loadManifest: async () => null });
    const first = await hono.fetch(
      request('url=/test.png&w=64&q=75', { accept: 'image/webp' }),
      env,
      ctx,
    );
    await tasks.settled();
    const second = await hono.fetch(
      request('url=/test.png&w=64&q=75', { accept: 'image/webp' }),
      env,
      ctx,
    );
    expect(first.headers.get('x-void-image-cache')).toBe('MISS');
    expect(second.headers.get('x-void-image-cache')).toBe('HIT');
    expect(calls).toHaveLength(1);
    expect(entries.size).toBe(1);
    const head = await hono.fetch(request('url=/test.png&w=64&q=75', {}, 'HEAD'), env, ctx);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('caches in the named cache and reads promised results of a Void Platform binding', async () => {
    const { cache, entries } = fakeCache();
    const open = vi.fn(async (_name: string) => cache);
    const defaultCache = {
      match: vi.fn(() => {
        throw new Error('caches.default is disabled');
      }),
      put: vi.fn(),
    };
    vi.stubGlobal('caches', { default: defaultCache, open });
    const { binding, calls } = fakeBinding();
    // The platform's Images binding is a service binding: every call returns a promise.
    const rpcBinding = {
      input: (stream: ReadableStream<Uint8Array>) => {
        const transformer = binding.input(stream);
        return {
          transform: (transform: { width: number; fit: 'scale-down' }) =>
            transformer.transform(transform),
          output: async (options: Parameters<typeof transformer.output>[0]) => {
            const result = await transformer.output(options);
            return { image: async () => result.image() };
          },
        };
      },
    };
    const tasks = background();
    const ctx = { waitUntil: tasks.waitUntil, passThroughOnException() {}, props: {} };
    const env = { ASSETS: fakeAssets(png).assets, IMAGES: rpcBinding };
    const hono = app({ config: config(), loadManifest: async () => null, cacheName: 'void:image' });
    const first = await hono.fetch(
      request('url=/test.png&w=64&q=75', { accept: 'image/webp' }),
      env,
      ctx,
    );
    await tasks.settled();
    const second = await hono.fetch(
      request('url=/test.png&w=64&q=75', { accept: 'image/webp' }),
      env,
      ctx,
    );

    expect(first.headers.get('content-type')).toBe('image/webp');
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(OUTPUTS['image/webp']);
    expect(second.headers.get('x-void-image-cache')).toBe('HIT');
    expect(calls).toHaveLength(1);
    expect(entries.size).toBe(1);
    expect(open).toHaveBeenCalledWith('void:image');
    expect(defaultCache.match).not.toHaveBeenCalled();
  });

  it('reads a custom binding name from the private runtime var', async () => {
    const { binding, calls } = fakeBinding();
    const raw = { __VOID_IMAGES_BINDING: 'MEDIA', MEDIA: binding, ASSETS: fakeAssets(png).assets };
    const hono = app({ config: config(), loadManifest: async () => null });
    // Application handlers see the filtered env; the binding name comes from the raw env.
    const filtered = { MEDIA: binding, ASSETS: raw.ASSETS };
    const response = await withRuntimeEnv(raw, () =>
      hono.fetch(request('url=/test.png&w=64&q=75', { accept: 'image/webp' }), filtered),
    );
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(calls).toHaveLength(1);
  });

  it('runs without an execution context or cache, as on Node targets', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hono = app({ config: config(), loadManifest: async () => null });
    const response = await hono.fetch(
      request('url=/test.png&w=64&q=75', { accept: 'image/webp' }),
      {
        ASSETS: fakeAssets(png).assets,
        IMAGES: { input: 'not a binding' },
      },
    );
    // An env value that is not a binding counts as missing (the warning is once per isolate).
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('treats only manifest-proven files below assetsDir as immutable and loads the manifest once', async () => {
    const loadManifest = vi.fn(async () => ({
      'src/hero.png': {
        file: 'static/hero-abc123.png',
        immutableFiles: ['static/hero-abc123.png'],
      },
      'src/other.png': { file: 'other/logo-abc123.png', immutableFiles: ['other/logo-abc123.png'] },
      'src/plain.png': { file: 'static/plain-abc123.png' },
    }));
    const files = {
      '/static/hero-abc123.png': { body: fixture('test.png') },
      '/other/logo-abc123.png': { body: fixture('test.png') },
      '/static/plain-abc123.png': { body: fixture('test.png') },
    };
    const hono = app({ config: config(), assetsDir: 'static', loadManifest });
    const env = { ASSETS: fakeAssets(files).assets, IMAGES: fakeBinding().binding };
    const policy = async (path: string): Promise<string | null> =>
      (await hono.fetch(request(`url=${path}&w=64&q=75`), env)).headers.get('cache-control');
    expect(await policy('/static/hero-abc123.png')).toBe('public, max-age=315360000, immutable');
    expect(await policy('/other/logo-abc123.png')).toBe('public, max-age=14400, must-revalidate');
    expect(await policy('/static/plain-abc123.png')).toBe('public, max-age=14400, must-revalidate');
    expect(loadManifest).toHaveBeenCalledTimes(1);
  });

  it('accepts an explicit list of fingerprinted files and skips the manifest in development', async () => {
    const loadManifest = vi.fn(async () => null);
    const files = { '/assets/hero-abc123.png': { body: fixture('test.png') } };
    const env = { ASSETS: fakeAssets(files).assets, IMAGES: fakeBinding().binding };
    const query = 'url=/assets/hero-abc123.png&w=64&q=75';
    const production = app({
      config: config(),
      immutableFiles: ['assets/hero-abc123.png'],
      loadManifest,
    });
    expect((await production.fetch(request(query), env)).headers.get('cache-control')).toBe(
      'public, max-age=315360000, immutable',
    );
    const development = app({ config: config(undefined, true), loadManifest });
    expect((await development.fetch(request(query), env)).headers.get('cache-control')).toBe(
      'public, max-age=0, must-revalidate',
    );
    expect(loadManifest).not.toHaveBeenCalled();
  });

  it('treats a manifest that fails to load as proving nothing and loads it again', async () => {
    const manifest = {
      'src/hero.png': {
        file: 'assets/hero-abc123.png',
        immutableFiles: ['assets/hero-abc123.png'],
      },
    };
    const loadManifest = vi
      .fn<() => Promise<typeof manifest | null>>()
      .mockRejectedValueOnce(new Error('manifest unavailable'))
      .mockResolvedValueOnce(null)
      .mockResolvedValue(manifest);
    const hono = app({ config: config(), loadManifest });
    const files = { '/assets/hero-abc123.png': { body: fixture('test.png') } };
    const env = { ASSETS: fakeAssets(files).assets, IMAGES: fakeBinding().binding };
    const query = 'url=/assets/hero-abc123.png&w=64&q=75';
    for (let attempt = 0; attempt < 2; attempt++) {
      const unproven = await hono.fetch(request(query), env);
      expect(unproven.status).toBe(200);
      expect(unproven.headers.get('cache-control')).toBe('public, max-age=14400, must-revalidate');
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const proven = await hono.fetch(request(query), env);
      expect(proven.headers.get('cache-control')).toBe('public, max-age=315360000, immutable');
    }
    expect(loadManifest).toHaveBeenCalledTimes(3);
  });

  it('takes the image facts of the build and reads only sources from ASSETS', async () => {
    const { cache, entries } = fakeCache();
    vi.stubGlobal('caches', { default: cache });
    const tasks = background();
    const ctx = { waitUntil: tasks.waitUntil, passThroughOnException() {}, props: {} };
    const { assets, requests } = fakeAssets({
      ...png,
      '/my%20photo.png': { body: fixture('test.png') },
      '/route.png': { body: fixture('test.png') },
      '/assets/hero-abc123.png': { body: fixture('test.png') },
    });
    const env = { ASSETS: assets, IMAGES: fakeBinding().binding };
    // No manifest loader is replaced: a manifest read would show up in `requests`.
    const hono = app({
      config: config(),
      immutableFiles: ['assets/hero-abc123.png'],
      digests: { '/test.png': 'aaa', '/my photo.png': 'bbb' },
    });
    const fetch = async (query: string): Promise<Response> => {
      const response = await hono.fetch(request(query), env, ctx);
      await tasks.settled();
      return response;
    };
    const queries = [
      'url=/test.png',
      'url=%2Fmy%2520photo.png',
      'url=/route.png',
      'url=/assets/hero-abc123.png',
    ].map((query) => `${query}&w=64&q=75`);
    for (const query of queries) {
      await fetch(query);
    }
    expect(
      [...entries.keys()].map((key) => new URL(key).searchParams.get('__void_img_src')),
    ).toEqual(['aaa', 'bbb', null, null]);
    expect(requests.map((source) => new URL(source.url).pathname)).toEqual([
      '/test.png',
      '/my%20photo.png',
      '/route.png',
      '/assets/hero-abc123.png',
    ]);
    // A hit reads nothing from ASSETS, for a public file or an imported one.
    for (const query of [queries[0], queries[3]]) {
      const hit = await fetch(query);
      expect(hit.headers.get('x-void-image-cache')).toBe('HIT');
    }
    expect((await fetch(queries[3])).headers.get('cache-control')).toBe(
      'public, max-age=315360000, immutable',
    );
    expect(requests).toHaveLength(4);
  });
});
