/**
 * Answers a request with a deployed file, before the page cache and the app's Worker. The
 * deployment's index says whether the path is a file and what it is sent with, so nothing here goes
 * by the URL's shape, the visitor's credentials or the app's answer.
 *
 * Bytes are cached by their hash, so a file that didn't change stays cached across deploys.
 */
import { readJson, readText, within } from '@void/deploy-core/async';
import {
  answeredPath,
  decodeFilePath,
  FINGERPRINTED_CACHE_CONTROL,
  isClientManifest,
  isInFolder,
  PUBLIC_FILE_CACHE_CONTROL,
  replaceCachePolicy,
  requestsMissingPage,
  resolveStaticPath,
  safeDecodePathname,
  sendsNamedFile,
} from '@void/edge';
import {
  readRecentAssetDeployments,
  recentAssetDeploymentsKey,
} from '@voidcloud/api/routing-records';
import type { RoutingEntry } from '@voidcloud/api/routing-records';
import { openDeploymentAssetIndex, StaticAssetReadError } from './asset-index.ts';
import type { DeployedFileMatch, DeploymentAsset, DeploymentAssetIndex } from './asset-index.ts';
import type { Env } from './env.ts';
import { createErrorResponse } from './error-page.ts';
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
 * needs four or more in a row, and a file that exists must not become a 404 because they add up.
 */
const RECENT_READ_TIMEOUT_MS = 1000;
/** A search ends after so many deployments that can't be read. Then it's storage, and not one of them. */
const MAX_UNREADABLE_RECENT = 2;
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
  isRewritten: boolean;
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
}>;

/**
 * The answer that needs no app: a file, or a missing one where the deploy leaves that to the
 * platform. A static deployment always gets one.
 */
