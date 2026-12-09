import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context, ExecutionContext } from 'hono';
import { getRawRuntimeEnv } from '../env/raw.ts';
import type { RuntimeEnv } from '../env/raw.ts';
import type { ResolvedImageConfig } from '../image/optimize/config.ts';
import { handleImageRequest } from '../image/optimize/optimizer/handler.ts';
import type { ImageCacheLike, ImagesBindingLike } from '../image/optimize/optimizer/handler.ts';
import { collectImmutableFiles, createManifestLoader } from './assets.ts';
import type { ManifestLoader } from './assets.ts';
import { markRouteHandler } from './pages.ts';
import type { RuntimeEnvironment } from './worker.ts';

export type ImageHandlerOptions = {
  /** The resolved `images` configuration, baked into the generated route table. */
  config: ResolvedImageConfig;
  /** Vite `build.assetsDir`. Only files below it can be fingerprinted build assets. */
  assetsDir?: string;
  /**
   * Content digests of deployed image files, keyed by URL path. A listed file
   * is cached by its content, so its cached images outlive deployments until
   * the file changes. The build supplies them, with `immutableFiles`, through
   * the image facts module.
   */
  digests?: Readonly<Record<string, string>>;
  /**
   * Fingerprinted client files (no leading `/`). Defaults to every
   * `immutableFiles` entry of the client manifest the asset cache policy reads.
   */
  immutableFiles?: Iterable<string>;
  /** Client manifest loader; tests replace it. */
  loadManifest?: ManifestLoader;
  /**
   * Cache API cache to open instead of `caches.default`. Managed builds set it:
   * Workers for Platforms disables `caches.default` for tenant Workers and gives
   * each Worker its own named caches.
   */
  cacheName?: string;
};

/** The generated Hono app, which local source requests run through. */
export type ImageSourceApp = {
  fetch: (
    request: Request,
    env: RuntimeEnvironment,
    context?: ExecutionContext,
  ) => Response | Promise<Response>;
};

const DEFAULT_IMAGES_BINDING = 'IMAGES';
const RECURSIVE = '"url" parameter cannot be recursive';

/**
 * Set while a local source request runs through the app. A rewrite of that
 * request back to the endpoint answers `400` instead of recursing.
 */
const loadingSource = new AsyncLocalStorage<true>();

function rawEnv(): RuntimeEnv | undefined {
  try {
    return getRawRuntimeEnv();
  } catch {
    // Node targets run without a request env scope.
    return undefined;
  }
}

type CacheStorageLike = {
  default?: ImageCacheLike;
  open?: (name: string) => Promise<ImageCacheLike>;
};

function cacheStorage(): CacheStorageLike | undefined {
  try {
    // The DOM lib that the pages client modules reference declares
    // CacheStorage without `.default`, shadowing the Workers type here.
    return (globalThis as { caches?: CacheStorageLike }).caches;
  } catch {
    return undefined;
  }
}

/** `caches.default`, when this runtime has the Workers Cache API. */
function defaultCache(): ImageCacheLike | undefined {
  try {
    const cache = cacheStorage()?.default;
    return cache && typeof cache.match === 'function' && typeof cache.put === 'function'
      ? cache
      : undefined;
  } catch {
    return undefined;
  }
}

/** A named cache, opened on first use in a request. Failures are misses, as for `caches.default`. */
function namedCache(name: string): ImageCacheLike | undefined {
  const storage = cacheStorage();
  const openCache = storage?.open;
  if (typeof openCache !== 'function') {
    return undefined;
  }
  let opened: Promise<ImageCacheLike> | undefined;
  const open = () => (opened ??= openCache.call(storage, name));
  return {
    match: async (request) => (await open()).match(request),
    put: async (request, response) => (await open()).put(request, response),
  };
}

function executionContext(c: Context): ExecutionContext | undefined {
  try {
    // Hono throws when the runtime passed no execution context (Node targets).
    const ctx = c.executionCtx as { waitUntil?: unknown } | undefined;
    return ctx && typeof ctx.waitUntil === 'function' ? (ctx as ExecutionContext) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `/_void/image` route handler. Generated route tables mount it only when
 * the app uses `Image` with the default loader. The Images binding is
 * `env.IMAGES`, or the custom name the build stamps into
 * `__VOID_IMAGES_BINDING`; without a binding, images are served unchanged.
 * Development skips the response cache and fingerprint lookups.
 *
 * With `app`, a local source is requested from the app with no headers, as
 * the Worker would serve it to a client without cookies: path-scoped
 * middleware applies to it (as Next.js runs `/_next/image` sources through
 * its router), and a route miss falls back to `env.ASSETS`. Without `app`,
 * local sources are read from `env.ASSETS` directly.
 *
 * The handler is marked as the route that answers its path, so a catch-all
 * page registered after it is not taken for the endpoint of an image request.
 */
export function createImageHandler(
  options: ImageHandlerOptions,
  app?: ImageSourceApp,
): (c: Context) => Promise<Response> {
  const { config } = options;
  const assetsPrefix = '/' + (options.assetsDir ?? 'assets').replaceAll(/^\/+|\/+$/g, '') + '/';
  const loadManifest = options.loadManifest ?? createManifestLoader();
  const digests = options.digests ?? {};
  let immutableFiles: Set<string> | undefined = options.immutableFiles
    ? new Set(options.immutableFiles)
    : undefined;
  return markRouteHandler(async (c: Context) => {
    if (loadingSource.getStore()) {
      return new Response(RECURSIVE, { status: 400 });
    }
    const env = (c.env ?? {}) as RuntimeEnvironment;
    const raw = rawEnv();
    const bindingName =
      typeof raw?.__VOID_IMAGES_BINDING === 'string'
        ? raw.__VOID_IMAGES_BINDING
        : DEFAULT_IMAGES_BINDING;
    const binding = (env[bindingName] ?? raw?.[bindingName]) as
      | Partial<ImagesBindingLike>
      | undefined;
    const ctx = executionContext(c);
    const request = c.req.raw;
    return handleImageRequest(request, {
      config,
      assets: env.ASSETS,
      binding:
        binding && typeof binding.input === 'function' ? (binding as ImagesBindingLike) : undefined,
      bindingName,
      fetchLocal: app
        ? (source) =>
            loadingSource.run(true, async () =>
              ctx ? app.fetch(source, env, ctx) : app.fetch(source, env),
            )
        : undefined,
      cache: config.dev
        ? undefined
        : options.cacheName
          ? namedCache(options.cacheName)
          : defaultCache(),
      waitUntil: ctx ? (promise) => ctx.waitUntil(promise) : undefined,
      isImmutable: config.dev
        ? undefined
        : async (pathname) => {
            if (!pathname.startsWith(assetsPrefix)) {
              return false;
            }
            if (!immutableFiles) {
              // Same proof as the static asset cache policy: optional metadata
              // that fails to load only means no image is treated as immutable
              // for this request; the next request loads it again.
              const manifest = await loadManifest(request, env).catch(() => null);
              if (!manifest) {
                return false;
              }
              immutableFiles ??= collectImmutableFiles(manifest);
            }
            const path = pathname.slice(1);
            if (immutableFiles.has(path)) {
              return true;
            }
            try {
              return immutableFiles.has(decodeURIComponent(path));
            } catch {
              return false;
            }
          },
      sourceDigest: (pathname) => {
        if (Object.hasOwn(digests, pathname)) {
          return digests[pathname];
        }
        try {
          const decoded = decodeURIComponent(pathname);
          return Object.hasOwn(digests, decoded) ? digests[decoded] : undefined;
        } catch {
          return undefined;
        }
      },
    });
  });
}
