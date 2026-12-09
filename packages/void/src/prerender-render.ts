import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { extractPageDataFromHtml } from '@void/isr/core';
import { dirname, isAbsolute, join, relative } from 'pathslash';
import {
  PRERENDER_ERROR_HEADER,
  normalizePrerenderPathEncoding,
} from './runtime/routing/prerender-route.ts';
import type { PrerenderedRouteManifest } from './runtime/routing/prerender-route.ts';

const PAGE_DATA_SCRIPT_ID = '__VOID_PAGE_DATA__';
const PRERENDERED_ROUTES_DIR = '__void/prerendered';
const PRERENDERED_ROUTES_MANIFEST = '__void/prerendered.json';
const CLOUDFLARE_MAX_ASSET_BYTES = 25 * 1024 * 1024;
const CLOUDFLARE_FREE_MAX_ASSET_FILES = 20_000;
const STRIPPED_ROUTE_HEADERS = new Set([
  'set-cookie',
  'content-length',
  'content-encoding',
  'mf-content-encoding',
  'transfer-encoding',
  'date',
]);

export type PrerenderResult = {
  rendered: Array<string>;
  failed: Array<{ path: string; error: string }>;
};

export type PrerenderCollection = {
  paths: Array<string>;
  routes: Array<string>;
};

export type PrerenderThrottleController = {
  /** Called by the remote Browser Run bridge on a `429` rate-limit response to drop concurrency to 1. */
  throttleToSerial(): void;
  /** Lower the active worker concurrency cap (for example when lazy Browser Run falls back to local Chromium). */
  setMaxConcurrency(limit: number): void;
  readonly maxConcurrency: number;
  readonly throttled: boolean;
};

export function createPrerenderThrottleController(): PrerenderThrottleController {
  let maxConcurrency = Infinity;
  return {
    throttleToSerial() {
      maxConcurrency = 1;
    },
    setMaxConcurrency(limit: number) {
      if (Number.isFinite(limit) && limit >= 1) {
        maxConcurrency = Math.min(maxConcurrency, Math.floor(limit));
      }
    },
    get maxConcurrency() {
      return maxConcurrency;
    },
    get throttled() {
      return maxConcurrency <= 1;
    },
  };
}

/** Error artifacts are documents, not successful prerender routes or page-data entries. */
export async function renderBoundary404(
  clientDir: string,
  fetchBoundary: () => Promise<Response>,
): Promise<void> {
  const file = join(clientDir, '404.html');
  if (existsSync(file)) {
    return;
  }
  const response = await fetchBoundary();
  if (response.status === 204) {
    return;
  }
  if (response.status !== 404 || !response.headers.get('Content-Type')?.includes('text/html')) {
    await response.body?.cancel();
    throw new Error(`Unable to render the Pages not-found document (HTTP ${response.status}).`);
  }
  mkdirSync(clientDir, { recursive: true });
  writeFileSync(file, await response.text());
}

export function assertNoPrerenderFailures(
  failed: PrerenderResult['failed'],
  kind: 'page' | 'route' | 'path' = 'page',
): void {
  if (failed.length === 0) {
    return;
  }
  const details = failed.map(({ path, error }) => `  ${path}: ${error}`).join('\n');
  throw new Error(`${failed.length} ${kind}(s) failed to prerender:\n${details}`);
}

export function prerenderFailureKind(
  result: {
    failedPages?: PrerenderResult['failed'];
    failedRoutes?: PrerenderResult['failed'];
  },
  fallback: 'page' | 'route' | 'path' = 'page',
): 'page' | 'route' | 'path' {
  const hasPageFailures = (result.failedPages?.length ?? 0) > 0;
  const hasRouteFailures = (result.failedRoutes?.length ?? 0) > 0;
  if (hasPageFailures && hasRouteFailures) {
    return 'path';
  }
  if (hasPageFailures) {
    return 'page';
  }
  if (hasRouteFailures) {
    return 'route';
  }
  return fallback;
}

