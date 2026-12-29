/**
 * Answers a request to a deployment with `filesFirst` with a deployed file, before the page cache and the app's Worker. The
 * deployment's index says whether the path is a file and what it is sent with, so nothing here goes
 * by the URL's shape, the visitor's credentials or the app's answer.
 *
 * Bytes are cached by their hash, so a file that didn't change stays cached across deploys.
 */
import { readJson, readText, within } from '@void/deploy-core/async';
import {
  decodeFilePath,
  encodeFilePath,
  FINGERPRINTED_CACHE_CONTROL,
  hasFilePath,
  isClientManifest,
  isInFolder,
  PUBLIC_FILE_CACHE_CONTROL,
  replaceCachePolicy,
  replaceNotFound,
  requestsMissingPage,
  resolveHeaderRules,
} from '@void/edge';
import type { RewriteResult } from '@void/edge';
import {
  readRecentAssetDeployments,
  recentAssetDeploymentsKey,
} from '@voidcloud/api/routing-records';
import type { RoutingEntry } from '@voidcloud/api/routing-records';
import { openDeploymentAssetIndex, StaticAssetReadError } from './asset-index.ts';
import type {
  DeployedFileMatch,
  DeployedFileOfPath,
  DeploymentAsset,
  DeploymentAssetIndex,
} from './asset-index.ts';
import type { Env } from './env.ts';
import { applyDeploymentHeaders } from './headers.ts';
import { applicationEdgeCache } from './project-hostname.ts';
import { applyRoutingRules } from './routing-rules.ts';
import { getContentType } from './static.ts';
import type { AssetConfig } from './static.ts';
import { dispatchDeadline, DispatchTimeoutError, StaticAssetBudget } from './with-timeout.ts';

/** A deploy that is still switching over may yet be undone, so its files aren't kept for long. */
const PENDING_CACHE_CONTROL = 'private, max-age=60';
/** KV caches a missing index too. A deploy that is switching over writes it moments later. */
const RECENT_INDEX_CACHE_TTL = 60;
const RECENT_LIST_LIMIT = 64 * 1024;
const BUILD_MANIFEST_LIMIT = 25 * 1024 * 1024;
const EDGE_CACHE_TIMEOUT_MS = 500;
/** An app knows its own files, so it doesn't wait longer for the platform's list of them. */
const APP_INDEX_TIMEOUT_MS = 2000;
/** How long an app answers without the list after a read of it failed, so that not every page waits. */
const APP_INDEX_RETRY_MS = 5000;
/**
 * For each read of a recent deployment, not for all of them: a search at a location with nothing cached
 * needs five or more in a row, and a file that exists must not become a 404 because they add up.
 */
const RECENT_READ_TIMEOUT_MS = 1000;
/** A search ends after so many timeouts in a row. Then it's storage that hangs, and not one read. */
const MAX_RECENT_TIMEOUTS = 2;
const BUILD_MANIFEST = '/.vite/manifest.json';
/** Headers about the bytes, which no rule of an app can know. */
const BYTE_HEADERS = [
  'Accept-Ranges',
  'Content-Encoding',
  'Content-Length',
  'Content-Range',
  'Transfer-Encoding',
];

/** The deployment lists the file, but storage doesn't have it. */
export class MissingFileBytes extends Error {
  readonly path: string;
  readonly asset: DeploymentAsset;

  constructor(path: string, asset: DeploymentAsset) {
    super(`${path} is listed but not stored`);
    this.path = path;
    this.asset = asset;
  }
}

export type DeployedFileRequest = Readonly<{
  env: Env;
  ctx: ExecutionContext;
  request: Request;
  routing: RoutingEntry;
  /** After redirects and rewrites. */
  pathname: string;
  /** Whether a rule sends the HTML file at this path under its own name. */
  isNamedFile: boolean;
  /** Not on a name below the project's own, which anyone can make up. */
  usesSharedCache: boolean;
  timeoutMs: number;
  /** What the reads for this request's file share. */
  budget: StaticAssetBudget;
  /** Reads a file from the platform's storage. */
  read: (
    asset: DeploymentAsset,
    path: string,
    deploymentId: string,
    timeoutMs: number,
  ) => Promise<Response | null>;
  /**
   * Asks Cloudflare's asset layer in front of the app, which has the routed deployment's files. Null
   * where that would start the app.
   */
  readFromAssetLayer: (pathname: string, range: string | null) => Promise<Response | null>;
}>;

