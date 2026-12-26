import {
  ACCESS_IDENTITY_BINDING,
  decodeFilePath,
  fetchMissingPathPage,
  redirectToHttps,
  replaceNotFound,
  VoidHeader,
} from '@void/edge';
import type { MissingPathPages } from '@void/edge';
import type { ExecutionContext } from 'hono';
import { getPath } from 'hono/utils/url';
import type { AppCallEntry, DevAppCallEntry } from '../app-call/entry.ts';
import type { AppCallScope } from '../app-call/state.ts';
import type { AssetBinding } from '../env/bindings.ts';
import type { WaitUntilHost } from '../request-scope.ts';
import { missingFiles } from './files.ts';
import type { AppFiles } from './files.ts';
import { isVoidInternalPath } from './internal-path.ts';
import { requestsMissingPage } from './page-resource.ts';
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

const missingPaths = new WeakSet<Request>();
/** Records that no route or page answered a request, so its 404 isn't one that the app chose. */
export const markMissingPath = (request: Request): void => {
  missingPaths.add(request);
};
export const isMissingPath = (request: Request): boolean => missingPaths.has(request);

export type { AssetBinding } from '../env/bindings.ts';
export type RuntimeEnvironment = Record<string, unknown> & { ASSETS?: AssetBinding };
export type AssetFallbackOptions = MissingPathPages & {
  notFound?: 'none' | '404-page' | 'single-page-application';
};
/** Whether a path is in `.vite/`, where the build keeps its manifest. Only the app reads that. */
export const isBuildRecord = (pathname: string): boolean =>
  decodeFilePath(pathname).startsWith('/.vite/');

/** Whether a request opens a WebSocket. Some HTTP clients offer another protocol, such as `h2c`. */
export const isWebSocketUpgrade = (request: Request): boolean =>
  request.headers.get('upgrade')?.toLowerCase() === 'websocket';

/**
 * Fetch the static file for a request from the `ASSETS` binding. An upgrade request gets a 404
 * without reaching the binding: no file can accept it, and in `vite dev` the binding is a Node
 * handler that crashes Miniflare when it receives an upgrade.
 */
export async function fetchStaticAsset(assets: AssetBinding, request: Request): Promise<Response> {
  return isWebSocketUpgrade(request)
    ? new Response('Not Found', { status: 404 })
    : assets.fetch(request);
}

/**
 * Look for a static file when the app has answered 404: a framework's app doesn't look for its files
 * itself, and a Void app's list has only what the build wrote. The file can have another path than
 * the asked one. `runApp` runs the app, without this lookup, so that middleware for the file's path
 * decides too.
 */
export function createAssetFallback(
  options: AssetFallbackOptions = {},
): (
  request: Request,
  env: RuntimeEnvironment,
  response: Response,
  runApp?: (request: Request) => Response | Promise<Response>,
) => Promise<Response> {
  return async (request, env, response, runApp) => {
    if (
      response.status !== 404 ||
      intentionalNotFoundRequests.has(request) ||
      missingFiles.has(request) ||
      !env.ASSETS ||
      isBuildRecord(new URL(request.url).pathname) ||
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
    if (asset.status !== 404) {
      return asset;
    }
    if (!requestsMissingPage(request, !isMissingPath(request)) || answersData(response)) {
      return response;
    }
    const page = await fetchMissingPathPage(env.ASSETS, request, response, options);
    if (page) {
      return page;
    }
    // The binding of a framework's app or behind a Void platform finds the 404 page itself.
    if (
      options.notFound === '404-page' &&
      asset.headers.get('content-type')?.includes('text/html')
    ) {
      return replaceNotFound(response, asset, 404);
    }
    return response;
  };
}

/** Whether a route answered 404 itself, for a client that isn't a browser. */
const answersData = (notFound: Response): boolean =>
  notFound.headers.get('content-type')?.includes('json') === true;

/** Adds the pages for missing paths on a server whose app already knows every file. */
export function withMissingPathPages(
  app: Pick<WorkerFetchOptions['app'], 'fetch'>,
  pages: MissingPathPages,
): Pick<WorkerFetchOptions['app'], 'fetch'> {
  const fetch: WorkerFetchOptions['app']['fetch'] = async (request, env, context) => {
    const response = await app.fetch(request, env, context);
    const isMissing =
      response.status === 404 &&
      !intentionalNotFoundRequests.has(request) &&
      !missingFiles.has(request);
    return (
      (isMissing &&
      env.ASSETS &&
      requestsMissingPage(request, !isMissingPath(request)) &&
      !answersData(response)
        ? await fetchMissingPathPage(env.ASSETS, request, response, pages)
        : undefined) ?? response
    );
  };
  return { fetch };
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
  files: Pick<AppFiles, 'answers' | 'isBuildFile'>;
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
          if (appCall) {
            options.appCalls?.record(appCall);
          }
          const userEnv = options.filterBindings(env);
          const render = async (req: Request): Promise<Response> =>
            options.assets(req, env, await options.app.fetch(req, userEnv, ctx), (page) =>
              options.app.fetch(page, userEnv, ctx),
            );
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
          // Only pages link to the build's files, and those already moved to HTTPS.
          if (options.alwaysUseHttps && !options.files.isBuildFile(url.pathname)) {
            const redirect = redirectToHttps(request);
            if (redirect) {
              return redirect;
            }
          }
          if (
            options.isr &&
            env.ISR_CACHE &&
            // Files have their own cache policy, so a page's never stores one.
            !options.files.answers(request) &&
            !isWebSocketUpgrade(request)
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
    return options.appCalls?.answer(appCall, stripped) ?? stripped;
  };
}
