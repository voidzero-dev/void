import { isRecord } from '@void/deploy-core';
import type { AssetConfig, HeaderRule, RedirectRule } from '@void/deploy-core';
import type { ProjectZeroTrustRouting } from '@void/edge';
import type { AppCallRoutes } from '@void/edge/app-call';
import type { QueryAllowlist } from '@void/isr/core';
import type { PlatformApplicationProject } from '@void/platform';
import { getProjectQueueName } from './naming.ts';

/** The routing KV key dispatch serves a custom domain from. */
export function domainRouteKey(hostname: string): string {
  return `domain:${hostname}`;
}

export function isDomainRouteKey(key: string): boolean {
  return key.startsWith('domain:');
}

/** Older dispatchers never look in this namespace, so rollback cannot publish previews. */
export function previewRouteKey(slug: string): string {
  return `preview:${slug}`;
}

export type RoutingEntry = Readonly<{
  workerName?: string;
  projectId: string;
  userId?: string;
  type?: 'void' | 'spa' | 'static' | 'framework';
  ssr?: boolean;
  revalidate?: number | Record<string, number>;
  pages?: ReadonlyArray<{ pattern: string; revalidate?: number }>;
  /** See `DeployManifest.pageMiddleware`. Absent for an app that can't take a stored page. */
  pageMiddleware?: ReadonlyArray<ReadonlyArray<string>>;
  // RAW per-path `routing.revalidate` OBJECT config (pages mode). Resolved at
  // the edge against the real request path for a matched inherit-eligible page
  // (a `pages` entry with no baked `revalidate`) — honors per-path `0` opt-outs
  // a dynamic pattern straddles. Distinct from the folded `revalidate` map.
  pathRevalidate?: Record<string, number>;
  version?: string;
  limits?: Record<string, number>;
  suspended?: string;
  /** See `DeployManifest.filesFirst`. Absent for a deployment that keeps the earlier order. */
  filesFirst?: boolean;
  hashedAssetsPrefix?: string;
  headerRules?: ReadonlyArray<HeaderRule>;
  // `redirectRules` fires pre-asset, `fallbackRules` fires post-asset.
  // List identity encodes the pre-vs-post-asset semantic.
  redirectRules?: ReadonlyArray<RedirectRule>;
  alwaysUseHttps?: boolean;
  /** Dispatch also serves this route, with its protection, on every `<name>.<slug>.<domain>`. */
  subdomains?: boolean;
  fallbackRules?: ReadonlyArray<RedirectRule>;
  // Per-pathname allowlist of query params that are part of the ISR variant
  // key on a rewrite. Default (no entry / no allowlist) drops every param,
  // so an attacker can't fan out the cache by varying `?utm`/`?cb`/etc.
  queryAllowlist?: QueryAllowlist;
  staticDeploymentId?: string;
  assetManifestId?: string;
  assetConfig?: AssetConfig;
  zeroTrust?: ProjectZeroTrustRouting;
  privatePreview?: boolean;
  hasCrons?: boolean;
  /**
   * The deployment declares `apps`, so dispatch adds a person grant to its production requests
   * that Access verified (record 0105).
   */
  callsApps?: boolean;
  /** The projects allowed to call this one, by project ID, with their names in `callers` (record 0105). */
  appCallers?: Readonly<Record<string, string>>;
  /** The deployment's routes in router order, with the `callers` names each grants (record 0105). */
  appCallRoutes?: AppCallRoutes;
  /** The deployment's WebSocket routes, when a caller may open one (record 0105). */
  appCallSocketRoutes?: AppCallRoutes;
}>;

export type QueueRoutingEntry = Readonly<{
  workerName: string;
  // Older entries did not carry the project id.
  projectId?: string;
  queueName: string;
  // HMAC-signed proxy token matching the user worker's __VOID_PROXY_TOKEN
  // binding. The framework-generated /__void/queue handler rejects relays
  // without a matching `x-void-internal` header with 401. Absent on entries
  // written by older API versions.
  proxyToken?: string;
  // The project's plan CPU and subrequest limits, as on its routing entry.
  // Dispatch applies them to every relay; absent when the plan sets neither.
  limits?: Record<string, number>;
}>;

function readRecord(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isNumberMap(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === 'number');
}

function isPage(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.pattern === 'string' &&
    (value.revalidate === undefined || typeof value.revalidate === 'number')
  );
}