type DeployedFile = Readonly<{
  path: string;
  asset: DeploymentAsset;
  deploymentId: string;
  /** Where the asset layer in front of the app has it. Absent for another deployment's file. */
  url?: string;
  /** Only another deployment has it: a recent one, or one that is switching over. */
  from?: 'recent' | 'pending';
}>;

const routedDeploymentId = (routing: RoutingEntry): string | undefined =>
  routing.staticDeploymentId ?? routing.assetManifestId;

const hasApp = (routing: RoutingEntry): boolean => routing.staticDeploymentId === undefined;

const readsFile = ({ method }: Request): boolean => method === 'GET' || method === 'HEAD';

/** Whether a path is in `.vite/`, where the build keeps its manifest for the router. */
const isBuildRecord = (pathname: string): boolean => decodeFilePath(pathname).startsWith('/.vite/');

/** Whether a path is in the folder that holds the build's files. */
export function isBuildPath(routing: RoutingEntry, pathname: string): boolean {
  return (
    routing.hashedAssetsPrefix !== undefined &&
    isInFolder(decodeFilePath(pathname), `/${routing.hashedAssetsPrefix}/`)
  );
}

const notFound = (): Response =>
  new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } });

/** What the deployment's files say about a path. `isFile` is unknown without an index. */
export type DeployedFileAnswer = Readonly<{
  response?: Response;
  isFile?: boolean;
  /** Whether the response is one of the app's files, and not the platform's own answer. */
  sendsFile?: boolean;
  /** Nothing is at this path, and this rule says which one answers instead. */
  fallback?: RewriteResult;
}>;

/**
 * The answer that needs no app: a file, or a missing one where the deploy leaves that to the
 * platform. A static deployment always gets one.
 */
export async function answerWithFile(options: DeployedFileRequest): Promise<DeployedFileAnswer> {
  const { request, routing } = options;
  const deploymentId = routedDeploymentId(routing);
  const found = deploymentId && (await findFile(options, deploymentId));
  if (!found) {
    return {};
  }
  const { index, match } = found;
  if (match && !readsFile(request)) {
    const refusal = new Response(null, { status: 405 });
    const path = 'asset' in match ? match.url : options.pathname;
    return { isFile: true, response: applyDeploymentHeaders(refusal, path, routing) };
  }
  if (match) {
    return { isFile: true, ...(await sendMatch(options, match, deploymentId)) };
  }
  return { isFile: false, ...(await answerMissing(options, index, deploymentId)) };
}

const MAX_UNREADABLE_INDEXES = 1024;
/**
 * When to try again, by deployment, for the lists that couldn't be read. Per ROUTING binding, so each
 * environment has its own.
 */
const retryIndexTimes = new WeakMap<KVNamespace, Map<string, number>>();
function retryIndexTimesOf({ ROUTING }: Env): Map<string, number> {
  const times = retryIndexTimes.get(ROUTING) ?? new Map<string, number>();
  retryIndexTimes.set(ROUTING, times);
  return times;
}

/**
 * Reads the routed deployment's list of files. An app answers itself when that fails, and also for
 * the next requests, which would wait for the same read. Null without a list.
 */
async function readRoutedIndex<T>(
  { budget, env, routing }: DeployedFileRequest,
  deploymentId: string,
  read: (index: DeploymentAssetIndex) => Promise<T>,
): Promise<T | null> {
  const isApp = hasApp(routing);
  const retryIndexAt = retryIndexTimesOf(env);
  if (isApp && (retryIndexAt.get(deploymentId) ?? 0) > Date.now()) {
    return null;
  }
  try {
    const timeoutMs = isApp
      ? Math.min(budget.remaining(), APP_INDEX_TIMEOUT_MS)
      : budget.remaining();
    const index = await openDeploymentAssetIndex(
      env,
      deploymentId,
      routing.projectId,
      new StaticAssetBudget(timeoutMs),
    );
    return index && (await read(index));
  } catch (error) {
    const isUnreadable =
      error instanceof StaticAssetReadError || error instanceof DispatchTimeoutError;
    if (!isUnreadable || !isApp) {
      throw error;
    }
    if (retryIndexAt.size >= MAX_UNREADABLE_INDEXES) {
      retryIndexAt.clear();
    }
    retryIndexAt.set(deploymentId, Date.now() + APP_INDEX_RETRY_MS);
    return null;
  }
}

