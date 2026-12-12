import { describe, expect, it, vi } from 'vite-plus/test';
import { admitImages, runImageTransformation } from '../../src/images.ts';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '../../src/platform-lifecycle.ts';
import type { Env } from '../../src/types.ts';

const PROJECT_ID = 'proj_abc123def456';

function createEnv(options: { images?: boolean; disabled?: boolean } = {}) {
  const calls: Array<unknown> = [];
  const transformer = {
    transform: vi.fn((transform: unknown) => {
      calls.push(transform);
      return transformer;
    }),
    output: vi.fn(async (output: unknown) => ({ output })),
  };
  const images = { input: vi.fn(() => transformer) };
  const env = {
    ROUTING: {
      get: vi.fn(async (key: string) =>
        options.disabled && key === PLATFORM_DISABLED_KEY ? PLATFORM_DISABLED_VALUE : null,
      ),
    },
    PLATFORM_INSTALLATION_ID: 'installation',
    ...(options.images === false ? {} : { IMAGES: images }),
  } as unknown as Env;
  return { env, images, calls, transformer };
}

describe('Images admission', () => {
  it('applies transforms in order on the account binding', async () => {
    const { env, images, calls, transformer } = createEnv();
    const stream = new Response('image').body!;
    await runImageTransformation(env, PROJECT_ID, {
      stream,
      input: undefined,
      transforms: [{ width: 128 }, { rotate: 90 }],
      output: { format: 'image/webp' },
    });
    expect(images.input).toHaveBeenCalledWith(stream, undefined);
    expect(calls).toEqual([{ width: 128 }, { rotate: 90 }]);
    expect(transformer.output).toHaveBeenCalledWith({ format: 'image/webp' });
  });

  it.each([
    ['an installation without Images', { images: false }, 'does not enable Cloudflare Images'],
    ['a disabled platform', { disabled: true }, 'Platform disabled'],
  ])('refuses %s', async (_case, options, message) => {
    await expect(admitImages(createEnv(options).env, PROJECT_ID)).rejects.toThrow(message);
  });

  it.each([undefined, '', 'not-a-project'])('refuses the project identity %j', async (id) => {
    await expect(admitImages(createEnv().env, id)).rejects.toThrow('no valid project identity');
  });
});
