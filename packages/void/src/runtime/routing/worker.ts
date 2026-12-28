import {
  ACCESS_IDENTITY_BINDING,
  redirectToHttps,
  safeDecodePathname,
  VoidHeader,
} from '@void/edge';
import type { ExecutionContext } from 'hono';
import { getPath } from 'hono/utils/url';
import type { AppCallEntry, DevAppCallEntry } from '../app-call/entry.ts';
import type { AppCallScope } from '../app-call/state.ts';
import type { AssetBinding } from '../env/bindings.ts';
import type { WaitUntilHost } from '../request-scope.ts';
import { createManifestLoader } from './assets.ts';
import type { ManifestLoader } from './assets.ts';
import { isVoidInternalPath } from './internal-path.ts';
import { withPrerender } from './prerender-context.ts';
import {
  enterVoidRuntime,
  readDispatchOriginalUrl,
  recordRuntimeCredentials,
  stripUntrustedVoidResponseHeaders,
} from './void-header-boundary.ts';
import type { VoidRuntimeEntry } from './void-header-boundary.ts';

// Native Void routing records intentional 404s before Hono wraps HEAD responses.
export const intentionalNotFoundRequests: WeakSet<Request> = new WeakSet();
/**
 * Why an SPA behind dispatch answered 404. An `/api` route did (`api`), or no route matched: then a
 * fallback rule leads to the app's page (`page`) or to another path, which dispatch requests
 * (`dispatch`), or no rule applies or one already led here (`miss`).
 */
export const managedSpaNotFound: WeakMap<Request, 'api' | 'dispatch' | 'page' | 'miss'> =
  new WeakMap();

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
  '.json': 'application/json',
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

/** In SPA mode, the binding answers a path without a file with the page at `/`. */
async function isAppPage(
  asset: Response,
  request: Request,
  env: RuntimeEnvironment,
): Promise<boolean> {
  const page = await env.ASSETS?.fetch(
    new Request(new URL('/', request.url), { method: 'HEAD', headers: request.headers }),
  );
  return page?.headers.get('etag') === asset.headers.get('etag');
}

// These describe the app's own 404 body, not the page that replaces it.
const BODY_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'content-type',
  'etag',
  'last-modified',
  'transfer-encoding',
]);

/** Sends an HTML page in place of the app's 404, with the headers that rules and middleware set. */
function replaceNotFound(notFound: Response, page: Response): Response {
  const response = new Response(page.body, page);
  response.headers.set('Cache-Control', 'no-store');
  for (const [name, value] of notFound.headers) {
    if (name === 'set-cookie') {
      // A cookie from `public/_headers` can be on the page already.
      if (!page.headers.getSetCookie().includes(value)) {
        response.headers.append(name, value);
      }
    } else if (!BODY_HEADERS.has(name)) {
      response.headers.set(name, value);
    }
  }
  return response;
}

/**
 * Look for a static file when the app has answered 404. The file can have another path than the asked
 * one. `runApp` runs the app, without this lookup, so that middleware for the file's path decides too.
 */
export function createAssetFallback(
  options: AssetFallbackOptions = {},
): (
  request: Request,
  env: RuntimeEnvironment,
  response: Response,
  runApp?: (request: Request) => Response | Promise<Response>,
) => Promise<Response> {
  const cachePolicy = createAssetCachePolicy(options.assetsDir);
  return async (request, env, response, runApp) => {
    if (
      response.status !== 404 ||
      intentionalNotFoundRequests.has(request) ||
      !env.ASSETS ||
      (request.method !== 'GET' && request.method !== 'HEAD')
    ) {
      return response;
    }
    const { url, method, headers } = request;
    const asset = await fetchStaticAsset(env.ASSETS, new Request(url, { method, headers }));
    if (runApp && asset.redirected && asset.status !== 404) {
      // The binding followed a redirect, for example from `/admin.html` to `/admin`, so middleware
      // for that path decides too. A redirect back to the asked path would loop, so it doesn't count.
      const page = new Request(asset.url, request);
      const answer = await runApp(page);
      const missed = answer.status === 404 && !intentionalNotFoundRequests.has(page);
      // Pages sends a redirect for its client as a 200 with the redirect's status in a header.
      const status = Number(answer.headers.get(VoidHeader.PagesRedirect.name) ?? answer.status);
      const location = [301, 302, 303, 307, 308].includes(status) && answer.headers.get('location');
      if (location) {
        // Dispatch can rewrite the request before the Worker sees it. The browser still
        // resolves redirects against the original URL.
        const original =
          env[ACCESS_IDENTITY_BINDING] !== undefined ? readDispatchOriginalUrl(request) : null;
        const asked = original ?? new URL(url);
        const target = new URL(location, asset.url);
        if (target.origin !== asked.origin || target.pathname !== asked.pathname) {
          if (new URL(location, asked).href === target.href) {
            return answer;
          }
          const redirect = new Response(answer.body, answer);
          redirect.headers.set('Location', target.href);
          return redirect;
        }
      } else if (!missed) {
        return answer;
      }
    }
    const notFound = managedSpaNotFound.get(request);
    if (asset.status !== 404 && !(notFound === 'api' && (await isAppPage(asset, request, env)))) {
      return cachePolicy(request, env, asset);
    }
    if (notFound === 'api' || notFound === 'dispatch') {
      return response;
    }
    const servePage =
      notFound === 'page' ||
      (notFound === 'miss' && options.notFound === 'single-page-application');
    const accept = request.headers.get('accept') ?? '';
    if (servePage || (options.serveSpaFallback && accept.includes('text/html'))) {
      const url = new URL('/index.html', request.url);
      const index = await env.ASSETS.fetch(new Request(url, { method: request.method }));
      if (index.status === 200) {
        const res = replaceNotFound(response, index);
        res.headers.set('Content-Type', 'text/html; charset=utf-8');
        return res;
      }
    } else if (
      !options.serveSpaFallback &&
      options.notFound === '404-page' &&
      accept.includes('text/html') &&
      (asset.headers.get('content-type') ?? '').includes('text/html')
    ) {
      return replaceNotFound(response, asset);
    }
    return response;
  };
}

