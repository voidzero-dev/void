/**
 * `void project analytics` for direct Cloudflare deploys. It only reads: the page loads of the
 * app's custom domains and zone routes come from the user's own zone analytics
 * (`httpRequestsAdaptiveGroups` over GraphQL), one request per zone. It adds no binding, no
 * deploy step and no entitlement probe, so it works on Workers Free.
 */
import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import { isRecord } from '@void/deploy-core';
import { parseUserAgent, VISIT_RANGES } from '@void/edge/visit-analytics';
import type { VisitBotGroup, VisitRangeId } from '@void/edge/visit-analytics';
import type { AnalyticsBreakdownColumn, VisitTraffic } from './analytics-api-types.ts';
import { cloudflareApiForToken } from './cloudflare-api-client.ts';
import type { CloudflareOperationRunner } from './cloudflare-operations.ts';
import { runWranglerAuthToken } from './deploy-cloudflare-auth.ts';
import {
  classifyZone,
  parseWhoamiJson,
  readZoneByName,
  zoneCandidates,
} from './email-cloudflare.ts';
import type { EmailFetch, ZoneByNameRead } from './email-cloudflare.ts';

/** The OAuth scope that reads zone analytics. */
const ANALYTICS_READ_SCOPE = 'analytics.read';

const CLOUDFLARE_ANALYTICS_RANGES = ['24h', '7d', '30d'] as const;
export type CloudflareAnalyticsRange = (typeof CLOUDFLARE_ANALYTICS_RANGES)[number];

export function isCloudflareAnalyticsRange(range: VisitRangeId): range is CloudflareAnalyticsRange {
  return (CLOUDFLARE_ANALYTICS_RANGES as ReadonlyArray<string>).includes(range);
}

const GRAPHQL_TIMEOUT_MS = 30_000;
const TOP_LIMIT = 10;
/**
 * Each zone returns only its own top rows, so a value just below the cut in every zone can still
 * lead the merged list. With more than one zone, each zone sends this many and the merge cuts to
 * {@link TOP_LIMIT}.
 */
const MERGE_TOP_LIMIT = 1000;
const AGENT_LIMIT = 1000;
/** Cloudflare has a few dozen verified bot categories, so this part is never cut. */
const CATEGORY_LIMIT = 100;
const SERIES_LIMIT = 1000;
const BOT_LABEL_LIMIT = 6;
const OTHER_BOTS_KEY = 'other';

const NO_HOSTS =
  'project: Analytics needs a custom domain or a zone route. Cloudflare keeps no zone analytics for workers.dev; add a domain with `void domain add <hostname>` and deploy again.';
const RELOGIN = 'run `void cloudflare logout`, then `void cloudflare login`';
const TOKEN_PERMISSION = 'add Zone → Analytics → Read to the token';

/** The JSON body `--json` prints for a direct Cloudflare deploy. */
export type CloudflareAnalyticsBody = {
  source: 'cloudflare';
  workerName: string;
  range: CloudflareAnalyticsRange;
  from: string;
  to: string;
  bucketSeconds: number;
  /** Zone analytics are sampled, so every count is an estimate. */
  estimated: true;
  /** Only HTML page loads count; client-side navigations are not seen by the zone. */
  pageLoadsOnly: true;
  hosts: Array<string>;
  zones: Array<{ id: string; name: string; hosts: Array<string> }>;
  /** Hosts or route patterns that were left out, and why. */
  skipped: Array<{ host: string; reason: string }>;
  /** `traffic` filters only the top lists. */
  filter: { host: string | null; path: string | null; traffic: VisitTraffic };
  /** Humans and bots, whatever `filter.traffic` is: `views` = `humanViews` + `botViews`. */
  totals: { views: number; humanViews: number; botViews: number };
  series: Array<{ t: string; views: number }>;
  bots: {
    labels: Array<{ key: string; name: string; category: string; views: number }>;
    /**
     * Page loads Cloudflare did not verify whose user agent was outside the most common ones
     * read, so it was not checked for a bot name. They count in `humanViews`.
     */
    uncheckedViews: number;
  };
  topPages: Array<{ path: string; views: number }>;
  countries: Array<{ code: string; views: number }>;
  devices: Array<{ device: string; views: number }>;
  browsers: Array<{ browser: string; views: number }>;
};

/** The JSON body `--by` prints for a direct Cloudflare deploy. */
export type CloudflareBreakdownBody = Omit<
  CloudflareAnalyticsBody,
  'bucketSeconds' | 'totals' | 'series' | 'bots' | 'topPages' | 'countries' | 'devices' | 'browsers'