function isHeaderRule(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.pattern === 'string' &&
    Array.isArray(value.headers) &&
    value.headers.every((pair: unknown) => isStringArray(pair) && pair.length === 2)
  );
}

function isRedirectRule(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.source === 'string' &&
    typeof value.destination === 'string' &&
    typeof value.status === 'number' &&
    (value.host === undefined || typeof value.host === 'string')
  );
}

function isAssetConfig(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const { not_found_handling, html_handling, run_worker_first } = value;
  return (
    (not_found_handling === undefined ||
      not_found_handling === 'none' ||
      not_found_handling === 'single-page-application' ||
      not_found_handling === '404-page') &&
    (html_handling === undefined ||
      html_handling === 'none' ||
      html_handling === 'auto-trailing-slash' ||
      html_handling === 'force-trailing-slash' ||
      html_handling === 'drop-trailing-slash') &&
    (run_worker_first === undefined ||
      typeof run_worker_first === 'boolean' ||
      isStringArray(run_worker_first))
  );
}

function isZeroTrust(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.teamDomain === 'string' &&
    Array.isArray(value.audiences) &&
    value.audiences.every(
      (entry: unknown) =>
        isRecord(entry) && typeof entry.hostname === 'string' && typeof entry.audience === 'string',
    )
  );
}

function isRoutingEntry(value: Record<string, unknown>): value is RoutingEntry {
  const {
    type,
    revalidate,
    pages,
    pageMiddleware,
    pathRevalidate,
    limits,
    headerRules,
    redirectRules,
    fallbackRules,
    queryAllowlist,
    assetConfig,
    zeroTrust,
    appCallers,
    appCallRoutes,
    appCallSocketRoutes,
  } = value;
  return (
    typeof value.projectId === 'string' &&
    (typeof value.workerName === 'string' || typeof value.staticDeploymentId === 'string') &&
    (type === undefined ||
      type === 'void' ||
      type === 'spa' ||
      type === 'static' ||
      type === 'framework') &&
    [
      'workerName',
      'userId',
      'version',
      'suspended',
      'hashedAssetsPrefix',
      'staticDeploymentId',
      'assetManifestId',
    ].every((key) => value[key] === undefined || typeof value[key] === 'string') &&
    [
      'ssr',
      'alwaysUseHttps',
      'subdomains',
      'filesFirst',
      'privatePreview',
      'hasCrons',
      'callsApps',
    ].every((key) => value[key] === undefined || typeof value[key] === 'boolean') &&
    (revalidate === undefined || typeof revalidate === 'number' || isNumberMap(revalidate)) &&
    (pages === undefined || (Array.isArray(pages) && pages.every(isPage))) &&
    (pageMiddleware === undefined ||
      (Array.isArray(pageMiddleware) && pageMiddleware.every(isStringArray))) &&
    (pathRevalidate === undefined || isNumberMap(pathRevalidate)) &&
    (limits === undefined || isNumberMap(limits)) &&
    (headerRules === undefined ||
      (Array.isArray(headerRules) && headerRules.every(isHeaderRule))) &&
    (redirectRules === undefined ||
      (Array.isArray(redirectRules) && redirectRules.every(isRedirectRule))) &&
    (fallbackRules === undefined ||
      (Array.isArray(fallbackRules) && fallbackRules.every(isRedirectRule))) &&
    (queryAllowlist === undefined ||
      (isRecord(queryAllowlist) && Object.values(queryAllowlist).every(isStringArray))) &&
    (assetConfig === undefined || isAssetConfig(assetConfig)) &&
    (zeroTrust === undefined || isZeroTrust(zeroTrust)) &&
    (appCallers === undefined ||
      (isRecord(appCallers) &&
        Object.values(appCallers).every((app) => typeof app === 'string'))) &&
    [appCallRoutes, appCallSocketRoutes].every(
      (routes) => routes === undefined || (Array.isArray(routes) && routes.every(isAppCallRoute)),
    )
  );
}

function isAppCallRoute(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.pattern === 'string' &&
    (value.methods === undefined || isStringArray(value.methods)) &&
    isStringArray(value.apps)
  );
}

export function readRoutingEntry(raw: string): RoutingEntry | null {
  const value = readRecord(raw);
  return value && isRoutingEntry(value) ? value : null;
}

function isQueueRoute(value: Record<string, unknown>): value is QueueRoutingEntry {
  return (
    typeof value.workerName === 'string' &&
    typeof value.queueName === 'string' &&
    ['projectId', 'proxyToken'].every(
      (key) => value[key] === undefined || typeof value[key] === 'string',
    ) &&
    (value.limits === undefined || isNumberMap(value.limits))
  );
}

