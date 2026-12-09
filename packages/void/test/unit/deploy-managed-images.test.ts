import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { log, resolveManagedImagesBinding } from '../../src/cli/deploy-helpers.ts';
import type { VoidConfig } from '../../src/config.ts';

const OPTIMIZER_WARNING =
  'This Void platform does not support image optimization yet, so Image serves original files. Ask its administrator to upgrade with `void platform upgrade`.';
const BINDING_WARNING =
  'This Void platform does not provide the Cloudflare Images binding yet, so env.IMAGES is undefined. Ask its administrator to upgrade with `void platform upgrade`.';

function platform(images: boolean) {
  return { supportsImages: vi.fn(async () => images) };
}

describe('resolveManagedImagesBinding', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks nothing of the platform when the app needs no Images binding', async () => {
    const client = platform(true);
    expect(
      await resolveManagedImagesBinding(client, {}, { usesImageOptimizer: false }, undefined),
    ).toBeUndefined();
    expect(client.supportsImages).not.toHaveBeenCalled();
  });

  it.each<[string, VoidConfig, string]>([
    ['the default name', {}, 'IMAGES'],
    ['inference.bindings.images', { inference: { bindings: { images: 'PHOTOS' } } }, 'PHOTOS'],
    ['cloudflare.images', { cloudflare: { images: { binding: 'MEDIA' } } }, 'MEDIA'],
  ])('binds %s when the platform supports Images', async (_name, config, binding) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(
      await resolveManagedImagesBinding(
        platform(true),
        config,
        { usesImageOptimizer: true, needsImages: true },
        undefined,
      ),
    ).toBe(binding);
    expect(warn).not.toHaveBeenCalled();
  });

  it('serves originals with a warning on a platform without Images', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(
      await resolveManagedImagesBinding(
        platform(false),
        {},
        { usesImageOptimizer: true, needsImages: true },
        undefined,
      ),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(OPTIMIZER_WARNING);
  });

  it.each<[string, VoidConfig, { name: string; class: 'a' | 'b' | 'c' } | undefined]>([
    ['an env.IMAGES read', {}, undefined],
    ['Image unoptimized', { image: { unoptimized: true } }, undefined],
    ['a framework app', {}, { name: 'vinext-app', class: 'a' }],
  ])('warns that env.IMAGES is undefined for %s', async (_name, config, detected) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(
      await resolveManagedImagesBinding(
        platform(false),
        config,
        { usesImageOptimizer: _name !== 'an env.IMAGES read', needsImages: true },
        detected,
      ),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(BINDING_WARNING);
  });
});