> & {
  by: Array<AnalyticsBreakdownColumn>;
  limit: number;
  /** Most page loads first; only the `by` columns are set. */
  rows: Array<{ path?: string; userAgent?: string; views: number }>;
  /**
   * Set when several zones were merged and one of them filled its top list: a row outside one
   * zone's top list can be missing or undercounted.
   */
  partial?: true;
};

export interface CloudflareAnalyticsInput {
  accountId: string;
  apiBaseUrl: string;
  configPath: string;
  workerName: string;
  runWrangler: CloudflareOperationRunner;
  /** `routes` with `custom_domain: true`. */
  customDomains: ReadonlyArray<string>;
  /** Hosts of plain zone routes such as `example.com/*`. */
  routeHosts: ReadonlyArray<string>;
  /** Zone routes limited to a path, such as `example.com/blog/*`. */
  partialRoutes?: ReadonlyArray<{ pattern: string; host: string; path: string }>;
  /** Route patterns whose host has a wildcard. */
  wildcardRoutes?: ReadonlyArray<string>;
  range: CloudflareAnalyticsRange;
  host: string;
  path: string;
  traffic: VisitTraffic;
  /** Sends each request; defaults to the global `fetch`. A test double goes here. */
  fetchImpl?: EmailFetch;
  now: Date;
  /** Defaults to the session bearer of the pinned Cloudflare runner. */
  readBearer?: () => Promise<string | null>;
}

// ── Window and query ───────────────────────────────────────────────────────────

export interface CloudflareWindow {
  from: Date;
  to: Date;
  bucketSeconds: number;
  /** Unix seconds of every bucket start, oldest first. */
  buckets: ReadonlyArray<number>;
}

/** Buckets aligned to UTC multiples of the bucket size, as the hosted API uses; the last holds `now`. */
export function cloudflareWindow(range: CloudflareAnalyticsRange, now: Date): CloudflareWindow {
  const { bucketSeconds: size, buckets: count } = VISIT_RANGES[range];
  const last = Math.floor(now.getTime() / 1000 / size) * size;
  const first = last - (count - 1) * size;
  const buckets = Array.from({ length: count }, (_, index) => first + index * size);
  return { from: new Date(first * 1000), to: now, bucketSeconds: size, buckets };
}

/** 30 days of hours would pass the row limit, so that range reads days. */
function seriesDimension(range: CloudflareAnalyticsRange): 'datetimeHour' | 'date' {
  return range === '30d' ? 'date' : 'datetimeHour';
}

export interface ZoneQueryInput {
  zoneTag: string;
  range: CloudflareAnalyticsRange;
  window: CloudflareWindow;
  hosts: ReadonlyArray<string>;
  path: string;
  traffic: VisitTraffic;
  /** Rows per top list; defaults to {@link TOP_LIMIT}. */
  topLimit?: number;
}

const FILTER_TYPE = 'ZoneHttpRequestsAdaptiveGroupsFilter_InputObject';

/** The `httpRequestsAdaptiveGroups` filter fields this command sets. */
type AdaptiveFilter = {
  datetime_geq: string;
  datetime_lt: string;
  clientRequestHTTPHost_in: Array<string>;
  clientRequestHTTPMethodName: 'GET';
  edgeResponseContentTypeName: 'html';
  edgeResponseStatus_geq: 200;
  edgeResponseStatus_lt: 300;
  requestSource: 'eyeball';
  clientRequestPath?: string;
  verifiedBotCategory?: '';
  verifiedBotCategory_neq?: '';
};

export type ZoneQuery = {
  query: string;
  variables: { zone: string; filter: AdaptiveFilter; lists: AdaptiveFilter };
};

export type ZoneBreakdownQuery = {
  query: string;
  variables: { zone: string; lists: AdaptiveFilter };
};

function topPart(name: string, field: string, limit: number): string {
  return `${name}: httpRequestsAdaptiveGroups(limit: ${limit}, orderBy: [count_DESC], filter: $lists) { count dimensions { ${field} } }`;
}

/**
 * One GraphQL request for one zone. Every value travels as a variable; the query text is built
 * from fixed parts only. A page load is a GET from a visitor (`eyeball`) answered 2xx with HTML.
 * `series`, `categories` and `agents` count all traffic; the four top lists honour `--traffic`.
 * `agents` keeps only the most common user agents, so `categories` gives the complete count of
 * bots Cloudflare verified.
 */
