import { redirectToHttps } from '@void/edge';
import type { ExecutionContext } from 'hono';
import { getPath } from 'hono/utils/url';
import type { AssetBinding } from '../env/bindings.ts';
import { createManifestLoader } from './assets.ts';
import type { ManifestLoader } from './assets.ts';
import { isVoidInternalPath } from './internal-path.ts';

// Native Void routing records intentional 404s before Hono wraps HEAD responses.
export const intentionalNotFoundRequests: WeakSet<Request> = new WeakSet();

export type { AssetBinding } from '../env/bindings.ts';
export type RuntimeEnvironment = Record<string, unknown> & { ASSETS?: AssetBinding };
export type AssetFallbackOptions = {
  assetsDir?: string;
  serveSpaFallback?: boolean;
  notFound?: 'none' | '404-page' | 'single-page-application';
};
interface AssetContentTypes {
  readonly [extension: string]: string | undefined;
}

const ASSET_CONTENT_TYPES: AssetContentTypes = {
  '.avif': 'image/avif',
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/** Apply native static policy before application middleware adds authored headers. */
export function applyAssetCachePolicy(
  request: Request,
  asset: Response,
  assetsDir = 'assets',
  fingerprinted = false,
): Response {
  if (!['GET', 'HEAD'].includes(request.method) || ![200, 206, 304].includes(asset.status)) {
    return asset;
  }
  const pathname = new URL(request.url).pathname;
  const filename = pathname.slice(pathname.lastIndexOf('/') + 1);
  const extension = filename.slice(filename.lastIndexOf('.')).toLowerCase();
  const headers = new Headers(asset.headers);
  if (!headers.has('Content-Type') && ASSET_CONTENT_TYPES[extension]) {
    headers.set('Content-Type', ASSET_CONTENT_TYPES[extension]);
  }
  const policy = headers.get('Cache-Control');
  const directives = (policy ?? '')
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .sort();
  const providerDefault = directives.join(',') === 'max-age=0,must-revalidate,public';
  const hashed =
    fingerprinted &&
    pathname.startsWith('/' + assetsDir.replaceAll(/^\/+|\/+$/g, '') + '/') &&
    extension !== '.html' &&
    !(headers.get('Content-Type') ?? '').toLowerCase().includes('text/html');
  if (!headers.has('Set-Cookie') && hashed && (!policy || providerDefault)) {
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (!policy) {
    headers.set('Cache-Control', 'no-store');
  }
  // Cache API and fetch responses can have immutable headers. Preserve the
  // original response and change only this application-owned wrapper.
  return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
}

/** Public filenames are never evidence of a content fingerprint. */
export function createAssetCachePolicy(
  assetsDir?: string,
  loadManifest: ManifestLoader = createManifestLoader(),
): (request: Request, env: RuntimeEnvironment, asset: Response) => Promise<Response> {
  let files: Set<string> | undefined;
  return async (request, env, asset) => {
    const path = new URL(request.url).pathname;
    if (
      !['GET', 'HEAD'].includes(request.method) ||
      ![200, 206, 304].includes(asset.status) ||
      !path.startsWith('/' + (assetsDir ?? 'assets').replaceAll(/^\/+|\/+$/g, '') + '/')
    ) {
      return applyAssetCachePolicy(request, asset, assetsDir);
    }
    if (!files) {
      // Keep the lookup scoped to this request. A miss uses the conservative policy
      // until a request successfully loads the manifest.
      const manifest = await loadManifest(request, env).catch(() => null);
      if (manifest) {
        files ??= new Set(
          Object.values(manifest).flatMap((entry) =>
            Array.isArray(entry?.immutableFiles) ? entry.immutableFiles : [],
          ),
        );
      }
    }
    return applyAssetCachePolicy(request, asset, assetsDir, files?.has(path.slice(1)));
  };
}

export function createAssetFallback(
  options: AssetFallbackOptions = {},
): (request: Request, env: RuntimeEnvironment, response: Response) => Promise<Response> {
  const cachePolicy = createAssetCachePolicy(options.assetsDir);
  return async (request, env, response) => {
    if (
      response.status !== 404 ||
      intentionalNotFoundRequests.has(request) ||
      !env.ASSETS ||
      (request.method !== 'GET' && request.method !== 'HEAD')
    ) {
      return response;
    }
    const asset = await env.ASSETS.fetch(
      new Request(request.url, { method: request.method, headers: request.headers }),
    );
    if (asset.status !== 404) {
      return cachePolicy(request, env, asset);
    }
    const accept = request.headers.get('accept') ?? '';
    if (options.serveSpaFallback && accept.includes('text/html')) {
      const url = new URL('/index.html', request.url);
      const index = await env.ASSETS.fetch(new Request(url, { method: request.method }));
      if (index.status === 200) {
        const res = new Response(index.body, { status: 200, headers: index.headers });
        res.headers.set('Cache-Control', 'no-store');
        res.headers.set('Content-Type', 'text/html; charset=utf-8');
        return res;
      }
    } else if (
      !options.serveSpaFallback &&
      options.notFound === '404-page' &&
      accept.includes('text/html') &&
      (asset.headers.get('content-type') ?? '').includes('text/html')
    ) {
      const res = new Response(asset.body, asset);
      res.headers.set('Cache-Control', 'no-store');
      return res;
    }
    return response;
  };
}

/** Hide platform capabilities without copying bindings or changing application bindings. */
export function filterInternalBindings<E extends Record<string, unknown>>(
  env: E,
  prefixes: Array<string>,
  exactNames: Array<string> = [],
): E {
  const hidden = (key: string | symbol): boolean =>
    typeof key === 'string' &&
    (prefixes.some((prefix) => key.startsWith(prefix)) || exactNames.includes(key));
  return new Proxy(env, {
    get: (target, prop, receiver) =>
      // oxlint-disable-next-line quality/no-reflect-get -- Forward the receiver for user binding getters.
      hidden(prop) ? undefined : Reflect.get(target, prop, receiver),
    has: (target, prop) => !hidden(prop) && Reflect.has(target, prop),
    ownKeys: (target) => Reflect.ownKeys(target).filter((key) => !hidden(key)),
    getOwnPropertyDescriptor: (target, prop) =>
      hidden(prop) ? undefined : Reflect.getOwnPropertyDescriptor(target, prop),
  });
}

/** A Secrets Store binding: `get()` resolves to the value of the secret. */
function isSecretBinding(value: unknown): value is { get: () => Promise<string> } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { get?: unknown }).get === 'function'
  );
}