/**
 * Static file server that will serve the prerendered files. Hosts decode the
 * request path before the file lookup, so files are written decoded:
 * Cloudflare assets decode each segment with decodeURIComponent, and Hono's
 * serveStatic (Node, Bun, Deno) uses decodeURI, which keeps reserved
 * characters such as %23 and %3F encoded.
 */
export type PrerenderHost = 'cloudflare' | 'node';

function tryDecode(value: string, decode: (value: string) => string): string {
  try {
    return decode(value);
  } catch {
    return value;
  }
}

function filePathForPath(path: string, host: PrerenderHost): string {
  return host === 'node'
    ? tryDecode(path, decodeURI)
    : path
        .split('/')
        .map((segment) => tryDecode(segment, decodeURIComponent))
        .join('/');
}

export function outputFileForPath(path: string, host: PrerenderHost = 'cloudflare'): string {
  if (path === '/404/') {
    return '404.html';
  }
  if (path.endsWith('/')) {
    return `${filePathForPath(path, host).slice(1)}index.html`;
  }
  return path === '/' ? 'index.html' : `${filePathForPath(path, host).slice(1)}.html`;
}

export async function readPrerenderCollectionResponse(
  response: Response,
): Promise<PrerenderCollection> {
  if (!response.ok) {
    // The app returns getPrerenderPaths() errors as { error }.
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const detail = typeof body?.error === 'string' ? body.error : `HTTP ${response.status}.`;
    throw new Error(`prerender: Failed to collect prerender paths. ${detail}`);
  }

  const payload = await response.json<{ paths?: unknown; routes?: unknown } | null>();
  if (
    !payload ||
    !Array.isArray(payload.paths) ||
    !payload.paths.every((path) => typeof path === 'string') ||
    (payload.routes !== undefined &&
      (!Array.isArray(payload.routes) ||
        !payload.routes.every((route) => typeof route === 'string')))
  ) {
    throw new Error('prerender: Failed to collect prerender paths. Response payload is invalid.');
  }

  return {
    paths: payload.paths,
    routes: payload.routes ?? [],
  };
}

export async function readPrerenderPathsResponse(response: Response): Promise<Array<string>> {
  return (await readPrerenderCollectionResponse(response)).paths;
}

function pageDataFileForPath(path: string, host: PrerenderHost): string {
  return path === '/'
    ? '_void/pages/index.json'
    : `_void/pages/${filePathForPath(path, host).slice(1)}${path.endsWith('/') ? 'index' : ''}.json`;
}

/** Whether `path` resolves strictly inside `directory`. */
function isInside(directory: string, path: string): boolean {
  const child = relative(directory, path);
  return child !== '' && child !== '..' && !child.startsWith('../') && !isAbsolute(child);
}

function normalizedFile(clientDir: string, path: string): string {
  return join(clientDir, path).normalize('NFC').toLowerCase();
}

function generatedFiles(path: string, clientDir: string, host: PrerenderHost): Array<string> {
  return [outputFileForPath(path, host), pageDataFileForPath(path, host)].map((file) =>
    normalizedFile(clientDir, file),
  );
}

function requestAssetCandidates(path: string, clientDir: string): Set<string> {
  const relativePath = path === '/' ? '' : path.slice(1);
  const candidates = new Set<string>();
  const addCandidates = (candidate: string) => {
    candidates.add(candidate);
    if (candidate === '' || candidate.endsWith('/')) {
      candidates.add(`${candidate}index.html`);
    } else if (!candidate.split('/').at(-1)?.includes('.')) {
      // Cloudflare's HTML handling can resolve an extension-less document to
      // either foo.html or foo/index.html. The Node asset provider also resolves
      // an existing directory to its index.html.
      candidates.add(`${candidate}.html`);
      candidates.add(`${candidate}/index.html`);
    }
  };
  addCandidates(relativePath);
  try {
    addCandidates(decodeURI(relativePath));
  } catch {
    // The asset provider will reject malformed escapes; the raw candidate is enough.
  }
  try {
    // Asset lookup may also decode reserved filename characters such as %23.
    // This is only an ordering guard, so an extra serial fallback is safe.
    addCandidates(decodeURIComponent(relativePath));
  } catch {
    // The asset provider will reject malformed escapes; the raw candidate is enough.
  }
  return new Set([...candidates].map((file) => normalizedFile(clientDir, file)));
}

