import { defaultClientImageConfig } from '../packages/void/src/runtime/image/optimize/client-config.ts';
import { IMAGE_REGISTRY_KEY } from '../packages/void/src/runtime/image/optimize/config.ts';
import type { ClientImageConfig } from '../packages/void/src/runtime/image/optimize/config.ts';
import type { ImageElementLike } from '../packages/void/src/runtime/image/optimize/loading.ts';
import type { ImageConfigRegistration } from '../packages/void/src/runtime/image/optimize/registry.ts';

/**
 * Set or clear what the Void plugin registers for `void/image`. The registry
 * lives on `globalThis` under a `Symbol.for` key, so this reaches the source
 * modules and the built `void/image` the adapters import alike.
 */
export function setImageRegistration(registration: ImageConfigRegistration | undefined): void {
  const store = globalThis as Record<PropertyKey, unknown>;
  if (registration) {
    store[IMAGE_REGISTRY_KEY] = registration;
  } else {
    delete store[IMAGE_REGISTRY_KEY];
  }
}

/** Register the default client config with `overrides`; `allSizes` follows the given sizes. */
export function registerImageConfig(
  overrides: Partial<ClientImageConfig> = {},
  loader?: ImageConfigRegistration['loader'],
): ClientImageConfig {
  const config = { ...defaultClientImageConfig(), ...overrides };
  if (!overrides.allSizes) {
    config.allSizes = [...config.deviceSizes, ...config.imageSizes].sort((a, b) => a - b);
  }
  setImageRegistration({ config, loader });
  return config;
}

export type FakeImageElement = ImageElementLike & {
  src: string;
  complete: boolean;
  attributes: Record<string, string>;
};

/** A connected, decoded `<img>` with the attributes `handleImageLoading` reads. */
export function fakeImageElement(overrides: Partial<FakeImageElement> = {}): FakeImageElement {
  const attributes: Record<string, string> = { width: '10', height: '10', ...overrides.attributes };
  return {
    src: 'http://localhost/_void/image?url=%2Fa.png&w=32&q=75',
    isConnected: true,
    parentElement: {},
    width: 10,
    height: 10,
    complete: true,
    decode: () => Promise.resolve(),
    getAttribute: (name: string) => attributes[name] ?? null,
    ...overrides,
    attributes,
  };
}

/** Wait for `handleImageLoading`'s `decode()` promise chain. */
export function flushImageLoading(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}
