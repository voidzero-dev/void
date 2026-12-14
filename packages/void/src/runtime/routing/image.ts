import type { ExecutionContext } from 'hono';
import type { ResolvedImageConfig } from '../image/optimize/config.ts';
import { handleImageRequest } from '../image/optimize/optimizer/handler.ts';
import type { ImageCacheLike, ImagesBindingLike } from '../image/optimize/optimizer/handler.ts';
import type { LocalImageLoader } from '../image/optimize/optimizer/upstream.ts';
import type { RuntimeEnvironment } from './worker.ts';

export type ImageEndpointOptions = {
  /** The resolved `image` configuration, baked into the generated Worker entry. */
  config: ResolvedImageConfig;
  /** Content digests of the `public/` image files, keyed by URL path. Builds only. */
  digests?: Readonly<Record<string, string>>;
  /**
   * Cache API cache to open instead of `caches.default`. Managed builds set it:
   * Workers for Platforms disables `caches.default` for tenant Workers and gives
   * each Worker its own named caches.
   */
  cacheName?: string;
};

export type ImageEndpoint = {
  path: string;
  handle: (
    request: Request,
    env: RuntimeEnvironment,
    ctx: ExecutionContext,
    loadLocal: LocalImageLoader,
  ) => Promise<Response>;
};

const DEFAULT_IMAGES_BINDING = 'IMAGES';

/** `caches.default` or a named cache. Any Cache API failure is a miss. */
function openCache(name: string | undefined): ImageCacheLike | undefined {
  // The DOM lib that the pages client modules reference declares
  // CacheStorage without `.default`, shadowing the Workers type here.
  const storage = (globalThis as { caches?: { default?: ImageCacheLike; open?: unknown } }).caches;
  if (!name) {
    return storage?.default;
  }
  if (typeof storage?.open !== 'function') {
    return undefined;
  }
  const open = storage.open as (name: string) => Promise<ImageCacheLike>;
  let opened: Promise<ImageCacheLike> | undefined;
  const cache = () => (opened ??= open.call(storage, name));
  return {
    match: async (request) => (await cache()).match(request),
    put: async (request, response) => (await cache()).put(request, response),
  };
}

/**
 * The `/_void/image` endpoint. The Worker entry answers its path before ISR
 * and the application, and loads local sources the way it serves them to a
 * client without cookies, so source-path middleware applies. The Images
 * binding is `env.IMAGES`, or the name the build stamps into
 * `__VOID_IMAGES_BINDING`; without a binding, images are served unchanged.
 */
export function createImageEndpoint(options: ImageEndpointOptions): ImageEndpoint {
  const { config } = options;
  return {
    path: config.path,
    handle: (request, env, ctx, loadLocal) => {
      const bindingName =
        typeof env.__VOID_IMAGES_BINDING === 'string'
          ? env.__VOID_IMAGES_BINDING
          : DEFAULT_IMAGES_BINDING;
      const binding = env[bindingName] as Partial<ImagesBindingLike> | undefined;
      return handleImageRequest(request, {
        config,
        loadLocal,
        binding: typeof binding?.input === 'function' ? (binding as ImagesBindingLike) : undefined,
        bindingName,
        cache: config.dev ? undefined : openCache(options.cacheName),
        waitUntil: (promise) => ctx.waitUntil(promise),
        digests: options.digests,
      });
    },
  };
}