function renderConcurrency(
  paths: ReadonlyArray<string>,
  clientDir: string,
  host: PrerenderHost,
  requestedConcurrency = 4,
): number {
  const outputs = paths.map((path) => generatedFiles(path, clientDir, host));
  const ownerByOutput = new Map<string, number>();
  for (let index = 0; index < outputs.length; index++) {
    for (const output of outputs[index]) {
      if (ownerByOutput.has(output)) {
        return 1;
      }
      ownerByOutput.set(output, index);
    }
  }
  // Preserve serial behavior for file/directory collisions. Case folding also
  // covers case-insensitive disks.
  for (const file of ownerByOutput.keys()) {
    let parent = dirname(file);
    while (parent !== dirname(parent)) {
      if (ownerByOutput.has(parent)) {
        return 1;
      }
      parent = dirname(parent);
    }
  }
  // A generated file can change a different render's asset fallback. Run the
  // original serial order for the whole list when either request could observe
  // the other's output, including canonical foo.html/foo/index.html lookups.
  for (let index = 0; index < paths.length; index++) {
    for (const candidate of requestAssetCandidates(paths[index], clientDir)) {
      const owner = ownerByOutput.get(candidate);
      if (owner !== undefined && owner !== index) {
        return 1;
      }
    }
  }
  return Math.max(1, requestedConcurrency);
}

export type RenderPrerenderPathsOptions = {
  concurrency?: number;
  throttle?: PrerenderThrottleController;
};

/** Shared renderer for local Workers and the isolated Node prerender child. */
export async function renderPrerenderPaths(
  paths: Array<string>,
  clientDir: string,
  fetchPath: (path: string) => Promise<Response>,
  fetchPageData?: (path: string) => Promise<Response>,
  onResult?: (path: string, outputFile: string, error?: string) => void,
  host: PrerenderHost = 'cloudflare',
  options: RenderPrerenderPathsOptions = {},
): Promise<PrerenderResult> {
  const results = paths.map((): PrerenderResult => ({ rendered: [], failed: [] }));
  let next = 0;
  await Promise.all(
    Array.from(
      {
        length: Math.min(
          paths.length,
          renderConcurrency(paths, clientDir, host, options.concurrency ?? 4),
        ),
      },
      async (_unused, workerIndex) => {
        while (next < paths.length) {
          if (workerIndex > 0 && workerIndex >= (options.throttle?.maxConcurrency ?? Infinity)) {
            return;
          }
          const index = next++;
          const path = paths[index];
          const result = results[index];
          const outputFile = outputFileForPath(path, host);
          const outputPath = join(clientDir, outputFile);
          const pageDataPath = join(clientDir, pageDataFileForPath(path, host));
          // Paths come from getPrerenderPaths and may include unencoded user data
          // such as '../', which must not write files outside the output directory.
          if (
            !isInside(clientDir, outputPath) ||
            !isInside(join(clientDir, '_void/pages'), pageDataPath)
          ) {
            const error = 'prerender path resolves outside the output directory';
            result.failed.push({ path, error });
            onResult?.(path, outputFile, error);
            continue;
          }
          try {
            const response = await fetchPath(path);
            const html = await response.text();
            // Redirects are served by routing and have no HTML or page data to emit.
            if (
              [301, 302, 303, 307, 308].includes(response.status) &&
              response.headers.get('Location')
            ) {
              continue;
            }
            if (!response.ok) {
              const error = `HTTP ${response.status}`;
              result.failed.push({ path, error });
              onResult?.(path, outputFile, error);
              continue;
            }
            mkdirSync(dirname(outputPath), { recursive: true });
            writeFileSync(outputPath, html);
            // Reuse the page object the HTML embeds for hydration, re-stringified to drop
            // the \u003c-style escapes. Deferred props embed unresolved, so those pages
            // still make the X-VoidPages request. HTML without the script gets no JSON.
            const embeddedPageData = extractPageDataFromHtml(html);
            let pageData: unknown;
            if (embeddedPageData !== null) {
              pageData = JSON.parse(embeddedPageData);
            } else if (fetchPageData && html.includes(PAGE_DATA_SCRIPT_ID)) {
              const pageDataResponse = await fetchPageData(path);
              if (pageDataResponse.headers.get('X-VoidPages')) {
                pageData = await pageDataResponse.json();
              }
            }
            if (pageData !== undefined) {
              mkdirSync(dirname(pageDataPath), { recursive: true });
              writeFileSync(pageDataPath, JSON.stringify(pageData));
            }
            result.rendered.push(path);
            onResult?.(path, outputFile);
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            result.failed.push({ path, error });
            onResult?.(path, outputFile, error);
          }
        }
      },
    ),
  );
  return {
    rendered: results.flatMap((result) => result.rendered),
    failed: results.flatMap((result) => result.failed),
  };
}