/**
 * For a Worker that standalone workerd serves (`target: "workerd"`). There, a server env value
 * reaches the Worker as a Secrets Store binding: an object whose `get()` reads an environment
 * variable of the workerd process, where Cloudflare puts the value itself in `env`. The returned
 * function replaces the binding of each key in `keys` with its value, and removes a key whose
 * variable is not set, so the app reads from `env` what it reads on Cloudflare.
 *
 * `get()` cannot run while the Worker's modules load, so every entry point awaits this function
 * before it validates `env` or runs app code. workerd passes one `env` object to every request
 * and Durable Object, so only the first calls find a binding to replace.
 */
export function createServerEnvLoader(
  keys: ReadonlyArray<string>,
): (env: RuntimeEnvironment) => Promise<void> {
  return async (env) => {
    await Promise.all(
      keys.map(async (key) => {
        const binding = env[key];
        if (!isSecretBinding(binding)) {
          return;
        }
        // `get()` rejects when the variable of the secret is not set.
        const value = await binding.get().catch(() => undefined);
        if (env[key] !== binding) {
          // A concurrent call replaced the binding first.
          return;
        }
        if (value === undefined) {
          delete env[key];
        } else {
          env[key] = value;
        }
      }),
    );
  };
}

type DurableObjectGate = {
  blockConcurrencyWhile: (callback: () => Promise<void>) => Promise<void>;
};
type DurableObjectClass = new (state: DurableObjectGate, env: RuntimeEnvironment) => object;

/**
 * A Durable Object can run before any request, for an alarm or after a restart. The returned
 * class loads the server env values before `Base` handles an event and before a
 * `blockConcurrencyWhile` callback that `Base` starts in its constructor, since workerd runs
 * those callbacks in order. Code in the constructor itself still runs first.
 */
export function loadServerEnvFirst(
  Base: DurableObjectClass,
  loadServerEnv: (env: RuntimeEnvironment) => Promise<void>,
): DurableObjectClass {
  const Loaded = class extends Base {
    constructor(state: DurableObjectGate, env: RuntimeEnvironment) {
      void state.blockConcurrencyWhile(() => loadServerEnv(env));
      super(state, env);
    }
  };
  // The class keeps its name in logs and in the debugger.
  Object.defineProperty(Loaded, 'name', { value: Base.name });
  return Loaded;
}

/**
 * For a Worker that standalone workerd serves (`target: "workerd"`). workerd listens on plain
 * HTTP and gives the Worker an `http:` URL, also behind a proxy that serves HTTPS. Such a proxy
 * names the scheme of its client in `X-Forwarded-Proto`. Returns the request with that scheme in
 * its URL: the first value of the header, when it is `http` or `https`.
 *
 * The dev server reads the header in the same way (the Cloudflare plugin and Miniflare), and
 * Cloudflare gives a Worker the scheme of the client. Without this, `routing.alwaysUseHttps`
 * redirects every request behind such a proxy to itself, and a redirect that Void writes from
 * the URL of the request leaves HTTPS.
 */
export function withForwardedProto(request: Request): Request {
  const scheme = request.headers.get('X-Forwarded-Proto')?.split(',')[0].trim().toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    return request;
  }
  const url = new URL(request.url);
  if (url.protocol === `${scheme}:`) {
    return request;
  }
  url.protocol = `${scheme}:`;
  return new Request(url.toString(), request);
}

