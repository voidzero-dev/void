import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '@void/platform';
import { USAGE_SIGNING_KEY_KV_KEY, verifyUsageEnvelope } from '@voidcloud/api/usage-auth';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  admitImages,
  IMAGES_USAGE_LIMIT_MESSAGE,
  runImageTransformation,
} from '../../src/images.ts';
import { usageBlockKey } from '../../src/metered.ts';
import type { Env } from '../../src/types.ts';

const PROJECT_ID = 'proj_abc123def456';
const SIGNING_KEY = 'usage-signing-key';

function createEnv(
  options: {
    images?: boolean;
    bound?: boolean;
    disabled?: boolean;
    kv?: Record<string, string>;
  } = {},
) {
  const calls: Array<unknown> = [];
  const transformer = {
    transform: vi.fn((transform: unknown) => {
      calls.push(transform);
      return transformer;
    }),
    output: vi.fn(async (output: unknown) => ({ output })),
  };
  const images = { input: vi.fn(() => transformer) };
  const kv = new Map(
    Object.entries({
      [USAGE_SIGNING_KEY_KV_KEY]: SIGNING_KEY,
      ...(options.disabled ? { [PLATFORM_DISABLED_KEY]: PLATFORM_DISABLED_VALUE } : {}),
      ...options.kv,
    }),
  );
  const send = vi.fn(async (_message: unknown) => {});
  const env = {
    ROUTING: { get: vi.fn(async (key: string) => kv.get(key) || null) },
    USAGE_QUEUE: { send },
    PLATFORM_INSTALLATION_ID: 'installation',
    PLATFORM_CAPABILITIES: JSON.stringify({ images: options.images !== false }),
    PLATFORM_DISPLAY_NAME: 'Example',
    ...(options.bound === false ? {} : { IMAGES: images }),
  } as unknown as Env;
  return { env, images, calls, transformer, send };
}

function transformation() {
  return {
    stream: new Response('image').body!,
    input: undefined,
    transforms: [{ width: 128 }, { rotate: 90 as const }],
    output: { format: 'image/webp' as const },
  };
}

async function run(env: Env) {
  const pending: Array<Promise<unknown>> = [];
  const result = await runImageTransformation(
    env,
    (promise) => pending.push(promise),
    PROJECT_ID,
    transformation(),
  );
  await Promise.all(pending);
  return result;
}

describe('Images admission', () => {
  it('applies transforms in order on the account binding', async () => {
    const { env, images, calls, transformer } = createEnv();
    await run(env);
    expect(images.input).toHaveBeenCalledWith(expect.any(ReadableStream), undefined);
    expect(calls).toEqual([{ width: 128 }, { rotate: 90 }]);
    expect(transformer.output).toHaveBeenCalledWith({ format: 'image/webp' });
  });

  it.each([
    [
      'a platform where Images are off, which still has the binding',
      { images: false },
      'Images are off on Example. A platform administrator can turn them on with `void platform feature images on`.',
    ],
    [
      'a platform from before the binding was always there',
      { bound: false },
      'the platform needs an upgrade',
    ],
    ['a disabled platform', { disabled: true }, 'Platform disabled'],
  ])('refuses %s', async (_case, options, message) => {
    await expect(admitImages(createEnv(options).env, PROJECT_ID)).rejects.toThrow(message);
  });

  it('links to the page that turns Images on', async () => {
    const env = {
      ...createEnv({ images: false }).env,
      PLATFORM_FEATURES_URL: 'https://api.example.app/admin/features',
    };
    await expect(admitImages(env, PROJECT_ID)).rejects.toThrow(
      'Images are off on Example. A platform administrator can turn them on: https://api.example.app/admin/features',
    );
  });

  it.each([undefined, '', 'not-a-project'])('refuses the project identity %j', async (id) => {
    await expect(admitImages(createEnv().env, id)).rejects.toThrow('no valid project identity');
  });
});

describe('Images metering', () => {
  it('reports each image without adding a request or bytes to the project', async () => {
    const writeDataPoint = vi.fn();
    await run({ ...createEnv().env, ANALYTICS: { writeDataPoint } });
    expect(writeDataPoint.mock.calls).toEqual([
      [
        {
          indexes: [PROJECT_ID],
          blobs: [PROJECT_ID, 'images', '', '200', '', ''],
          doubles: [0, 0, 0, 0],
        },
      ],
    ]);
  });

  it('bills each transformation with a signed proxy-images event', async () => {
    const { env, send } = createEnv();
    await run(env);
    await run(env);
    expect(send).toHaveBeenCalledTimes(2);
    const events = await Promise.all(
      send.mock.calls.map(async ([message]) => {
        const envelope = await verifyUsageEnvelope<Record<string, unknown>>(message, SIGNING_KEY);
        expect(envelope?.source).toBe('proxy-images');
        return envelope?.event;
      }),
    );
    expect(events[0]).toMatchObject({ projectId: PROJECT_ID, requests: 0, responseBytes: 0 });
    expect(events[0]?.imagesCallId).toEqual(expect.any(String));
    expect(events[0]?.imagesCallId).not.toBe(events[1]?.imagesCallId);
  });

  it('refuses a project over its monthly limit without transforming', async () => {
    const { env, images, send } = createEnv({ kv: { [usageBlockKey('images', PROJECT_ID)]: '1' } });
    await expect(run(env)).rejects.toThrow(IMAGES_USAGE_LIMIT_MESSAGE);
    expect(images.input).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('fails closed when usage cannot be signed', async () => {
    const { env, images } = createEnv({ kv: { [USAGE_SIGNING_KEY_KV_KEY]: '' } });
    await expect(run(env)).rejects.toThrow('Usage metering is not initialized');
    expect(images.input).not.toHaveBeenCalled();
  });

  it('does not bill a transformation that fails, and keeps its Images error code', async () => {
    const { env, transformer, send } = createEnv();
    transformer.output.mockRejectedValueOnce(
      Object.assign(new Error('Input is not an image'), { code: 9412 }),
    );
    await expect(run(env)).rejects.toThrow('Cloudflare Images error 9412: Input is not an image');
    expect(send).not.toHaveBeenCalled();
  });
});