/** Looks a path up in the deployment's index. Null when it has none. */
async function findFile(
  options: DeployedFileRequest,
  deploymentId: string,
): Promise<{ index: DeploymentAssetIndex; match: DeployedFileMatch | null } | null> {
  const { isNamedFile, pathname, routing } = options;
  const htmlHandling = routing.assetConfig?.html_handling;
  return readRoutedIndex(options, deploymentId, async (index) => ({
    index,
    match: isBuildRecord(pathname)
      ? null
      : await (isNamedFile
          ? findNamedFile(index, pathname, htmlHandling)
          : index.find(pathname, htmlHandling)),
  }));
}

/**
 * The file for a path that a rule names. `/about.html` answers at `/about`, but a rule that names it
 * gets the file, so the visitor's URL stays.
 */
async function findNamedFile(
  index: DeploymentAssetIndex,
  pathname: string,
  htmlHandling: AssetConfig['html_handling'],
): Promise<DeployedFileMatch | null> {
  const match = await index.find(pathname, htmlHandling);
  if (match && 'redirect' in match) {
    const path = decodeFilePath(pathname);
    const asset = await index.file(path);
    return asset ? { path, asset, url: match.redirect } : match;
  }
  return match;
}

async function sendMatch(
  options: DeployedFileRequest,
  match: DeployedFileMatch,
  deploymentId: string,
): Promise<DeployedFileAnswer> {
  if ('asset' in match) {
    return { response: await sendFile(options, { ...match, deploymentId }), sendsFile: true };
  }
  const headers = { Location: match.redirect + new URL(options.request.url).search };
  const redirect = new Response(null, { status: 307, headers });
  return {
    response: applyDeploymentHeaders(redirect, options.pathname, options.routing),
  };
}

/** Whether a deployed file is at the path, also one that the app sees first. */
export async function isDeployedFile(options: DeployedFileRequest): Promise<boolean | undefined> {
  const { pathname, routing } = options;
  const id = routedDeploymentId(routing);
  const isFile =
    id &&
    (await readRoutedIndex(
      options,
      id,
      async (index) => (await index.find(pathname, routing.assetConfig?.html_handling)) !== null,
    ));
  return isFile === true || isFile === false ? isFile : undefined;
}

/** An answer for a missing path with its header rules. */
function missingWithRules(response: Response, pathname: string, routing: RoutingEntry): Response {
  const answer = applyDeploymentHeaders(response, pathname, routing);
  const kept = new Response(answer.body, answer);
  // The next deploy can add what is missing, so no rule may make this last.
  replaceCachePolicy(kept.headers, 'no-store');
  return kept;
}

async function answerMissing(
  options: DeployedFileRequest,
  index: DeploymentAssetIndex,
  deploymentId: string,
): Promise<DeployedFileAnswer> {
  const { request, routing, pathname } = options;
  const isStatic = routing.staticDeploymentId !== undefined;
  const isFramework = routing.type === 'framework';
  const notFoundHandling = routing.assetConfig?.not_found_handling ?? 'none';
  const withRules = (response: Response) => missingWithRules(response, pathname, routing);
  if (isBuildPath(routing, pathname)) {
    const recent = await sendRecentFile(options);
    if (recent) {
      return { response: recent, sendsFile: true };
    }
    // A framework can have a route in the folder, and an older deployment doesn't say if an app does.
    return isStatic || (index.storesPolicies && !isFramework)
      ? { response: withRules(notFound()) }
      : {};
  }
  if (!isStatic && (notFoundHandling === 'none' || isFramework || !index.storesPolicies)) {
    return {};
  }
  const rule = applyRoutingRules(pathname, routing.fallbackRules, new URL(request.url).hostname);
  if (rule?.type === 'rewrite') {
    return { fallback: rule };
  }
  const page = requestsMissingPage(request, pathname)
    ? await findMissingPathPage(index, routing, pathname)
    : null;
  if (!page) {
    return { response: withRules(notFound()) };
  }
  // What the browser has or wants of this URL says nothing about the page's file, and the page's own
  // header rules say nothing about this URL.
  const asked = new Request(request.url, { method: request.method });
  const file = await sendFile({ ...options, request: asked }, { ...page, deploymentId });
  const status = notFoundHandling === 'single-page-application' ? 200 : 404;
  const response = replaceNotFound(new Response(null), file, status);
  response.headers.set('Content-Type', 'text/html; charset=utf-8');
  return { response: withRules(response), sendsFile: true };
}