export type WorkerFetchOptions = {
  app: {
    fetch: (
      request: Request,
      env: RuntimeEnvironment,
      context: ExecutionContext,
    ) => Response | Promise<Response>;
  };
  assets: ReturnType<typeof createAssetFallback>;
  withRawEnv: (env: RuntimeEnvironment, fn: () => Promise<Response>) => Promise<Response>;
  withRuntimeEnv: (env: RuntimeEnvironment, fn: () => Promise<Response>) => Promise<Response>;
  filterBindings: (env: RuntimeEnvironment) => RuntimeEnvironment;
  validateEnv?: (env: RuntimeEnvironment) => Promise<void>;
  /** Native Cloudflare production builds redirect public HTTP requests to HTTPS. */
  alwaysUseHttps?: boolean;
  /** Take the scheme of each request from `X-Forwarded-Proto` (`withForwardedProto`). */
  forwardedProto?: boolean;
  /** Authored/generated version metadata binding used to prove the served native version. */
  versionMetadataBinding?: string;
  remoteEnv?: (env: RuntimeEnvironment) => RuntimeEnvironment;
  internalRoute: (request: Request, pathname: string) => Promise<Response | null>;
  collectPrerenderPaths: (
    request: Request,
    env: RuntimeEnvironment,
    ctx: ExecutionContext,
  ) => Promise<Array<string>>;
  staticNotFound?: (request: Request, env: RuntimeEnvironment) => Promise<Response>;
  emailReceipt?: (
    request: Request,
    env: RuntimeEnvironment,
    ctx: ExecutionContext,
  ) => Promise<Response>;
  isr?: {
    deploymentId: string;
    handle: (
      request: Request,
      env: RuntimeEnvironment,
      ctx: ExecutionContext,
      render: (request: Request) => Promise<Response>,
    ) => Promise<Response | null>;
  };
};
/**
 * Answer the prerender runner. A getPrerenderPaths() error is returned in the
 * body so the build can show which page and entry to fix, not only HTTP 500.
 */
export async function prerenderPathsResponse(
  collect: () => Promise<Array<string>>,
): Promise<Response> {
  try {
    return Response.json({ paths: await collect() });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}

export function createWorkerFetch(
  options: WorkerFetchOptions,
): (request: Request, env: RuntimeEnvironment, ctx: ExecutionContext) => Promise<Response> {
  return async (incoming, originalEnv, ctx) => {
    const request = options.forwardedProto ? withForwardedProto(incoming) : incoming;
    const url = new URL(request.url);
    // Only the build-time prerender runner skips env validation for discovery.
    const discovery =
      request.method === 'POST' &&
      url.pathname === '/__void/prerender-paths' &&
      originalEnv.__VOID_PRERENDER === '1';
    const staticNotFound =
      request.method === 'GET' &&
      url.pathname === '/__void/static-not-found' &&
      originalEnv.__VOID_PRERENDER === '1';
    if (options.validateEnv && !discovery && !staticNotFound) {
      await options.validateEnv(originalEnv);
    }
    const env =
      options.remoteEnv && originalEnv.__VOID_REMOTE === '1'
        ? options.remoteEnv(originalEnv)
        : originalEnv;
    if (options.isr) {
      env.__VOID_ISR_DEPLOYMENT_ID ??= options.isr.deploymentId;
      env.__VOID_ISR_HOST = url.hostname;
    }
    return options.withRawEnv(env, () =>
      options.withRuntimeEnv(env, async () => {
        if (options.emailReceipt && url.pathname === '/__void/email/receipt/v1') {
          return options.emailReceipt(request, env, ctx);
        }
        if (request.method === 'GET' && url.pathname === '/__void/ready') {
          const metadata = options.versionMetadataBinding
            ? (env[options.versionMetadataBinding] as { id?: unknown } | undefined)
            : undefined;
          return Response.json(
            { ready: true, ...(options.versionMetadataBinding ? { versionId: metadata?.id } : {}) },
            options.versionMetadataBinding
              ? { headers: { 'cache-control': 'no-store' } }
              : undefined,
          );
        }
        if (staticNotFound) {
          return options.staticNotFound
            ? options.staticNotFound(request, env)
            : new Response(null, { status: 204 });
        }
        if (discovery) {
          return prerenderPathsResponse(() => options.collectPrerenderPaths(request, env, ctx));
        }
        if (isVoidInternalPath(getPath(request))) {
          const internal = await options.internalRoute(request, url.pathname);
          if (internal) {
            return internal;
          }
        }
        // After the Void endpoints that tools and the platform call above, and
        // before ISR, so a cached page is never served over HTTP. The
        // build-time prerender runner fetches localhost, which is never redirected.
        if (options.alwaysUseHttps) {
          const redirect = redirectToHttps(request);
          if (redirect) {
            return redirect;
          }
        }
        const userEnv = options.filterBindings(env);
        const render = async (req: Request): Promise<Response> =>
          options.assets(req, env, await options.app.fetch(req, userEnv, ctx));
        if (
          options.isr &&
          env.ISR_CACHE &&
          request.headers.get('upgrade')?.toLowerCase() !== 'websocket'
        ) {
          const cached = await options.isr.handle(request, env, ctx, render);
          if (cached) {
            return cached;
          }
        }
        return render(request);
      }),
    );
  };
}
