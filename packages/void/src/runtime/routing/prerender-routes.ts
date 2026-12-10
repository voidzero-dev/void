import type { Context, Hono } from 'hono';
import {
  isPrerenderAssetPath,
  PRERENDER_ROUTE_HEADER,
  PRERENDER_ROUTE_HEADERS,
  PRERENDER_ROUTES_DIR,
  PRERENDER_ROUTES_MANIFEST,
} from '../../shared/prerender-routes.ts';
import type { PrerenderRouteManifest, PrerenderRoutePath } from '../../shared/prerender-routes.ts';
import { executeComposedHandler, getHandlerComposition } from '../handler/composition.ts';
import type { HandlerContinuation, HandlerLeaf } from '../handler/composition.ts';
import type { CloudContext } from '../handler/index.ts';
import { convertReturnValue } from '../handler/response.ts';
import { markRouteHandler } from './pages.ts';
import { buildPrerenderPath } from './prerender-path.ts';
import { intentionalNotFoundRequests } from './worker.ts';
import type { RuntimeEnvironment } from './worker.ts';

type RouteSource = [
  pattern: string,
  file: string,
  load?: () => Promise<{ getPrerenderPaths?: () => Array<unknown> | Promise<Array<unknown>> }>,
];

export async function collectPrerenderRoutePaths(
  sources: Array<RouteSource>,
): Promise<Array<PrerenderRoutePath>> {
  const routes = new Map<string, string>();
  for (const [pattern, route, load] of sources) {
    const paths = load ? await (await load()).getPrerenderPaths?.() : null;
    if (load && !Array.isArray(paths)) {
      throw new TypeError(`${route} getPrerenderPaths() must return an array of params.`);
    }
    const candidates = paths
      ? paths.map((params: unknown, index: number) =>
          buildPrerenderPath(pattern, params, route, index),
        )
      : [pattern];
    for (const candidate of candidates) {
      const url = new URL(`http://localhost${candidate}`);
      if (
        candidate.startsWith('//') ||
        url.search ||
        url.hash ||
        isPrerenderAssetPath(url.pathname)
      ) {
        throw new Error(`${route}: invalid prerender path '${candidate}'.`);
      }
      const path = url.pathname;
      if (routes.has(path) && routes.get(path) !== route) {
        throw new Error(`${route}: '${path}' is also prerendered by ${routes.get(path)}.`);
      }
      routes.set(path, route);
    }
  }
  return Array.from(routes, ([path, route]) => ({ path, route }));
}

type Capture = { route: string; response?: Response; error?: string };
const captures = new WeakMap<Request, Capture>();

/** Keep only the handler's response. The same middleware runs on every live request. */
export function withPrerenderRouteCapture(
  fetch: Hono['fetch'],
  isPrerendering: (env: unknown) => boolean,
): Hono['fetch'] {
  return async (request, env, ctx) => {
    if (isPrerenderAssetPath(new URL(request.url).pathname)) {
      intentionalNotFoundRequests.add(request);
      return new Response('Not Found', { status: 404 });
    }
    const route = request.headers.get(PRERENDER_ROUTE_HEADER);
    if (!route || !isPrerendering(env)) {
      return fetch(request, env, ctx);
    }
    const capture: Capture = { route };
    captures.set(request, capture);
    try {
      const result = await fetch(request, env, ctx);
      if (capture.error !== undefined) {
        await result.body?.cancel();
        return new Response(capture.error, { status: 422 });
      }
      if (result.status !== 200 || result.headers.has('set-cookie')) {
        return result;
      }
      await result.body?.cancel();
      return (
        capture.response ??
        new Response('The opted-in GET handler did not produce this response.', { status: 422 })
      );
    } finally {
      captures.delete(request);
    }
  };
}

async function captureLeaf(
  c: CloudContext,
  live: HandlerContinuation,
  capture: Capture,
): Promise<Response> {
  // The Hono response builders inherit headers prepared by middleware.
  const inherited = new Headers(c.newResponse(null, 200).headers);
  for (const name of inherited.keys()) {
    c.header(name, undefined);
  }
  let result: Response;
  let data: ArrayBuffer | null;
  try {
    result = convertReturnValue(await live());
    const headers = new Headers(c.newResponse(null, result).headers);
    data = result.body ? await result.arrayBuffer() : null;
    // Keep transport encoding and headers out of the stored representation.
    capture.response = new Response(data, {
      status: result.status,
      headers: { [PRERENDER_ROUTE_HEADERS]: encodeURIComponent(JSON.stringify([...headers])) },
    });
  } catch (error) {
    capture.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    for (const [name, value] of inherited) {
      c.header(name, value, { append: name === 'set-cookie' });
    }
  }
  return c.newResponse(data, result);
}

export function createPrerenderedRouteHandlers(): (
  load: () => Promise<{ GET: HandlerLeaf }>,
  route: string,
) => (context: Context) => Promise<Response> {
  let manifest: PrerenderRouteManifest | undefined;
  return (load: () => Promise<{ GET: HandlerLeaf }>, route: string) =>
    markRouteHandler(async (context: Context) => {
      const c = context as CloudContext;
      const { GET: handler } = await load();
      const capture = captures.get(c.req.raw);
      if (capture && capture.route !== route) {
        return convertReturnValue(await handler(c));
      }

      const { ASSETS: assets } = (c.env ?? {}) as RuntimeEnvironment;
      const url = new URL(c.req.url);
      if (!capture && assets && !manifest) {
        const response = await assets.fetch(new Request(new URL(PRERENDER_ROUTES_MANIFEST, url)));
        if (
          response.status === 200 &&
          response.headers.get('content-type')?.includes('application/json')
        ) {
          manifest = await response.json<PrerenderRouteManifest>();
        } else {
          await response.body?.cancel();
          manifest = {};
        }
      }
      const entry =
        manifest?.[url.pathname.replaceAll(/%[\da-f]{2}/gi, (escape) => escape.toUpperCase())];
      if (!capture && (!assets || entry?.route !== route || !/^[a-f0-9]{64}$/.test(entry.digest))) {
        return convertReturnValue(await handler(c));
      }

      const composition = getHandlerComposition(handler);
      const replay = async (live: HandlerContinuation): Promise<Response> => {
        if (capture) {
          return captureLeaf(c, live, capture);
        }
        if (assets && entry) {
          const assetUrl = new URL(`/${PRERENDER_ROUTES_DIR}/${entry.digest}.bin`, url);
          const asset = await assets.fetch(new Request(assetUrl, { method: c.req.method }));
          if (asset.status === 200) {
            return c.newResponse(asset.body, { status: 200, headers: entry.headers });
          }
          await asset.body?.cancel();
        }
        return convertReturnValue(await live());
      };
      const respond = async () =>
        composition
          ? convertReturnValue(await composition.leaf(c, { respond: replay }))
          : replay(() => handler(c));
      return composition?.middlewares.length
        ? executeComposedHandler(c, composition.middlewares, respond)
        : respond();
    });
}