/** The shell of an SPA, or the `404.html` closest to the path. */
async function findMissingPathPage(
  index: DeploymentAssetIndex,
  routing: RoutingEntry,
  pathname: string,
): Promise<DeployedFileOfPath | null> {
  const { html_handling: htmlHandling, not_found_handling: handling } = routing.assetConfig ?? {};
  const folders = decodeFilePath(pathname).split('/').slice(0, -1).map(encodeURIComponent);
  const names =
    handling === 'single-page-application'
      ? ['/index.html']
      : handling === '404-page'
        ? folders.map(
            (_, depth) => `${folders.slice(0, folders.length - depth).join('/')}/404.html`,
          )
        : [];
  const pages = await Promise.all(names.map((name) => findNamedFile(index, name, htmlHandling)));
  return pages.find((page) => page !== null && 'asset' in page) ?? null;
}

/**
 * Sends a build file that the routed deployment doesn't have from another recent one, or null. A
 * request that isn't a GET or HEAD asks for no file, so it always gets null.
 *
 * A page and its files can resolve against different deployments: routing records are read from KV
 * with a 60 s cache, and a page that was open before a deploy keeps asking for its old files. A
 * fingerprinted name says what is in the file, so any recent deployment's is the one that was asked
 * for.
 *
 * Best effort, with a time limit of its own: whatever fails while it looks for the file or reads it
 * is a miss, so the caller's response stays what it would have been.
 */
export async function sendRecentFile(caller: DeployedFileRequest): Promise<Response | null> {
  const { ctx, env, request, routing, pathname } = caller;
  if (!readsFile(request)) {
    return null;
  }
  const options = {
    ...caller,
    budget: new StaticAssetBudget(caller.timeoutMs, RECENT_READ_TIMEOUT_MS),
  };
  const path = encodeURIComponent(decodeFilePath(pathname));
  const key = new Request(new URL(`/__void/recent/${routing.projectId}/${path}`, request.url));
  try {
    // A GET reads the bytes, so it finds out when they are gone from where they were last time.
    const known =
      options.usesSharedCache && request.method === 'GET' ? await readEdgeCache(key) : undefined;
    const sent = known && (await sendFile(options, await known.json()).catch(() => null));
    if (sent) {
      return sent;
    }
    const raw = await within(
      dispatchDeadline(options.budget.remaining(), 'static-asset'),
      async (signal) => {
        const list = await env.STATIC_ASSETS_R2.get(recentAssetDeploymentsKey(routing.projectId));
        return list && readText(list.body, { limit: RECENT_LIST_LIMIT, signal });
      },
    );
    const { deployments, pending } = readRecentAssetDeployments(raw);
    let timeouts = 0;
    // One at a time: the first other deployment usually has the file.
    for (const deploymentId of pending ? [pending, ...deployments] : deployments) {
      if (deploymentId === routedDeploymentId(routing)) {
        continue;
      }
      const from = deploymentId === pending ? 'pending' : 'recent';
      try {
        const found = await findFingerprintedFile(options, deploymentId);
        const file: DeployedFile | null = found && { ...found, from };
        const response = file && (await sendFile(options, file));
        timeouts = 0;
        if (!response) {
          continue;
        }
        console.log(
          JSON.stringify({
            event: 'recent-deployment-asset',
            projectId: routing.projectId,
            routedDeploymentId: routedDeploymentId(routing),
            deploymentId,
            pathname,
            ts: Date.now(),
          }),
        );
        if (from === 'recent' && options.usesSharedCache) {
          const headers = { 'Cache-Control': FINGERPRINTED_CACHE_CONTROL };
          ctx.waitUntil(applicationEdgeCache.put(key, Response.json(file, { headers })));
        }
        return response;
      } catch (error) {
        // Like a deployment without the file.
        timeouts = error instanceof DispatchTimeoutError ? timeouts + 1 : 0;
        if (timeouts === MAX_RECENT_TIMEOUTS) {
          return null;
        }
      }
    }
  } catch {
    // Reported as a miss.
  }
  return null;
}