/** Remove prior prerendered route bytes and manifest so rebuilds never serve stale artifacts. */
export function cleanPrerenderedRoutesOutput(clientDir: string): void {
  rmSync(join(clientDir, PRERENDERED_ROUTES_DIR), { recursive: true, force: true });
  rmSync(join(clientDir, PRERENDERED_ROUTES_MANIFEST), { force: true });
}

/**
 * Sync prerender outputs from `dist/client` into the Cloudflare Build Output
 * worker assets directory. Static builds copy the whole client tree (HTML pages,
 * page data, 404, and routes); route-only server builds copy only `__void/prerendered*`.
 */
export function syncPrerenderedAssetsToWorker(
  clientDir: string,
  assetsDir: string,
  options: { fullClient: boolean },
): void {
  if (!existsSync(clientDir)) {
    return;
  }
  if (options.fullClient) {
    mkdirSync(assetsDir, { recursive: true });
    cpSync(clientDir, assetsDir, { recursive: true });
    return;
  }
  cleanPrerenderedRoutesOutput(assetsDir);
  const srcDir = join(clientDir, PRERENDERED_ROUTES_DIR);
  const srcManifest = join(clientDir, PRERENDERED_ROUTES_MANIFEST);
  if (existsSync(srcDir) || existsSync(srcManifest)) {
    mkdirSync(join(assetsDir, '__void'), { recursive: true });
    if (existsSync(srcDir)) {
      cpSync(srcDir, join(assetsDir, PRERENDERED_ROUTES_DIR), { recursive: true });
    }
    if (existsSync(srcManifest)) {
      cpSync(srcManifest, join(assetsDir, PRERENDERED_ROUTES_MANIFEST));
    }
  }
}

export type RenderPrerenderRoutesOptions = {
  concurrency?: number;
  throttle?: PrerenderThrottleController;
  onWarning?: (message: string) => void;
};

/**
 * Resolve URL dot segments without silently clamping a path that goes above root.
 */
export function canonicalizePrerenderPathname(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error('prerender route path must start with a single "/"');
  }
  const segments = normalizePrerenderPathEncoding(path.slice(1)).split('/');
  const resolved: Array<string> = [];
  for (const [index, segment] of segments.entries()) {
    if (segment === '..') {
      if (resolved.pop() === undefined) {
        throw new Error('prerender route path goes above the route root');
      }
    } else if (segment !== '.') {
      resolved.push(segment);
      continue;
    }
    // A final "." or ".." resolves to a directory URL, including its trailing slash.
    if (index === segments.length - 1) {
      resolved.push('');
    }
  }
  const pathname = '/' + resolved.join('/');
  if (pathname.startsWith('//')) {
    throw new Error('prerender route path resolves to a path starting with "//"');
  }
  return pathname;
}

/**
 * Render flagged `GET` routes to content-addressed SHA-256 files under
 * `dist/client/__void/prerendered/` and write `dist/client/__void/prerendered.json`.
 */
