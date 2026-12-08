import type { Context } from 'hono';
import { executeComposedHandler, getHandlerComposition } from '../handler/composition.ts';
import type { CloudContext } from '../handler/index.ts';
import { convertReturnValue } from '../handler/response.ts';
import { markRouteHandler } from './pages.ts';
import type { RuntimeEnvironment } from './worker.ts';

export const PRERENDERED_ROUTES_MANIFEST_PATH = '/__void/prerendered.json';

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
    if (!isPrerendering?.(c)) {
      const env = c.env as RuntimeEnvironment | undefined;
      const assets = env?.ASSETS;
      if (assets && typeof assets.fetch === 'function') {
        const manifest = await loadManifest(c.req.raw, env);
        if (manifest) {
          const pathname = new URL(c.req.url).pathname;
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
    return convertReturnValue(await (await load())[method](c as CloudContext));
  });
}