async function findFingerprintedFile(
  { budget, env, routing, pathname, read }: DeployedFileRequest,
  deploymentId: string,
): Promise<DeployedFile | null> {
  const index = await openDeploymentAssetIndex(
    env,
    deploymentId,
    routing.projectId,
    budget,
    RECENT_INDEX_CACHE_TTL,
  );
  const path = decodeFilePath(pathname);
  const asset = index && (await index.file(path));
  if (!asset) {
    return null;
  }
  if (asset.policy) {
    return asset.policy.fingerprinted ? { path, asset, deploymentId } : null;
  }
  // An older deployment says it only in the build's own manifest.
  const listed = await index.file(BUILD_MANIFEST);
  const stored = listed && (await read(listed, BUILD_MANIFEST, deploymentId, budget.remaining()));
  const manifest =
    stored &&
    (await within(dispatchDeadline(budget.remaining(), 'static-asset'), (signal) =>
      readJson(stored, { limit: BUILD_MANIFEST_LIMIT, signal }, (value) =>
        isClientManifest(value) ? value : null,
      ),
    ));
  const isFingerprinted = Object.values(manifest ?? {}).some((entry) =>
    entry.immutableFiles?.includes(path.slice(1)),
  );
  return isFingerprinted ? { path, asset, deploymentId } : null;
}

/** What a file is sent with. */
function fileHeaders(options: DeployedFileRequest, file: DeployedFile): Headers {
  const { policy } = file.asset;
  const url = file.url ?? encodeFilePath(file.path);
  const headers = policy
    ? new Headers(policy.headers.map(([name, value]) => [name, value]))
    : headersFromRules(options, file);
  if (file.from === 'pending') {
    replaceCachePolicy(headers, PENDING_CACHE_CONTROL);
  } else if (
    headers.get('Cache-Control') === FINGERPRINTED_CACHE_CONTROL &&
    !hasFilePath(new URL(options.request.url).pathname, decodeFilePath(url))
  ) {
    // The next deploy can have another file at this URL, so only a rule of this one makes it last.
    const rules = resolveHeaderRules(options.routing.headerRules ?? [], url);
    headers.set('Cache-Control', rules.get('cache-control')?.[1] ?? PUBLIC_FILE_CACHE_CONTROL);
  }
  return headers;
}

/**
 * A deployment from before the deploy stored each file's headers keeps what it had: the assets folder
 * is cached for a year and other files are checked on every visit, whatever a rule says.
 */
function headersFromRules(
  { pathname, routing }: DeployedFileRequest,
  { from, path }: DeployedFile,
): Headers {
  // `/assets/guide` can be the page `/assets/guide.html`.
  const isFingerprinted =
    from !== undefined || (isBuildPath(routing, pathname) && !/\.html?$/i.test(path));
  const { headers } = applyDeploymentHeaders(new Response(null), pathname, routing);
  const kept = new Headers(headers);
  for (const name of BYTE_HEADERS) {
    kept.delete(name);
  }
  if (isFingerprinted) {
    kept.delete('Content-Type');
  }
  kept.set(
    'Cache-Control',
    isFingerprinted ? FINGERPRINTED_CACHE_CONTROL : PUBLIC_FILE_CACHE_CONTROL,
  );
  return kept;
}

async function sendFile(options: DeployedFileRequest, file: DeployedFile): Promise<Response> {
  const { request } = options;
  const { asset, path } = file;
  const headers = fileHeaders(options, file);
  const hash = asset.hash.replace(/^!/, '');
  headers.set('ETag', `"${hash}"`);
  if (hasEntityTag(request.headers.get('If-None-Match'), hash)) {
    return new Response(null, { status: 304, headers });
  }
  const isHead = request.method === 'HEAD';
  const bytes =
    isHead && asset.segment
      ? new Response(null, { headers: { 'Content-Length': String(asset.segment.size) } })
      : await (request.headers.has('Range') && !request.headers.has('If-Range') && !isHead
          ? readRange(options, file)
          : readBytes(options, file, hash));
  if (!asset.policy && !headers.has('Content-Type')) {
    // An object from before segments has a type of its own.
    const type = asset.segment ? getContentType(path) : bytes.headers.get('Content-Type');
    if (type !== null) {
      headers.set('Content-Type', type);
    }
  }
  for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const value = bytes.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  if (isHead) {
    // Not awaited: the cache reads a copy of the same bytes, and this settles only after that.
    void bytes.body?.cancel();
  }
  return new Response(isHead ? null : bytes.body, { status: bytes.status, headers });
}

