import type { Context, Hono } from 'hono';
import { executeComposedHandler, getHandlerComposition } from '../handler/composition.ts';
import type { HandlerLeaf } from '../handler/composition.ts';
import type { CloudContext } from '../handler/index.ts';
import { convertReturnValue } from '../handler/response.ts';
import { markRouteHandler } from './pages.ts';
import type { RuntimeEnvironment } from './worker.ts';

export const PRERENDERED_ROUTES_MANIFEST_PATH = '/__void/prerendered.json';
export const PRERENDER_ERROR_HEADER = 'x-void-prerender-error';
export const PRERENDER_ROUTE_REQUEST_HEADER = 'x-void-prerender-route';

const EMPTY_MANIFEST: PrerenderedRouteManifest = Object.freeze(
  Object.create(null) as PrerenderedRouteManifest,
);

/**
 * Normalize pathname encoding so build-time manifest keys and runtime request
 * lookups agree regardless of non-ASCII static prefixes, URL sub-delimiters
 * (`:`, `+`, etc.), or percent-escape hex casing (`%c3%a9` vs `%C3%A9`).
 * Preserves `/` and `%2F` segment boundaries.
 */
export function normalizePrerenderPathEncoding(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => {
      if (segment === '') {
        return '';
      }
      return segment
        .split(/(%2f)/gi)
        .map((part) => {
          if (part === '') {
            return '';
          }
          if (part.toLowerCase() === '%2f') {
            return '%2F';
          }
          try {
            return encodeURIComponent(decodeURIComponent(part));
          } catch {
            return part;
          }
        })
        .join('');
    })
    .join('/');
}

export type PrerenderedRouteEntry = {
  file: string;
  headers: Array<[string, string]>;
};

export type PrerenderedRouteManifest = Record<string, PrerenderedRouteEntry>;

export type PrerenderedRouteManifestLoader = (
  request: Request,
  env: RuntimeEnvironment,
) => Promise<PrerenderedRouteManifest | null>;

function isPrerenderedRouteManifest(value: unknown): value is PrerenderedRouteManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  for (const entry of Object.values(value)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return false;
    }
    const record = entry as { file?: unknown; headers?: unknown };
    if (typeof record.file !== 'string' || !Array.isArray(record.headers)) {
      return false;
    }
    for (const pair of record.headers) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        typeof pair[0] !== 'string' ||
        typeof pair[1] !== 'string'
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Load `__void/prerendered.json` once per isolate through `ASSETS`.
 * Caches only the parsed object (never an in-flight request promise), matching
 * `createManifestLoader` so canceled requests cannot stall later ones.
 */
export function createPrerenderedRouteManifestLoader(): PrerenderedRouteManifestLoader {
  let cached: PrerenderedRouteManifest | null = null;
  return async (request, env) => {
    if (cached) {
      return cached;
    }
    const assets = env?.ASSETS;
    if (!assets || typeof assets.fetch !== 'function') {
      return null;
    }
    const response = await assets.fetch(
      new Request(new URL(PRERENDERED_ROUTES_MANIFEST_PATH, request.url).toString()),
    );
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) {
        cached ??= EMPTY_MANIFEST;
        return cached;
      }
      return null;
    }
    try {
      const manifest = await response.json<unknown>();
      if (isPrerenderedRouteManifest(manifest)) {
        cached ??= manifest;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
    return cached;
  };
}

function prerenderErrorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  return new Response(message, {
    status: 500,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      [PRERENDER_ERROR_HEADER]: '1',
    },
  });
}

function isHttpException(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'getResponse' in error &&
    typeof (error as { getResponse?: unknown }).getResponse === 'function'
  );
}

type RouteCapture = { leaf?: Response; bufferedBody?: ReadableStream | null };
const routeCaptures = new WeakMap<Request, RouteCapture>();

/** Return the leaf response to the build only after middleware has accepted it. */
export function withPrerenderRouteCapture(
  fetch: Hono['fetch'],
  isPrerendering: (env: unknown) => boolean,
): Hono['fetch'] {
  return async (request, env, ctx) => {
    if (!request.headers.has(PRERENDER_ROUTE_REQUEST_HEADER) || !isPrerendering(env)) {
      return fetch(request, env, ctx);
    }
    const capture: RouteCapture = {};
    routeCaptures.set(request, capture);
    try {
      const final = await fetch(request, env, ctx);
      if (final.status !== 200 || final.headers.has('set-cookie')) {
        return final;
      }
      if (!capture.leaf) {
        await final.body?.cancel();
        return prerenderErrorResponse(
          'Middleware answered this prerender request without running its GET handler.',
        );
      }
      if (final.body && final.body !== capture.bufferedBody) {
        // Middleware replaced the already-buffered body. Check that its stream
        // finishes, but leave the transformation itself to each live request.
        try {
          await final.arrayBuffer();
        } catch (error) {
          return prerenderErrorResponse(error);
        }
      }
      return capture.leaf;
    } finally {
      routeCaptures.delete(request);
    }
  };
}