export function buildZoneQuery(input: ZoneQueryInput): ZoneQuery {
  const dimension = seriesDimension(input.range);
  const top = input.topLimit ?? TOP_LIMIT;
  const { filter, lists } = zoneFilters(input);
  const query = [
    `query VoidVisitAnalytics($zone: string!, $filter: ${FILTER_TYPE}!, $lists: ${FILTER_TYPE}!) {`,
    '  viewer {',
    '    zones(filter: { zoneTag: $zone }) {',
    `      series: httpRequestsAdaptiveGroups(limit: ${SERIES_LIMIT}, orderBy: [${dimension}_ASC], filter: $filter) { count dimensions { ${dimension} } }`,
    `      ${topPart('pages', 'clientRequestPath', top)}`,
    `      ${topPart('countries', 'clientCountryName', top)}`,
    `      ${topPart('devices', 'clientDeviceType', top)}`,
    `      ${topPart('browsers', 'userAgentBrowser', top)}`,
    `      categories: httpRequestsAdaptiveGroups(limit: ${CATEGORY_LIMIT}, orderBy: [count_DESC], filter: $filter) { count dimensions { verifiedBotCategory } }`,
    `      agents: httpRequestsAdaptiveGroups(limit: ${AGENT_LIMIT}, orderBy: [count_DESC], filter: $filter) { count dimensions { userAgent verifiedBotCategory } }`,
    '    }',
    '  }',
    '}',
  ].join('\n');
  return { query, variables: { zone: input.zoneTag, filter, lists } };
}

/** Zone dimension of each `--by` column. */
const BREAKDOWN_FIELDS: Readonly<Record<AnalyticsBreakdownColumn, string>> = {
  path: 'clientRequestPath',
  userAgent: 'userAgent',
};

/**
 * Page loads grouped on the `--by` columns, with the same page-load filter, `--path` and
 * `--traffic` as the top lists. The query text is built from fixed parts only.
 */
export function buildZoneBreakdownQuery(
  input: Pick<ZoneQueryInput, 'zoneTag' | 'window' | 'hosts' | 'path' | 'traffic'> & {
    by: ReadonlyArray<AnalyticsBreakdownColumn>;
    limit: number;
  },
): ZoneBreakdownQuery {
  const { lists } = zoneFilters(input);
  const fields = input.by.map((column) => BREAKDOWN_FIELDS[column]).join(' ');
  const query = [
    `query VoidVisitBreakdown($zone: string!, $lists: ${FILTER_TYPE}!) {`,
    '  viewer {',
    '    zones(filter: { zoneTag: $zone }) {',
    `      ${topPart('breakdown', fields, input.limit)}`,
    '    }',
    '  }',
    '}',
  ].join('\n');
  return { query, variables: { zone: input.zoneTag, lists } };
}

/** `filter` counts every page load; `lists` also applies `--traffic`. */
type ZoneFilters = { filter: AdaptiveFilter; lists: AdaptiveFilter };

function zoneFilters(
  input: Pick<ZoneQueryInput, 'window' | 'hosts' | 'path' | 'traffic'>,
): ZoneFilters {
  const filter: AdaptiveFilter = {
    datetime_geq: isoSeconds(input.window.from),
    datetime_lt: isoSeconds(input.window.to),
    // A Host header may carry the default port, and the zone logs it as sent.
    clientRequestHTTPHost_in: input.hosts.flatMap((host) => [host, `${host}:443`, `${host}:80`]),
    clientRequestHTTPMethodName: 'GET',
    edgeResponseContentTypeName: 'html',
    edgeResponseStatus_geq: 200,
    edgeResponseStatus_lt: 300,
    requestSource: 'eyeball',
  };
  if (input.path) {
    filter.clientRequestPath = input.path;
  }
  const lists: AdaptiveFilter = { ...filter };
  if (input.traffic === 'human') {
    lists.verifiedBotCategory = '';
  } else if (input.traffic === 'bots') {
    lists.verifiedBotCategory_neq = '';
  }
  return { filter, lists };
}