/** The cache only saves work, so a lookup that fails or stalls is a miss. */
function readEdgeCache(key: Request): Promise<Response | undefined> {
  return within(dispatchDeadline(EDGE_CACHE_TIMEOUT_MS, 'edge-cache'), () =>
    applicationEdgeCache.match(key),
  ).catch(() => undefined);
}

/** A file's bytes, from the location's cache, the asset layer or the platform's storage. */
async function readBytes(
  options: DeployedFileRequest,
  file: DeployedFile,
  hash: string,
): Promise<Response> {
  const { ctx, request, routing } = options;
  const { asset, path, deploymentId } = file;
  const key = new Request(new URL(`/__void/file/${routing.projectId}/${hash}`, request.url));
  const cached = options.usesSharedCache ? await readEdgeCache(key) : undefined;
  if (cached) {
    return cached;
  }
  const bytes =
    (await readWhole(options, file)) ??
    (await options.read(asset, path, deploymentId, options.budget.remaining()));
  if (!bytes) {
    throw new MissingFileBytes(path, asset);
  }
  const stored = new Headers({ 'Cache-Control': FINGERPRINTED_CACHE_CONTROL });
  for (const name of ['Content-Length', 'Content-Type']) {
    const value = bytes.headers.get(name);
    if (value !== null) {
      stored.set(name, value);
    }
  }
  if (!options.usesSharedCache) {
    return new Response(bytes.body, { headers: stored });
  }
  const [body, copy] = bytes.body ? bytes.body.tee() : [null, null];
  ctx.waitUntil(applicationEdgeCache.put(key, new Response(copy, { headers: stored })));
  return new Response(body, { headers: stored });
}

/** Cloudflare's text in place of a file it lost. The end of it isn't documented. */
const PLACEHOLDER = 'Assets have not yet been deployed to this script.';
const PLACEHOLDER_SIZE_RANGE = 16;

/**
 * Whether an answer can be that placeholder instead of the file: plain text of another size than the
 * deploy stored, or of the placeholder's own size.
 */
function canBePlaceholder(response: Response, size: number | undefined): boolean {
  const length = response.headers.get('Content-Length');
  const isPlainText = response.headers.get('Content-Type')?.startsWith('text/plain') === true;
  if (length === null || size === undefined) {
    return isPlainText;
  }
  return (
    Number(length) !== size ||
    (isPlainText && Math.abs(size - PLACEHOLDER.length) <= PLACEHOLDER_SIZE_RANGE)
  );
}

/** The asset layer's copy of a file, unless it can be the placeholder that Cloudflare has for some. */
async function readWhole(
  { readFromAssetLayer }: DeployedFileRequest,
  { url, asset: { segment } }: DeployedFile,
): Promise<Response | null> {
  const response = url === undefined ? null : await readFromAssetLayer(url, null);
  if (response?.status === 200 && !canBePlaceholder(response, segment?.size)) {
    return response;
  }
  await response?.body?.cancel();
  return null;
}

/**
 * Part of a file, if the asset layer answers with one. Otherwise all of it, which is as valid. It is
 * also all that an `If-Range` for another version may get, so such a request doesn't come here.
 */
async function readRange(options: DeployedFileRequest, file: DeployedFile): Promise<Response> {
  const { readFromAssetLayer, request } = options;
  const part =
    file.url === undefined
      ? null
      : await readFromAssetLayer(file.url, request.headers.get('Range'));
  if (part?.status === 206 || part?.status === 416) {
    return part;
  }
  await part?.body?.cancel();
  return readBytes(options, file, file.asset.hash.replace(/^!/, ''));
}

function hasEntityTag(header: string | null, hash: string): boolean {
  const tags = header?.split(',').map((tag) => tag.trim().replace(/^W\//, '')) ?? [];
  return tags.some((tag) => tag === '*' || tag === `"${hash}"`);
}
