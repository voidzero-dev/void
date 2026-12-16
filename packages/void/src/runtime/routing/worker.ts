import {
  ACCESS_IDENTITY_BINDING,
  ACCESS_IDENTITY_HEADER_PREFIX,
  isAssertedVoidHeader,
  redirectToHttps,
  safeDecodePathname,
  stripAtVoidEdge,
  VoidHeader,
} from '@void/edge';
import type { ExecutionContext } from 'hono';
import { getPath } from 'hono/utils/url';
import type { AssetBinding } from '../env/bindings.ts';
import type { WaitUntilHost } from '../request-scope.ts';
import { createManifestLoader } from './assets.ts';
import type { ManifestLoader } from './assets.ts';
import { isVoidInternalPath } from './internal-path.ts';
import { withPrerender } from './prerender-context.ts';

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
    const encoded = path.includes('%');
    const decodedPath = encoded ? safeDecodePathname(path) : path;
    const fingerprinted = (!encoded || decodedPath !== path) && files?.has(decodedPath.slice(1));
    return applyAssetCachePolicy(request, asset, assetsDir, fingerprinted);
  };
}

/**
 * Fetch the static file for a request from the `ASSETS` binding. An upgrade request gets a 404
 * without reaching the binding: no file can accept it, and in `vite dev` the binding is a Node
 * handler that crashes Miniflare when it receives an upgrade.
 */
export async function fetchStaticAsset(assets: AssetBinding, request: Request): Promise<Response> {
  return request.headers.has('upgrade')
    ? new Response('Not Found', { status: 404 })
    : assets.fetch(request);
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
    const asset = await fetchStaticAsset(
      env.ASSETS,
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
  withRuntimeEnv: (
    env: RuntimeEnvironment,
    fn: () => Promise<Response>,
    host: WaitUntilHost,
  ) => Promise<Response>;
  filterBindings: (env: RuntimeEnvironment) => RuntimeEnvironment;
  validateEnv?: (env: RuntimeEnvironment) => Promise<void>;
  /** Native Cloudflare production builds redirect public HTTP requests to HTTPS. */
  alwaysUseHttps?: boolean;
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
    /** The Worker version id on a native deploy, else the build's id. */
    deploymentId: (env: RuntimeEnvironment) => string;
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

const ORIGINAL_URL = VoidHeader.OriginalUrl.name.toLowerCase();

/**
 * Deletes the asserted headers (`Void-*`, `X-Void-Original-URL`, …) a client sent that no Void
 * dispatch stripped (record 0103). `__VOID_ACCESS_IDENTITY` says how much dispatch strips:
 *
 * - absent (native Cloudflare, dev, Node, prerender): nothing, so every asserted header goes;
 * - `'1'` (an older dispatch): only `Void-Access-*` and `X-Void-Original-URL`, which it also
 *   sets, so those stay and the rest go;
 * - `'2'` or later: every asserted header, so nothing goes.
 */
export function stripUntrustedVoidHeaders(request: Request, env: Record<string, unknown>): Request {
  const binding = env[ACCESS_IDENTITY_BINDING];
  if (binding !== undefined && binding !== '1') {
    return request;
  }
  const forged = [...request.headers.keys()].filter(
    (name) =>
      isAssertedVoidHeader(name, 'request') &&
      !(
        binding === '1' &&
        (name.startsWith(ACCESS_IDENTITY_HEADER_PREFIX) || name === ORIGINAL_URL)
      ),
  );
  if (forged.length === 0) {
    return request;
  }
  const headers = new Headers(request.headers);
  for (const name of forged) {
    headers.delete(name);
  }
  return new Request(request, { headers });
}

/**
 * Deletes asserted response headers, such as the runtime's `X-Void-No-Match` signal to dispatch,
 * when no dispatch sits in front to read and strip them. Behind any platform the runtime leaves
 * them, because dispatch reads them first.
 */
export function stripAssertedResponseHeaders(
  response: Response,
  env: Record<string, unknown>,
): Response {
  if (
    env[ACCESS_IDENTITY_BINDING] !== undefined ||
    ![...response.headers.keys()].some((name) => isAssertedVoidHeader(name, 'response'))
  ) {
    return response;
  }
  // The response's own headers may be immutable, as on a `fetch()` or Cache API response.
  const stripped = new Response(response.body, response);
  stripAtVoidEdge(stripped.headers, 'response');
  return stripped;
}

export function createWorkerFetch(
  options: WorkerFetchOptions,
): (request: Request, env: RuntimeEnvironment, ctx: ExecutionContext) => Promise<Response> {
  const handle = async (
    request: Request,
    originalEnv: RuntimeEnvironment,
    ctx: ExecutionContext,
    prerender: boolean,
  ): Promise<Response> => {
    const url = new URL(request.url);
    // Only the build-time prerender runner skips env validation for discovery.
    const discovery =
      prerender && request.method === 'POST' && url.pathname === '/__void/prerender-paths';
    const staticNotFound =
      prerender && request.method === 'GET' && url.pathname === '/__void/static-not-found';
    if (options.validateEnv && !discovery && !staticNotFound) {
      await options.validateEnv(originalEnv);
    }
    const env =
      options.remoteEnv && originalEnv.__VOID_REMOTE === '1'
        ? options.remoteEnv(originalEnv)
        : originalEnv;
    if (options.isr) {
      env.__VOID_ISR_DEPLOYMENT_ID ??= options.isr.deploymentId(env);
      env.__VOID_ISR_HOST = url.hostname;
    }
    return options.withRawEnv(env, () =>
      options.withRuntimeEnv(
        env,
        async () => {
          if (options.emailReceipt && url.pathname === '/__void/email/receipt/v1') {
            return options.emailReceipt(request, env, ctx);
          }
          if (request.method === 'GET' && url.pathname === '/__void/ready') {
            const metadata = options.versionMetadataBinding
              ? (env[options.versionMetadataBinding] as { id?: unknown } | undefined)
              : undefined;
            return Response.json(
              {
                ready: true,
                ...(options.versionMetadataBinding ? { versionId: metadata?.id } : {}),
              },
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
        },
        ctx,
      ),
    );
  };
  // Deployed Workers never carry the runner's binding. Render code reads the
  // scope through `isPrerender()`, because user-facing `c.env` hides it.
  return async (request, env, ctx) => {
    request = stripUntrustedVoidHeaders(request, env);
    const response = await (env.__VOID_PRERENDER === '1'
      ? withPrerender(() => handle(request, env, ctx, true))
      : handle(request, env, ctx, false));
    return stripAssertedResponseHeaders(response, env);
  };
}
