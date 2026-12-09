import { createHash } from 'node:crypto';
import { verifyProxyInternalAuth } from '@voidcloud/api/proxy-token';
import { beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import {
  IMAGES_DRAW_UNAVAILABLE,
  IMAGES_LIMIT_MESSAGE,
  Images,
  readImage,
  transformImage,
} from '../../src/images.ts';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '../../src/platform-lifecycle.ts';
import type { Env } from '../../src/types.ts';

const PROJECT_ID = 'proj_abc123def456';
const JWT_SECRET = 'test-jwt-secret';
const SOURCE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const OUTPUT = new Uint8Array([82, 73, 70, 70]);

// crypto.DigestStream exists only in workerd.
beforeAll(() => {
  class DigestStream extends WritableStream<Uint8Array> {
    readonly digest: Promise<ArrayBuffer>;
    constructor() {
      const hash = createHash('sha256');
      let resolve: (digest: ArrayBuffer) => void = () => {};
      super({
        write: (chunk: Uint8Array) => void hash.update(chunk),
        close: () => resolve(new Uint8Array(hash.digest()).buffer),
      });
      this.digest = new Promise((done) => {
        resolve = done;
      });
    }
  }
  Object.defineProperty(crypto, 'DigestStream', { value: DigestStream, configurable: true });
});

type UsageCall = { action: string; body: Record<string, unknown>; authorized: boolean };

function createEnv(
  options: {
    kv?: Record<string, string>;
    images?: boolean;
    check?: Record<string, unknown> | 'unavailable';
    failTransform?: { code?: number; message: string };
  } = {},
) {
  const kv = new Map(Object.entries(options.kv ?? {}));
  const usage: Array<UsageCall> = [];
  const transforms: Array<unknown> = [];
  const outputs: Array<unknown> = [];
  const inputs: Array<Uint8Array> = [];
  const transformer = {
    transform: vi.fn((transform: unknown) => {
      transforms.push(transform);
      return transformer;
    }),
    output: vi.fn(async (output: unknown) => {
      outputs.push(output);
      if (options.failTransform) {
        throw Object.assign(new Error(options.failTransform.message), {
          code: options.failTransform.code,
        });
      }
      return {
        image: () => new Response(OUTPUT).body,
        contentType: () => 'image/webp',
      };
    }),
  };
  const images = {
    input: vi.fn((stream: ReadableStream<Uint8Array>) => {
      void new Response(stream).arrayBuffer().then((bytes) => inputs.push(new Uint8Array(bytes)));
      return transformer;
    }),
    info: vi.fn(async () => ({ format: 'image/png', fileSize: 11, width: 1, height: 1 })),
  };
  const api = {
    fetch: vi.fn(async (url: string, init: RequestInit) => {
      const [, , projectId, action] = new URL(url).pathname.split('/').slice(1);
      const authorized = await verifyProxyInternalAuth(
        JWT_SECRET,
        'image-usage',
        projectId,
        new Headers(init.headers).get('x-void-proxy-internal') ?? '',
      );
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      usage.push({ action, body, authorized });
      if (action === 'commit') {
        return Response.json({ counted: true });
      }
      if (options.check === 'unavailable') {
        return new Response(null, { status: 503 });
      }
      return Response.json(options.check ?? { status: 'ok' });
    }),
  };
  const env = {
    ROUTING: { get: vi.fn(async (key: string) => kv.get(key) ?? null) },
    API: api,
    JWT_SECRET,
    ...(options.images === false ? {} : { IMAGES: images }),
  } as unknown as Env;
  return { env, usage, transforms, outputs, inputs, images };
}

async function run(
  env: Env,
  request: Partial<Parameters<typeof transformImage>[2]> = {},
): Promise<{ bytes?: Uint8Array; contentType?: string; error?: Error }> {
  const pending: Array<Promise<unknown>> = [];
  try {
    const result = await transformImage(env, (promise) => pending.push(promise), {
      projectId: PROJECT_ID,
      input: new Response(SOURCE).body,
      inputOptions: undefined,
      transforms: [{ width: 640, fit: 'scale-down' }],
      output: { format: 'image/webp', quality: 75 },
      ...request,
    });
    return {
      bytes: new Uint8Array(await new Response(result.image()).arrayBuffer()),
      contentType: result.contentType(),
    };
  } catch (error) {
    return { error: error as Error };
  } finally {
    await Promise.all(pending);
  }
}

async function fingerprint(
  bytes: Uint8Array,
  transforms: ReadonlyArray<Record<string, unknown>>,
): Promise<string> {
  return (await readImage(new Response(bytes).body, transforms)).fingerprint;
}

describe('image fingerprints', () => {
  it('cover the source bytes and transformation parameters only', async () => {
    const base = await fingerprint(SOURCE, [{ width: 640, fit: 'scale-down' }]);
    expect(base).toBe(
      createHash('sha256')
        .update('void-image-v1\n[{"fit":"scale-down","width":640}]\n')
        .update(SOURCE)
        .digest('hex'),
    );
    expect(await fingerprint(SOURCE, [{ fit: 'scale-down', width: 640 }])).toBe(base);
    expect(await fingerprint(SOURCE, [{ width: 828, fit: 'scale-down' }])).not.toBe(base);
    expect(
      await fingerprint(new Uint8Array([...SOURCE, 0]), [{ width: 640, fit: 'scale-down' }]),
    ).not.toBe(base);
  });
});

describe('Images transformations', () => {
  it('checks, transforms with the account binding and commits a new fingerprint', async () => {
    const { env, usage, transforms, outputs, inputs } = createEnv();

    const result = await run(env);

    expect(result.error).toBeUndefined();
    expect(result.bytes).toEqual(OUTPUT);
    expect(result.contentType).toBe('image/webp');
    expect(inputs).toEqual([SOURCE]);
    expect(transforms).toEqual([{ width: 640, fit: 'scale-down' }]);
    expect(outputs).toEqual([{ format: 'image/webp', quality: 75 }]);
    const expected = await fingerprint(SOURCE, [{ width: 640, fit: 'scale-down' }]);
    expect(usage).toEqual([
      { action: 'check', body: { fingerprint: expected }, authorized: true },
      { action: 'commit', body: { fingerprint: expected }, authorized: true },
    ]);
  });

  it('commits nothing for a fingerprint already counted this month', async () => {
    const { env, usage } = createEnv({ check: { status: 'counted' } });

    expect((await run(env)).bytes).toEqual(OUTPUT);
    expect(usage.map(({ action }) => action)).toEqual(['check']);
  });

  it.each([
    [
      'a new transformation over the plan limit',
      { check: { status: 'limited' } },
      IMAGES_LIMIT_MESSAGE,
    ],
    ['unavailable metering', { check: 'unavailable' as const }, 'metering is unavailable'],
    ['an invalid check answer', { check: { status: 'reserved' } }, 'metering is unavailable'],
  ])('refuses %s before calling Images', async (_name, options, message) => {
    const { env, usage, images } = createEnv(options);

    expect((await run(env)).error?.message).toContain(message);
    expect(images.input).not.toHaveBeenCalled();
    expect(usage.map(({ action }) => action)).toEqual(['check']);
  });

  it('commits nothing when Cloudflare Images fails', async () => {
    const { env, usage } = createEnv({ failTransform: { code: 9422, message: 'quota' } });

    expect((await run(env)).error?.message).toBe('Cloudflare Images error 9422: quota');
    expect(usage.map(({ action }) => action)).toEqual(['check']);
  });

  it.each([
    ['an invalid project identity', { projectId: 'other' }, 'no valid project identity'],
    ['non-object output options', { output: 'webp' }, 'output options'],
    ['a non-stream input', { input: 'not a stream' }, 'ReadableStream'],
    [
      'an input over 20 MB',
      {
        input: new ReadableStream({
          start(controller) {
            const chunk = new Uint8Array(1_000_000);
            for (let i = 0; i < 20; i++) {
              controller.enqueue(chunk);
            }
            controller.enqueue(new Uint8Array(1));
            controller.close();
          },
        }),
      },
      'must not exceed 20 MB',
    ],
  ])('refuses %s', async (_name, request, message) => {
    const { env, usage } = createEnv();
    expect((await run(env, request)).error?.message).toContain(message);
    expect(usage).toEqual([]);
  });

  it('refuses work while the platform is disabled or without the account binding', async () => {
    const disabled = createEnv({ kv: { [PLATFORM_DISABLED_KEY]: PLATFORM_DISABLED_VALUE } });
    Object.assign(disabled.env, { PLATFORM_INSTALLATION_ID: 'install' });
    expect((await run(disabled.env)).error?.message).toBe('Platform disabled');

    const missing = createEnv({ images: false });
    expect((await run(missing.env)).error?.message).toContain('does not enable Cloudflare Images');
    expect(missing.usage).toEqual([]);
  });
});

describe('Images entrypoint', () => {
  function entrypoint(env: Env) {
    const waitUntil = vi.fn((_promise: Promise<unknown>) => {});
    const target = new Images(
      { props: { projectId: PROJECT_ID }, waitUntil } as unknown as ExecutionContext,
      env,
    );
    return { target, waitUntil };
  }

  it('chains input, transform and output like the native binding', async () => {
    const { env, inputs, transforms } = createEnv();
    const { target, waitUntil } = entrypoint(env);

    const result = await target
      .input(new Response(SOURCE).body)
      .transform({ width: 640, fit: 'scale-down' })
      .output({ format: 'image/webp', quality: 75 });

    expect(new Uint8Array(await new Response(result.image()).arrayBuffer())).toEqual(OUTPUT);
    expect(await result.response().text()).toBe(new TextDecoder().decode(OUTPUT));
    expect(transforms).toEqual([{ width: 640, fit: 'scale-down' }]);
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    expect(inputs).toEqual([SOURCE]);
  });

  it('refuses overlays', () => {
    const { env } = createEnv();
    const { target } = entrypoint(env);

    expect(() => target.input(new Response(SOURCE).body).draw()).toThrow(IMAGES_DRAW_UNAVAILABLE);
  });

  it('answers info() without counting a transformation', async () => {
    const { env, usage, images } = createEnv();
    const { target } = entrypoint(env);

    expect(await target.info(new Response(SOURCE).body)).toMatchObject({ format: 'image/png' });
    expect(images.info).toHaveBeenCalledOnce();
    expect(usage).toEqual([]);
  });
});