export function readQueueRoute(raw: string): QueueRoutingEntry | null {
  const value = readRecord(raw);
  if (!value || !isQueueRoute(value)) {
    return null;
  }
  const { workerName, queueName, projectId, proxyToken, limits } = value;
  return { workerName, queueName, projectId, proxyToken, limits };
}

/** Prefix of the routing keys the dispatch queue relay reads, one per Cloudflare queue. */
export const QUEUE_ROUTE_PREFIX = 'queue:';

/** The routing key of a project queue's relay entry. */
export function queueRouteKey(projectId: string, queueName: string): string {
  return `${QUEUE_ROUTE_PREFIX}${getProjectQueueName(projectId, queueName)}`;
}

type QueueRouteInput = Omit<QueueRoutingEntry, 'limits'> &
  Readonly<{ limits: QueueRoutingEntry['limits'] | null }>;

/**
 * The key and value of a project queue's relay entry. Every write of a new entry
 * goes through this, so each one carries the plan limits the relay applies, or
 * none when the plan sets none.
 */
export type QueueRouteRecord = Readonly<{ key: string; value: string }>;

export function queueRouteRecord(
  entry: QueueRouteInput & Readonly<{ projectId: string }>,
): QueueRouteRecord {
  return {
    key: queueRouteKey(entry.projectId, entry.queueName),
    value: serializeQueueRoute(entry),
  };
}

/** Rewrite an existing entry, at the key it was read from, with the same rule. */
export function serializeQueueRoute(entry: QueueRouteInput): string {
  const { limits, ...rest } = entry;
  return JSON.stringify(limits ? { ...rest, limits } : rest);
}

export function readProjectAlias(raw: string): PlatformApplicationProject | null {
  const value = readRecord(raw);
  return value && typeof value.id === 'string' && typeof value.slug === 'string'
    ? { id: value.id, slug: value.slug }
    : null;
}

function isServingAssetManifest(value: Record<string, unknown>): value is Record<string, string> {
  for (const path in value) {
    if (typeof value[path] !== 'string') {
      return false;
    }
  }
  return true;
}

export function readServingAssetManifest(raw: string): Record<string, string> | null {
  const value = readRecord(raw);
  return value && isServingAssetManifest(value) ? value : null;
}

/**
 * ROUTING key present while a project has visit analytics turned off. Dispatch
 * then writes its usage row without the page-view fields. Absent means on.
 */
export function projectAnalyticsOffKey(projectId: string): string {
  return `project-analytics-off:${projectId}`;
}

/** Deployments dispatch may serve a hashed asset from besides the routed one. */
export const RECENT_ASSET_DEPLOYMENT_LIMIT = 5;

/**
 * Assets R2 key listing a project's most recent deployments that have a
 * serving manifest, newest first. Dispatch reads it when a hashed asset is not
 * in the routed deployment, which happens while a cutover propagates and for
 * pages loaded before it. Only committed, retained deployments with assets are listed.
 */
export function recentAssetDeploymentsKey(projectId: string): string {
  return `recent-deployments/${projectId}.json`;
}

/**
 * How long a deployment stays pending if nothing ends its cutover. Dispatch keeps an old routing
 * record for up to 60 seconds, so after that nobody needs the entry.
 */
export const PENDING_ASSET_DEPLOYMENT_MS = 2 * 60 * 1000;

/**
 * The value at `recentAssetDeploymentsKey`. `pending` is the deployment whose cutover has started
 * but not committed. It is apart from `deployments` so that a failed cutover never changes those,
 * and releases from before it read and write only `deployments`.
 */
export type RecentAssetDeployments = {
  deployments: Array<string>;
  pending?: string;
  /** When `pending` lapses, in milliseconds since the epoch. */
  pendingUntil?: number;
};

/** An unreadable list is an empty one, and a lapsed `pending` is none: they only add a fallback. */
export function readRecentAssetDeployments(raw: string | null): RecentAssetDeployments {
  const value = raw === null ? null : readRecord(raw);
  const deployments = value && isStringArray(value.deployments) ? value.deployments : [];
  return typeof value?.pending === 'string' &&
    typeof value.pendingUntil === 'number' &&
    value.pendingUntil > Date.now()
    ? { deployments, pending: value.pending, pendingUntil: value.pendingUntil }
    : { deployments };
}