function isoSeconds(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

// ── Transport ──────────────────────────────────────────────────────────────────

/** A GraphQL authorization refusal; the caller names the missing permission. */
class CloudflareAnalyticsAuthError extends Error {}

/** The reply body as JSON, or `null` when it is not JSON. */
function parseRecord(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function graphqlMessage(error: unknown): string {
  return isRecord(error) && typeof error.message === 'string' ? error.message : '';
}

function isAuthzError(error: unknown): boolean {
  return (
    (isRecord(error) && isRecord(error.extensions) && error.extensions.code === 'authz') ||
    graphqlMessage(error).toLowerCase().includes('not authorized')
  );
}

/**
 * POST one query to `{apiBaseUrl}/graphql` and read the zone's rows. The bearer goes only into
 * the header; every error text is scrubbed of it before it is thrown.
 */
async function postCloudflareGraphql<T>(
  fetchImpl: EmailFetch | undefined,
  bearer: string,
  apiBaseUrl: string,
  body: ZoneQuery | ZoneBreakdownQuery,
  read: (data: unknown) => T,
): Promise<T> {
  // Built outside the try, so an invalid CLOUDFLARE_API_HEADERS stops the command with cf's message.
  const api = cloudflareApiForToken(bearer, { apiBaseUrl, fetch: fetchImpl });
  const scrub = (value: string): string => value.split(bearer).join('[redacted]');
  let status = 0;
  let text: string;
  try {
    // A query only reads, so it is safe to repeat after a 5xx. The signal bounds the retries.
    text = await api.requestText('POST', '/graphql', {
      json: body,
      idempotent: true,
      deadlineMs: GRAPHQL_TIMEOUT_MS,
      signal: AbortSignal.timeout(GRAPHQL_TIMEOUT_MS),
      inspectResponse: (response) => {
        status = response.status;
        return response;
      },
    });
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      const message = error.messages[0]?.message;
      const detail = message ? `: ${scrub(message)}` : '';
      if (
        error.status === 401 ||
        error.status === 403 ||
        error.messages.some((entry) => entry.message.toLowerCase().includes('not authorized'))
      ) {
        throw new CloudflareAnalyticsAuthError(`Cloudflare refused the analytics query${detail}`);
      }
      // oxlint-disable-next-line preserve-caught-error -- The cause holds Cloudflare's unscrubbed messages, so only the scrubbed text leaves.
      throw new Error(`Cloudflare analytics answered ${error.status}${detail}`);
    }
    // oxlint-disable-next-line preserve-caught-error -- A transport error can carry the request, so only its scrubbed message leaves.
    throw new Error(
      scrub(
        `Cloudflare analytics request failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
  const record = parseRecord(text);
  const errors: ReadonlyArray<unknown> = Array.isArray(record?.errors) ? record.errors : [];
  const messages = errors.flatMap((error) => {
    const message = graphqlMessage(error);
    return message ? [scrub(message)] : [];
  });
  if (errors.some(isAuthzError)) {
    throw new CloudflareAnalyticsAuthError(
      scrub(`Cloudflare refused the analytics query${messages[0] ? `: ${messages[0]}` : ''}`),
    );
  }
  if (messages.length > 0 || !record) {
    throw new Error(
      scrub(`Cloudflare analytics answered ${status}${messages[0] ? `: ${messages[0]}` : ''}`),
    );
  }
  return read(record.data);
}

// ── Reply parsing ──────────────────────────────────────────────────────────────

type Row = { count: number; dimensions: Record<string, unknown> };

export type ZoneRows = {
  series: Array<Row>;
  pages: Array<Row>;
  countries: Array<Row>;
  devices: Array<Row>;
  browsers: Array<Row>;
  categories: Array<Row>;
  agents: Array<Row>;
};

function readZoneRows(data: unknown): ZoneRows {
  const read = zonePartReader(data);
  return {
    series: read('series'),
    pages: read('pages'),
    countries: read('countries'),
    devices: read('devices'),
    browsers: read('browsers'),
    categories: read('categories'),
    agents: read('agents'),
  };
}

function readBreakdownRows(data: unknown): Array<Row> {
  return zonePartReader(data)('breakdown');
}

/** Reads one named part of the zone reply, checking every row. */
function zonePartReader(data: unknown): (part: string) => Array<Row> {
  const viewer = isRecord(data) ? data.viewer : null;
  const zones = isRecord(viewer) ? viewer.zones : null;
  const zone: unknown = Array.isArray(zones) ? zones[0] : null;
  if (!isRecord(zone)) {
    throw new Error('Cloudflare returned no analytics for the zone.');
  }
  return (part: string): Array<Row> => {
    const value = zone[part];
    if (!Array.isArray(value)) {
      throw new Error('Cloudflare returned an unexpected analytics reply.');
    }
    return value.map((row: unknown) => {
      if (
        !isRecord(row) ||
        typeof row.count !== 'number' ||
        !Number.isFinite(row.count) ||
        !isRecord(row.dimensions)
      ) {
        throw new Error('Cloudflare returned an unexpected analytics reply.');
      }
      return { count: row.count, dimensions: row.dimensions };
    });
  };
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

// ── Folding ────────────────────────────────────────────────────────────────────

/** Start of the bucket a series row falls in, or `null` outside the window. */
function bucketOf(row: Row, window: CloudflareWindow): number | null {
  const stamp = text(row.dimensions.datetimeHour) || text(row.dimensions.date);
  if (!stamp) {
    return null;
  }
  // `date` is `YYYY-MM-DD`; `datetimeHour` is a full ISO time.
  const time = Date.parse(stamp.length === 10 ? `${stamp}T00:00:00Z` : stamp);
  if (!Number.isFinite(time)) {
    return null;
  }
  const size = window.bucketSeconds;
  return Math.floor(time / 1000 / size) * size;
}

/** Sum every zone's series rows into the window's buckets (hours fold into 6h for 7d). */
export function foldSeries(
  zones: ReadonlyArray<ZoneRows>,
  window: CloudflareWindow,
): Array<{ t: string; views: number }> {
  const index = new Map(window.buckets.map((bucket, position) => [bucket, position]));
  const views = window.buckets.map(() => 0);
  for (const zone of zones) {
    for (const row of zone.series) {
      const bucket = bucketOf(row, window);
      const position = bucket === null ? undefined : index.get(bucket);
      if (position !== undefined) {
        views[position] += row.count;
      }
    }
  }
  return window.buckets.map((bucket, position) => ({
    t: isoSeconds(new Date(bucket * 1000)),
    views: Math.round(views[position]),
  }));
}

/** Cloudflare's verified bot categories, mapped to the shared bot groups. */
function verifiedGroup(category: string): VisitBotGroup {
  const lower = category.toLowerCase();
  if (lower.startsWith('ai ')) {
    return 'ai';
  }
  if (lower.includes('search engine')) {
    return 'search';
  }
  if (lower.includes('monitoring')) {
    return 'monitor';
  }
  if (lower.includes('preview') || lower.includes('social')) {
    return 'social';
  }
  if (lower.includes('seo')) {
    return 'seo';
  }
  return 'other';
}

/** Page loads by bots, the top bot labels, and the page loads no bot check reached. */
export type AgentFold = {
  botViews: number;
  labels: CloudflareAnalyticsBody['bots']['labels'];
  uncheckedViews: number;
};

/**
 * Split page loads into humans and bots. A row is a bot when Cloudflare verified it or the
 * shared parser names it; the parser's label wins, so hosted and native labels match.
 * `agents` holds only the most common user agents: verified bots beyond it come from
 * `categories` under their category name, and unverified page loads beyond it are unchecked.
 */
export function foldAgents(zones: ReadonlyArray<ZoneRows>): AgentFold {
  const byLabel = new Map<string, Map<string, number>>();
  const add = (label: string, group: string, count: number) => {
    const groups = byLabel.get(label) ?? new Map<string, number>();
    groups.set(group, (groups.get(group) ?? 0) + count);
    byLabel.set(label, groups);
  };
  let botViews = 0;
  let uncheckedViews = 0;
  for (const zone of zones) {
    const seen = new Map<string, number>();
    for (const row of zone.agents) {
      const verified = text(row.dimensions.verifiedBotCategory);
      seen.set(verified, (seen.get(verified) ?? 0) + row.count);
      const parsed = parseUserAgent(text(row.dimensions.userAgent));
      if (!verified && !parsed.botLabel) {
        continue;
      }
      botViews += row.count;
      add(parsed.botLabel || verified, parsed.group || verifiedGroup(verified), row.count);
    }
    for (const row of zone.categories) {
      const category = text(row.dimensions.verifiedBotCategory);
      const rest = row.count - (seen.get(category) ?? 0);
      if (rest <= 0) {
        continue;
      }
      if (category) {
        botViews += rest;
        add(category, verifiedGroup(category), rest);
      } else if (zone.agents.length >= AGENT_LIMIT) {
        uncheckedViews += rest;
      }
    }
  }
  const labels: CloudflareAnalyticsBody['bots']['labels'] = [];
  for (const [key, groups] of byLabel) {
    let views = 0;
    let category = OTHER_BOTS_KEY;
    let categoryViews = -1;
    for (const [group, groupViews] of groups) {
      views += groupViews;
      if (groupViews > categoryViews) {
        category = group;
        categoryViews = groupViews;
      }
    }
    labels.push({ key, name: key, category, views: Math.round(views) });
  }
  labels.sort((a, b) => b.views - a.views || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const kept = labels.slice(0, BOT_LABEL_LIMIT);
  const rest = labels.slice(BOT_LABEL_LIMIT);
  if (rest.length > 0) {
    kept.push({
      key: OTHER_BOTS_KEY,
      name: 'Other bots',
      category: 'other',
      views: rest.reduce((sum, label) => sum + label.views, 0),
    });
  }
  return { botViews, labels: kept, uncheckedViews: Math.round(uncheckedViews) };
}

/** Merge one top list across zones and keep the biggest entries. */
function foldTop(
  zones: ReadonlyArray<ZoneRows>,
  part: 'pages' | 'countries' | 'devices' | 'browsers',
  field: string,
): Array<{ value: string; views: number }> {
  const totals = new Map<string, number>();
  for (const zone of zones) {
    for (const row of zone[part]) {
      const value = text(row.dimensions[field]);
      totals.set(value, (totals.get(value) ?? 0) + row.count);
    }
  }
  return [...totals]
    .map(([value, views]) => ({ value, views: Math.round(views) }))
    .sort((a, b) => b.views - a.views || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0))
    .slice(0, TOP_LIMIT);
}

// ── Command ────────────────────────────────────────────────────────────────────

type ZoneTarget = { id: string; name: string; hosts: Array<string> };

/** The zones that serve the app's hosts, the hosts left out, and the session to read them with. */
type ZoneScope = {
  zones: Array<ZoneTarget>;
  skipped: CloudflareAnalyticsBody['skipped'];
  bearer: string;
  session: 'oauth' | 'api-token';
};

/** Read the zone analytics for the app's hosts and shape them into one body. */
export async function readCloudflareAnalytics(
  input: CloudflareAnalyticsInput,
): Promise<CloudflareAnalyticsBody> {
  const scope = await readZoneScope(input);
  const { zones, skipped } = scope;
  const window = cloudflareWindow(input.range, input.now);
  const rows: Array<ZoneRows> = [];
  for (const zone of zones) {
    const body = buildZoneQuery({
      zoneTag: zone.id,
      range: input.range,
      window,
      hosts: zone.hosts,
      path: input.path,
      traffic: input.traffic,
      topLimit: zones.length > 1 ? MERGE_TOP_LIMIT : TOP_LIMIT,
    });
    rows.push(await queryZone(input, scope, zone, body, readZoneRows));
  }

  const series = foldSeries(rows, window);
  const views = series.reduce((sum, point) => sum + point.views, 0);
  const bots = foldAgents(rows);
  const botViews = Math.min(views, Math.round(bots.botViews));
  return {
    source: 'cloudflare',
    workerName: input.workerName,
    range: input.range,
    from: isoSeconds(window.from),
    to: isoSeconds(window.to),
    bucketSeconds: window.bucketSeconds,
    estimated: true,
    pageLoadsOnly: true,
    hosts: zones.flatMap((zone) => zone.hosts),
    zones,
    skipped,
    filter: {
      host: input.host ? normalizeHost(input.host) : null,
      path: input.path || null,
      traffic: input.traffic,
    },
    totals: { views, humanViews: views - botViews, botViews },
    series,
    bots: { labels: bots.labels, uncheckedViews: Math.min(views - botViews, bots.uncheckedViews) },
    topPages: foldTop(rows, 'pages', 'clientRequestPath').map(({ value, views: count }) => ({
      path: value,
      views: count,
    })),
    countries: foldTop(rows, 'countries', 'clientCountryName').map(({ value, views: count }) => ({
      code: value,
      views: count,
    })),
    devices: foldTop(rows, 'devices', 'clientDeviceType').map(({ value, views: count }) => ({
      device: value,
      views: count,
    })),
    browsers: foldTop(rows, 'browsers', 'userAgentBrowser').map(({ value, views: count }) => ({
      browser: value,
      views: count,
    })),
  };
}

/**
 * `--by` for a direct Cloudflare deploy: page loads grouped on path, user agent, or both,
 * merged across zones, most page loads first.
 */
export async function readCloudflareBreakdown(
  input: CloudflareAnalyticsInput & { by: ReadonlyArray<AnalyticsBreakdownColumn>; limit: number },
): Promise<CloudflareBreakdownBody> {
  const scope = await readZoneScope(input);
  const { zones, skipped } = scope;
  const window = cloudflareWindow(input.range, input.now);
  const totals = new Map<string, { path: string; userAgent: string; views: number }>();
  const zoneLimit = zones.length > 1 ? MERGE_TOP_LIMIT : input.limit;
  let partial = false;
  for (const zone of zones) {
    const body = buildZoneBreakdownQuery({
      zoneTag: zone.id,
      window,
      hosts: zone.hosts,
      path: input.path,
      traffic: input.traffic,
      by: input.by,
      // As for the top lists, a row just below the cut in every zone can still lead the merge.
      limit: zoneLimit,
    });
    const zoneRows = await queryZone(input, scope, zone, body, readBreakdownRows);
    // A merge only adds up what each zone listed; a zone that filled its list may hold more.
    if (zones.length > 1 && zoneRows.length >= zoneLimit) {
      partial = true;
    }
    for (const row of zoneRows) {
      const path = text(row.dimensions.clientRequestPath);
      const userAgent = text(row.dimensions.userAgent);
      const key = `${path}\n${userAgent}`;
      const entry = totals.get(key) ?? { path, userAgent, views: 0 };
      entry.views += row.count;
      totals.set(key, entry);
    }
  }
  const byPath = input.by.includes('path');
  const byAgent = input.by.includes('userAgent');
  const rows = [...totals.values()]
    .map((entry) => ({ ...entry, views: Math.round(entry.views) }))
    .sort(
      (a, b) =>
        b.views - a.views || compareText(a.path, b.path) || compareText(a.userAgent, b.userAgent),
    )
    .slice(0, input.limit)
    .map((entry) => ({
      ...(byPath ? { path: entry.path } : {}),
      ...(byAgent ? { userAgent: entry.userAgent } : {}),
      views: entry.views,
    }));
  return {
    source: 'cloudflare',
    workerName: input.workerName,
    range: input.range,
    from: isoSeconds(window.from),
    to: isoSeconds(window.to),
    estimated: true,
    pageLoadsOnly: true,
    hosts: zones.flatMap((zone) => zone.hosts),
    zones,
    skipped,
    filter: {
      host: input.host ? normalizeHost(input.host) : null,
      path: input.path || null,
      traffic: input.traffic,
    },
    by: [...input.by],
    limit: input.limit,
    rows,
    ...(partial ? { partial: true as const } : {}),
  };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Post one zone's query; errors name the zone and, for a refusal, the permission to add. */
async function queryZone<T>(
  input: CloudflareAnalyticsInput,
  scope: ZoneScope,
  zone: ZoneTarget,
  body: ZoneQuery | ZoneBreakdownQuery,
  read: (data: unknown) => T,
): Promise<T> {
  const scrub = (value: string): string => value.split(scope.bearer).join('[redacted]');
  try {
    return await postCloudflareGraphql(input.fetchImpl, scope.bearer, input.apiBaseUrl, body, read);
  } catch (error) {
    const message = scrub(error instanceof Error ? error.message : String(error));
    if (error instanceof CloudflareAnalyticsAuthError) {
      const next = scope.session === 'api-token' ? TOKEN_PERMISSION : RELOGIN;
      // oxlint-disable-next-line preserve-caught-error -- The message is already scrubbed of the token; the cause is not.
      throw new Error(`project: ${message} for zone ${zone.name}. To read analytics, ${next}.`);
    }
    // oxlint-disable-next-line preserve-caught-error -- The message is already scrubbed of the token; the cause is not.
    throw new Error(`project: ${message} (zone ${zone.name}).`);
  }
}

/** Check the app's hosts and session, then find the zone of every host. */
async function readZoneScope(input: CloudflareAnalyticsInput): Promise<ZoneScope> {
  const skipped: CloudflareAnalyticsBody['skipped'] = (input.wildcardRoutes ?? []).map(
    (pattern) => ({ host: pattern, reason: 'a wildcard route names no single host' }),
  );
  const known = unique([...input.customDomains, ...input.routeHosts].map(normalizeHost));
  // Zone analytics filter by host, not path, so a route limited to a path would count pages the
  // app does not serve. Its host counts only when a custom domain or a whole-host route has it.
  // Neither proves the app serves every path: a more specific route can send some paths to
  // another Worker, so the terminal output and the guide say the count covers the whole host.
  const partial = (input.partialRoutes ?? []).filter(
    (route) => !known.includes(normalizeHost(route.host)),
  );
  for (const route of partial) {
    skipped.push({
      host: route.pattern,
      reason: `the route covers only ${route.path}, and zone analytics count the whole host`,
    });
  }
  if (known.length === 0) {
    throw new Error(
      partial.length === 0
        ? NO_HOSTS
        : `project: Every zone route of this app covers only part of a host (${partial.map((route) => route.pattern).join(', ')}). Cloudflare zone analytics count a whole host, so they cannot show this app's pages alone.`,
    );
  }
  let hosts = known;
  if (input.host) {
    const wanted = normalizeHost(input.host);
    if (!known.includes(wanted)) {
      throw new Error(
        `project: --host '${input.host}' is not one of this app's hosts: ${known.join(', ')}.`,
      );
    }
    hosts = [wanted];
  }

  const session = await readSession(input);
  const bearer = await (
    input.readBearer ?? (() => runWranglerAuthToken(input.runWrangler, input.configPath))
  )().catch(() => null);
  if (!bearer) {
    throw new Error(
      'project: Could not read the Cloudflare session. Run `void cloudflare login`, or set CLOUDFLARE_API_TOKEN.',
    );
  }
  const scrub = (value: string): string => value.split(bearer).join('[redacted]');

  const zones: Array<ZoneTarget> = [];
  const reads = new Map<string, Promise<ZoneByNameRead>>();
  for (const host of hosts) {
    const found = await findZone(input, bearer, host, reads);
    if ('reason' in found) {
      skipped.push({ host, reason: found.reason });
      continue;
    }
    const zone = zones.find((entry) => entry.id === found.id);
    if (zone) {
      zone.hosts.push(host);
    } else {
      zones.push({ id: found.id, name: found.name, hosts: [host] });
    }
  }
  if (zones.length === 0) {
    const reasons = skipped.map((entry) => `${entry.host}: ${entry.reason}`).join('; ');
    throw new Error(
      scrub(
        `project: No Cloudflare zone in account ${input.accountId} serves this app's hosts (${reasons}).${session === 'api-token' ? ` If the zone is there, the API token needs Zone → Zone → Read and Zone → Analytics → Read.` : ''}`,
      ),
    );
  }

  return { zones, skipped, bearer, session };
}

/**
 * Gate the session before any token is borrowed. An OAuth login must carry `analytics.read`;
 * an API token's permissions cannot be listed, so its query fails and names the permission;
 * a Global API Key has no bearer, so it is refused by name.
 */
async function readSession(input: CloudflareAnalyticsInput): Promise<'oauth' | 'api-token'> {
  const result = await Promise.resolve(
    input.runWrangler({ type: 'auth.whoami', configPath: input.configPath }, { capture: true }),
  ).catch(() => null);
  const who = result && result.status === 0 ? parseWhoamiJson(result.data) : null;
  if (!who || !who.loggedIn) {
    throw new Error('project: Not logged in to Cloudflare. Run `void cloudflare login`.');
  }
  if (who.authType === 'Global API Key') {
    throw new Error(
      'project: The Cloudflare session is a Global API Key (CLOUDFLARE_API_KEY), which has no bearer to read analytics with. Unset CLOUDFLARE_API_KEY, then run `void cloudflare login` or set CLOUDFLARE_API_TOKEN to a token with Zone → Analytics → Read.',
    );
  }
  if (who.authType === undefined || who.authType === 'OAuth Token') {
    // A missing `authType` is an older payload shape: keep the scope gate (fail closed).
    if (!(who.tokenPermissions ?? []).includes(ANALYTICS_READ_SCOPE)) {
      throw new Error(
        `project: The Cloudflare login lacks ${ANALYTICS_READ_SCOPE}. To read analytics, ${RELOGIN}.`,
      );
    }
    return 'oauth';
  }
  return 'api-token';
}

/** The full zone of the pinned account that serves `host`, or why there is none. */
async function findZone(
  input: CloudflareAnalyticsInput,
  bearer: string,
  host: string,
  reads: Map<string, Promise<ZoneByNameRead>>,
): Promise<{ id: string; name: string } | { reason: string }> {
  for (const candidate of zoneCandidates(host)) {
    // Hosts in one zone share their parent names; ask once per name.
    let pending = reads.get(candidate);
    if (!pending) {
      pending = readZoneByName(input.fetchImpl, bearer, candidate, input.apiBaseUrl, {
        strict: true,
      });
      reads.set(candidate, pending);
    }
    const read = await pending;
    if (read.status === 'failed') {
      const first = read.response.errors[0];
      throw new Error(
        `project: Could not look up the Cloudflare zone of ${host}: Cloudflare answered ${read.response.status}${first?.message ? ` — ${first.message}` : ''}.`,
      );
    }
    if (read.status === 'malformed') {
      throw new Error(`project: Cloudflare returned an unexpected zone record for ${candidate}.`);
    }
    if (read.status === 'missing') {
      continue;
    }
    const kind = classifyZone(read.zone, input.accountId);
    if (kind === 'other-account') {
      return { reason: `zone ${read.zone.name} belongs to another account` };
    }
    if (kind === 'partial') {
      return {
        reason: `zone ${read.zone.name} is a ${read.zone.type ?? 'partial'} zone, not a full one`,
      };
    }
    return { id: read.zone.id, name: read.zone.name };
  }
  return { reason: 'no zone found' };
}

function normalizeHost(host: string): string {
  const trimmed = host.trim().toLowerCase();
  return trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
}

function unique(values: ReadonlyArray<string>): Array<string> {
  return [...new Set(values.filter(Boolean))];
}