async function capturePrerenderLeaf(
  c: CloudContext,
  leaf: HandlerLeaf,
  capture: RouteCapture,
): Promise<Response> {
  // c.json(), c.text() and the other Hono response builders inherit prepared headers.
  // Give the leaf its own response headers on the same matched request/context.
  const inherited = c.newResponse(null).headers;
  for (const name of inherited.keys()) {
    c.header(name, undefined);
  }
  let response: Response;
  try {
    const result = convertReturnValue(await leaf(c));
    const leafInit = c.newResponse(null, result);
    if (result.status === 200 && !leafInit.headers.has('set-cookie')) {
      // A Blob can back independent streams without running a lazy renderer twice.
      const body = result.body ? await result.blob() : null;
      capture.leaf = new Response(body, leafInit);
      response = new Response(body, result);
      capture.bufferedBody = response.body;
    } else {
      capture.leaf = leafInit;
      response = result;
    }
  } finally {
    for (const [name, value] of inherited) {
      c.header(name, value, { append: name === 'set-cookie' });
    }
  }
  return c.newResponse(response.body, response);
}

/**
 * Route handler factory for `GET` routes flagged with `export const prerender = true`.
 * Serves the prebuilt bytes from `ASSETS` when `pathname` is in `__void/prerendered.json`
 * (ignoring query strings) and falls back to the live handler for unlisted paths or
 * during build-time prerendering. When the route exports middleware composed via
 * `defineHandler(mw, handler)`, those middlewares still execute around the prerendered
 * response while skipping the leaf handler.
 */
export function createPrerenderedHttpRouteHandler(
  // oxlint-disable-next-line quality/no-unknown-returns -- App handlers can return arbitrary values for convertReturnValue to normalize.
  load: () => Promise<Record<string, (c: CloudContext) => unknown>>,
  method: string,
  loadManifest: PrerenderedRouteManifestLoader,
  isPrerendering?: (c: Context) => boolean,
): (c: Context) => Promise<Response> {
  return markRouteHandler(async (c: Context) => {
    const prerendering = Boolean(isPrerendering?.(c));
    if (!prerendering) {
      const env = c.env as RuntimeEnvironment | undefined;
      const assets = env?.ASSETS;
      if (assets && typeof assets.fetch === 'function') {
        const manifest = await loadManifest(c.req.raw, env);
        if (manifest) {
          const pathname = normalizePrerenderPathEncoding(new URL(c.req.url).pathname);
          const entry = Object.hasOwn(manifest, pathname) ? manifest[pathname] : undefined;
          if (entry) {
            const mod = await load();
            const handler = mod[method];
            const composition = getHandlerComposition(handler);
            const servePrerendered = async (): Promise<Response> => {
              const assetPath = entry.file.startsWith('/') ? entry.file : `/${entry.file}`;
              const asset = await assets.fetch(
                new Request(new URL(assetPath, c.req.url).toString()),
              );
              if (asset.ok) {
                const headers = Object.create(null) as Record<string, string | Array<string>>;
                for (const [name, value] of entry.headers) {
                  const existing = headers[name];
                  if (existing === undefined) {
                    headers[name] = value;
                  } else if (Array.isArray(existing)) {
                    existing.push(value);
                  } else {
                    headers[name] = [existing, value];
                  }
                }
                if (c.req.method === 'HEAD') {
                  await asset.body?.cancel();
                  return c.newResponse(null, 200, headers);
                }
                return c.newResponse(asset.body, 200, headers);
              }
              await asset.body?.cancel();
              const fallback = composition ? composition.leaf : handler;
              return convertReturnValue(await fallback(c as CloudContext));
            };
            if (composition && composition.middlewares.length > 0) {
              return executeComposedHandler(
                c as CloudContext,
                composition.middlewares,
                servePrerendered,
              );
            }
            return servePrerendered();
          }
        }
      }
    }
    if (!prerendering) {
      return convertReturnValue(await (await load())[method](c as CloudContext));
    }
    // During build-time prerendering, materialize streaming bodies (such as lazy
    // ImageResponse) inside the Worker so render errors surface verbatim instead
    // of being masked as a generic HTTP stream termination across Miniflare.
    try {
      const handler = (await load())[method];
      const capture = routeCaptures.get(c.req.raw);
      if (capture) {
        const composition = getHandlerComposition(handler);
        const render = () =>
          capturePrerenderLeaf(c as CloudContext, composition?.leaf ?? handler, capture);
        return composition
          ? await executeComposedHandler(c as CloudContext, composition.middlewares, render)
          : await render();
      }
      const response = convertReturnValue(await handler(c as CloudContext));
      if (response.status === 200 && response.body && !response.headers.has('set-cookie')) {
        const bytes = await response.arrayBuffer();
        const materialized = new Response(bytes, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
        c.res = materialized;
        return c.res;
      }
      return response;
    } catch (error) {
      if (isHttpException(error)) {
        throw error;
      }
      c.res = prerenderErrorResponse(error);
      return c.res;
    }
  });
}