export async function renderPrerenderRoutes(
  routes: Array<string>,
  clientDir: string,
  fetchRoute: (path: string) => Promise<Response>,
  onResult?: (path: string, error?: string) => void,
  options: RenderPrerenderRoutesOptions = {},
): Promise<PrerenderResult> {
  cleanPrerenderedRoutesOutput(clientDir);
  if (routes.length === 0) {
    return { rendered: [], failed: [] };
  }

  if (routes.length > CLOUDFLARE_FREE_MAX_ASSET_FILES) {
    options.onWarning?.(
      `prerender: ${routes.length} prerendered route files exceed Cloudflare Workers Free's 20,000 static asset limit.`,
    );
  }

  const maxConcurrency = Math.max(1, Math.min(routes.length, options.concurrency ?? 4));
  const results = routes.map((): PrerenderResult => ({ rendered: [], failed: [] }));
  const manifestEntries: Array<{
    path: string;
    file: string;
    headers: Array<[string, string]>;
  } | null> = routes.map(() => null);
  const outputDir = join(clientDir, PRERENDERED_ROUTES_DIR);
  mkdirSync(outputDir, { recursive: true });
  const writtenDigests = new Set<string>();

  let next = 0;
  await Promise.all(
    Array.from({ length: maxConcurrency }, async (_unused, workerIndex) => {
      while (next < routes.length) {
        // When a remote Browser Run rate limit triggers (or lazy resolution falls
        // back to local Chromium), excess workers exit cleanly so remaining routes
        // stay within the active concurrency cap.
        if (workerIndex > 0 && workerIndex >= (options.throttle?.maxConcurrency ?? Infinity)) {
          return;
        }
        const index = next++;
        const path = routes[index];
        const result = results[index];
        try {
          const canonicalPath = canonicalizePrerenderPathname(path);
          const response = await fetchRoute(canonicalPath);
          if (response.status !== 200) {
            let renderError = '';
            if (response.headers.get(PRERENDER_ERROR_HEADER) === '1') {
              renderError = (await response.text()).trim();
            } else {
              await response.body?.cancel().catch(() => {});
            }
            const error =
              renderError || `HTTP ${response.status} (prerendered routes must return 200)`;
            result.failed.push({ path, error });
            onResult?.(path, error);
            continue;
          }
          const hasSetCookie =
            response.headers.has('set-cookie') ||
            (typeof response.headers.getSetCookie === 'function' &&
              response.headers.getSetCookie().length > 0);
          if (hasSetCookie) {
            await response.body?.cancel().catch(() => {});
            const error = 'prerendered route response must not set cookies (Set-Cookie header)';
            result.failed.push({ path, error });
            onResult?.(path, error);
            continue;
          }

          // Always read the full body: lazy responses such as ImageResponse render
          // while their stream is consumed, so render errors surface here.
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.byteLength > CLOUDFLARE_MAX_ASSET_BYTES) {
            options.onWarning?.(
              `prerender: ${path} is ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MiB, exceeding Cloudflare's 25 MiB per-asset limit.`,
            );
          }

          const headers: Array<[string, string]> = [];
          for (const [name, value] of response.headers.entries()) {
            if (!STRIPPED_ROUTE_HEADERS.has(name.toLowerCase())) {
              headers.push([name, value]);
            }
          }

          const digest = createHash('sha256').update(bytes).digest('hex');
          const file = `${PRERENDERED_ROUTES_DIR}/${digest}`;
          if (!writtenDigests.has(digest)) {
            writtenDigests.add(digest);
            writeFileSync(join(clientDir, file), bytes);
          }
          manifestEntries[index] = { path: canonicalPath, file, headers };
          result.rendered.push(path);
          onResult?.(path);
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          result.failed.push({ path, error });
          onResult?.(path, error);
        }
      }
    }),
  );

  const rendered = results.flatMap((result) => result.rendered);
  const failed = results.flatMap((result) => result.failed);
  if (rendered.length > 0) {
    const manifest: PrerenderedRouteManifest = {};
    for (const entry of manifestEntries) {
      if (entry) {
        manifest[entry.path] = { file: entry.file, headers: entry.headers };
      }
    }
    const sortedManifest: PrerenderedRouteManifest = {};
    for (const key of Object.keys(manifest).sort()) {
      sortedManifest[key] = manifest[key];
    }
    writeFileSync(join(clientDir, PRERENDERED_ROUTES_MANIFEST), JSON.stringify(sortedManifest));
  }

  return { rendered, failed };
}