export async function answerWithFile(options: DeployedFileRequest): Promise<DeployedFileAnswer> {
  const { request, routing } = options;
  const deploymentId = routedDeploymentId(routing);
  if (deploymentId && !hasApp(routing) && !routing.filesFirst) {
    return (
      (await readRoutedIndex(options, deploymentId, (index) =>
        answerInEarlierOrder(options, index, deploymentId),
      )) ?? {}
    );
  }
  const found = deploymentId && (await findFile(options, deploymentId));
  if (!found) {
    return {};
  }
  const { index, match } = found;
  if (match) {
    return readsFile(request)
      ? { isFile: true, ...(await sendMatch(options, match, deploymentId)) }
      : { isFile: true, response: new Response(null, { status: 405 }) };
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
export async function findNamedFile(
  index: DeploymentAssetIndex,
  pathname: string,
  htmlHandling: AssetConfig['html_handling'],
): Promise<DeployedFileMatch | null> {
  const match = await index.find(pathname, htmlHandling);
  if (match && 'redirect' in match) {
    const path = decodeFilePath(pathname);
    const asset = await index.file(path);
    return asset ? { path, asset } : match;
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

/** Sends a build file from another recent deployment. Null when none has it. */
async function sendRecentFile(options: DeployedFileRequest): Promise<Response | null> {
  const recent = await options.budget.exclude(() => findRecentFile(options));
  try {
    return recent && (await sendFile(options, recent));
  } catch (error) {
    // Storage keeps the files of old deployments only for a while.
    if (error instanceof MissingFileBytes) {
      return null;
    }
    throw error;
  }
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
  const { not_found_handling: notFoundHandling = 'none', html_handling: htmlHandling } =
    routing.assetConfig ?? {};
  const withRules = (response: Response) => missingWithRules(response, pathname, routing);
  if (isBuildPath(routing, pathname)) {
    const recent = readsFile(request) ? await sendRecentFile(options) : null;
    if (recent) {
      return { response: recent, sendsFile: true };
    }
    // A framework can have a route in the folder, and an older deployment doesn't say if an app does.
    return isStatic || (index.storesPolicies && !isFramework)
      ? { response: withRules(notFound()) }
      : {};
  }
  if (isStatic) {
    const rule = applyRoutingRules(pathname, routing.fallbackRules, new URL(request.url).hostname);
    const match =
      rule?.type === 'rewrite' && readsFile(request)
        ? await (sendsNamedFile(rule)
            ? findNamedFile(index, rule.pathname, htmlHandling)
            : index.find(rule.pathname, htmlHandling))
        : null;
    if (match) {
      return sendMatch({ ...options, isRewritten: true }, match, deploymentId);
    }
  }
  if (!isStatic && (notFoundHandling === 'none' || isFramework || !index.storesPolicies)) {
    return {};
  }
  const page = requestsMissingPage(request)
    ? await findMissingPathPage(index, routing, pathname)
    : null;
  if (!page) {
    return { response: withRules(notFound()) };
  }
  // What the browser has or wants of this URL says nothing about the page's file.
  const asked = new Request(request.url, { method: request.method });
  const file = await sendFile(
    { ...options, request: asked, isRewritten: true },
    { ...page, deploymentId },
  );
  const { body, headers } = file;
  const status = notFoundHandling === 'single-page-application' ? 200 : 404;
  // Its own validators would let a browser keep the page for this URL.
  headers.delete('ETag');
  return { response: withRules(new Response(body, { status, headers })), sendsFile: true };
}

/** What `resolveStaticPath()` finds in an index, which can only be read a few names at a time. */
async function resolveInIndex(
  index: DeploymentAssetIndex,
  pathname: string,
  config: AssetConfig,
): Promise<{ path: string; redirect?: string; notFound?: boolean } | null> {
  const hashes = new Map<string, string | undefined>();
  for (;;) {
    const unread = new Set<string>();
    const view = new Proxy<Record<string, string>>(
      {},
      {
        get: (_target, name) => {
          const path = String(name);
          if (!hashes.has(path)) {
            unread.add(path);
          }
          return hashes.get(path);
        },
      },
    );
    const resolved = resolveStaticPath(pathname, view, config);
    if (unread.size === 0) {
      return resolved;
    }
    await Promise.all(
      [...unread].map(async (path) => hashes.set(path, (await index.file(path))?.hash)),
    );
  }
}

/**
 * Answers for a static deployment without `filesFirst` as it was answered when it was made. Every
 * path without a file gets the shell or `404.html`, whatever asks for it, and a fallback rule comes
 * before `404.html` but after the shell.
 */
async function answerInEarlierOrder(
  options: DeployedFileRequest,
  index: DeploymentAssetIndex,
  deploymentId: string,
): Promise<DeployedFileAnswer> {
  const { request, routing } = options;
  const config = routing.assetConfig ?? {};
  let { pathname } = options;
  let found: Awaited<ReturnType<typeof resolveInIndex>>;
  const isInBuildFolder =
    isBuildPath(routing, pathname) || pathname === `/${routing.hashedAssetsPrefix}/`;
  if (isInBuildFolder && !/\.html?$/i.test(pathname)) {
    const path = safeDecodePathname(pathname);
    const asset = await index.file(path);
    const response = asset
      ? await sendFile(options, { path, asset, deploymentId })
      : // The index is read again for a page, and has its own time limit.
        await index.budget.exclude(() => sendRecentFile(options));
    if (response) {
      return { response, sendsFile: true };
    }
    // A page in the folder, but not the shell or `404.html` for a missing script.
    found = await resolveInIndex(index, pathname, { ...config, not_found_handling: 'none' });
    if (!found) {
      const missing = createErrorResponse(request, 404, 'Not Found');
      return { response: missingWithRules(missing, pathname, routing) };
    }
  } else {
    found = await resolveInIndex(index, pathname, config);
  }
  if (!found || found.notFound) {
    const rule = applyRoutingRules(pathname, routing.fallbackRules, new URL(request.url).hostname);
    if (rule?.type === 'rewrite') {
      ({ pathname } = rule);
      found = await resolveInIndex(index, pathname, config);
    }
  }
  if (found?.redirect !== undefined) {
    return { response: new Response(null, { status: 308, headers: { Location: found.redirect } }) };
  }
  const asset = found && (await index.file(found.path));
  if (!found || !asset) {
    return { response: createErrorResponse(request, 404, 'Not Found') };
  }
  const { path, notFound: isMissing } = found;
  const file = { path, asset, deploymentId };
  if (!isMissing) {
    return { response: await sendFile({ ...options, pathname }, file), sendsFile: true };
  }
  // What the browser has or wants of this URL says nothing about the page's file.
  const asked = new Request(request.url, { method: request.method });
  const { body, headers } = await sendFile({ ...options, pathname, request: asked }, file);
  replaceCachePolicy(headers, 'no-store');
  headers.delete('ETag');
  return { response: new Response(body, { status: 404, headers }), sendsFile: true };
}

/** The shell of an SPA, or the `404.html` closest to the path. */
export async function findMissingPathPage(
  index: DeploymentAssetIndex,
  routing: RoutingEntry,
  pathname: string,
): Promise<{ path: string; asset: DeploymentAsset } | null> {
  const handling = routing.assetConfig?.not_found_handling;
  const folders = decodeFilePath(pathname).split('/').slice(0, -1);
  const names =
    handling === 'single-page-application'
      ? ['/index.html']
      : handling === '404-page'
        ? folders.map(
            (_, depth) => `${folders.slice(0, folders.length - depth).join('/')}/404.html`,
          )
        : [];
  const assets = await Promise.all(names.map((name) => index.file(name)));
  const found = assets.findIndex((asset) => asset !== undefined);
  const asset = assets[found];
  return asset ? { path: names[found], asset } : null;
}

/**
 * A build file that the routed deployment doesn't have, from another recent one.
 *
 * A page and its files can resolve against different deployments: routing records are read from KV
 * with a 60 s cache, and a page that was open before a deploy keeps asking for its old files. A
 * fingerprinted name says what is in the file, so any recent deployment's is the one that was asked
 * for. Best effort: a failure is a miss.
 */
export async function findRecentFile(options: DeployedFileRequest): Promise<DeployedFile | null> {
  const { ctx, env, request, routing, pathname } = options;
  const budget = new StaticAssetBudget(options.timeoutMs, RECENT_READ_TIMEOUT_MS);
  const path = encodeURIComponent(decodeFilePath(pathname));
  const key = new Request(new URL(`/__void/recent/${routing.projectId}/${path}`, request.url));
  try {
    // The name of a file says what is in it, so what was found once stays right.
    const known = options.usesSharedCache ? await readEdgeCache(key) : undefined;
    if (known) {
      return await known.json<DeployedFile>();
    }
    const raw = await within(
      dispatchDeadline(budget.remaining(), 'static-asset'),
      async (signal) => {
        const list = await env.STATIC_ASSETS_R2.get(recentAssetDeploymentsKey(routing.projectId));
        return list && readText(list.body, { limit: RECENT_LIST_LIMIT, signal });
      },
    );
    const { deployments, pending } = readRecentAssetDeployments(raw);
    let unreadable = 0;
    // One at a time: the first other deployment usually has the file.
    for (const deploymentId of pending ? [pending, ...deployments] : deployments) {
      if (deploymentId === routedDeploymentId(routing)) {
        continue;
      }
      const file = await findFingerprintedFile(options, deploymentId, budget).catch(
        () => undefined,
      );
      if (file === undefined && ++unreadable === MAX_UNREADABLE_RECENT) {
        return null;
      }
      if (file) {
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
        if (deploymentId === pending) {
          return { ...file, from: 'pending' };
        }
        const recent: DeployedFile = { ...file, from: 'recent' };
        const headers = { 'Cache-Control': FINGERPRINTED_CACHE_CONTROL };
        if (options.usesSharedCache) {
          ctx.waitUntil(applicationEdgeCache.put(key, Response.json(recent, { headers })));
        }
        return recent;
      }
    }
  } catch {
    // Reported as a miss.
  }
  return null;
}

async function findFingerprintedFile(
  { env, routing, pathname, read }: DeployedFileRequest,
  deploymentId: string,
  budget: StaticAssetBudget,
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
  const headers = policy
    ? new Headers(policy.headers.map(([name, value]) => [name, value]))
    : headersFromRules(options, file);
  if (file.from === 'pending') {
    replaceCachePolicy(headers, PENDING_CACHE_CONTROL);
  } else if (options.isRewritten && headers.get('Cache-Control') === FINGERPRINTED_CACHE_CONTROL) {
    // Only the file's own name has the fingerprint, not the URL it was rewritten from.
    replaceCachePolicy(headers, PUBLIC_FILE_CACHE_CONTROL);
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

export async function sendFile(
  options: DeployedFileRequest,
  file: DeployedFile,
): Promise<Response> {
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
      : await (request.headers.has('Range') && !isHead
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
  const { asset, path, deploymentId, from } = file;
  const key = new Request(new URL(`/__void/file/${routing.projectId}/${hash}`, request.url));
  const cached = options.usesSharedCache ? await readEdgeCache(key) : undefined;
  if (cached) {
    return cached;
  }
  const bytes =
    (from ? null : await readWhole(options, file)) ??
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
  { readFromAssetLayer, routing }: DeployedFileRequest,
  { path, asset: { segment } }: DeployedFile,
): Promise<Response | null> {
  const response = await readFromAssetLayer(
    answeredPath(path, routing.assetConfig?.html_handling),
    null,
  );
  if (response?.status === 200 && !canBePlaceholder(response, segment?.size)) {
    return response;
  }
  await response?.body?.cancel();
  return null;
}

/** Part of a file, if the asset layer answers with one. Otherwise all of it, which is as valid. */
async function readRange(options: DeployedFileRequest, file: DeployedFile): Promise<Response> {
  const { readFromAssetLayer, request, routing } = options;
  const part = file.from
    ? null
    : await readFromAssetLayer(
        answeredPath(file.path, routing.assetConfig?.html_handling),
        request.headers.get('Range'),
      );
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