/** Hide platform capabilities without copying bindings or changing application bindings. */
function filterInternalBindings<E extends RuntimeEnvironment>(
  env: E,
  hidden: (key: string | symbol) => boolean,
): E {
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

/**
 * The filter a Worker's entry gives the app its env through. The same env always gives the same
 * filtered env, so what is kept for that object, such as the Better Auth instances, lasts from
 * one request to the next.
 */
export function createBindingFilter(
  prefixes: Array<string>,
  exactNames: Array<string> = [],
): (env: RuntimeEnvironment) => RuntimeEnvironment {
  const hidden = (key: string | symbol): boolean =>
    typeof key === 'string' &&
    (prefixes.some((prefix) => key.startsWith(prefix)) || exactNames.includes(key));
  const filteredEnvs = new WeakMap<RuntimeEnvironment, RuntimeEnvironment>();
  return (env) => {
    let filtered = filteredEnvs.get(env);
    if (!filtered) {
      filtered = filterInternalBindings(env, hidden);
      filteredEnvs.set(env, filtered);
    }
    return filtered;
  };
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
  /** The dev server's trigger token, which `/__void/scheduled` and `/__void/queue` accept in dev. */
  devAuth?: string;
  /** In an app with `apps` or `callers`, how the entry learns a request is an app call (record 0105). */
  appCalls?: AppCallEntry;
  /** On the dev server of an app with `callers`, its check of calls from other apps' dev servers. */
  devAppCall?: DevAppCallEntry;
  /** Native Cloudflare production builds redirect public HTTP requests to HTTPS. */
  alwaysUseHttps?: boolean;
  /** Authored/generated version metadata binding used to prove the served native version. */
  versionMetadataBinding?: string;
  remoteEnv?: (env: RuntimeEnvironment) => RuntimeEnvironment;
  /** Answers every `/__void` path the entry doesn't, so the app never sees a platform call. */
  internalRoute: (
    request: Request,
    pathname: string,
    env: RuntimeEnvironment,
    ctx: ExecutionContext,
  ) => Promise<Response>;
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

export function createWorkerFetch(
  options: WorkerFetchOptions,
): (request: Request, env: RuntimeEnvironment, ctx: ExecutionContext) => Promise<Response> {
  const handle = async (
    { request, credentials }: VoidRuntimeEntry,
    appCall: AppCallScope | null,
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
          recordRuntimeCredentials(credentials);
          const userEnv = options.filterBindings(env);
          const render = async (req: Request): Promise<Response> => {
            if (appCall) {
              options.appCalls?.record(appCall);
            }
            const response = await options.assets(
              req,
              env,
              await options.app.fetch(req, userEnv, ctx),
              (page) => options.app.fetch(page, userEnv, ctx),
            );
            // The dev server drains the body outside this request. Start the pump here
            // so a stream's pull() still sees the original caller and deadline.
            if (appCall && options.devAuth && response.body && !response.webSocket) {
              return new Response(response.body.pipeThrough(new TransformStream()), response);
            }
            return response;
          };
          // An app call reaches only the routed app, whose route gate decides (record 0105).
          if (appCall?.incoming) {
            return render(request);
          }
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
            return options.internalRoute(request, url.pathname, userEnv, ctx);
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
    // Before the boundary deletes the headers that say so (record 0105).
    const entered = options.appCalls?.enter(request, env, options.devAppCall);
    if (entered instanceof Response) {
      return entered;
    }
    const appCall = entered?.scope ?? null;
    // Before app middleware sees the request (record 0103).
    const entry = enterVoidRuntime(entered?.request ?? request, env, {
      devAuth: options.devAuth,
      stripAsserted: true,
    });
    const response = await (env.__VOID_PRERENDER === '1'
      ? withPrerender(() => handle(entry, appCall, env, ctx, true))
      : handle(entry, appCall, env, ctx, false));
    const stripped = stripUntrustedVoidResponseHeaders(response, env);
    return options.appCalls?.answer(appCall, stripped, request) ?? stripped;
  };
}
