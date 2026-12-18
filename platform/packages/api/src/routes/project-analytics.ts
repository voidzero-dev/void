import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import { deadline, mapPool, retry, within } from '@void/deploy-core/async';
import { VISIT_RANGES, isVisitRangeId } from '@void/edge/visit-analytics';
import type { VisitRangeId } from '@void/edge/visit-analytics';
import { platformProjectHostnames, readPlatformApplication } from '@void/platform';
import { eq, sql as drizzleSql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { readInsightsBody } from '../analytics/insights/report-read.ts';
import {
  INSIGHT_REPORTS,
  INSIGHT_REPORT_FILTERS,
  isInsightReport,
  refusedReportFilter,
} from '../analytics/insights/report-types.ts';
import { PeopleRangeError, readPeopleBody } from '../analytics/people/read.ts';
import { PeopleRootUnavailableError, savePeopleSetting } from '../analytics/people/settings.ts';
import type { ProjectPeopleSettingsBody } from '../analytics/people/settings.ts';
import {
  EMPTY_VISIT_ROWS,
  VISIT_BREAKDOWN_DEFAULT_LIMIT,
  VISIT_BREAKDOWN_MAX_LIMIT,
  buildVisitBody,
  buildVisitBreakdownBody,
  buildVisitBreakdownQuery,
  buildVisitQueries,
  isVisitTraffic,
  parseVisitBreakdownBy,
  sliceVisitBreakdownBody,
  visitWindow,
} from '../analytics/visit-queries.ts';
import type {
  ProjectAnalyticsBody,
  ProjectAnalyticsBreakdownBody,
  ProjectAnalyticsSettingsBody,
  VisitQuery,
  VisitQueryName,
  VisitRows,
  VisitTraffic,
} from '../analytics/visit-queries.ts';
import { apiError } from '../api-error.ts';
import {
  CACHE_MAX_BODY_BYTES,
  DEFAULT_RATE_LIMIT_SECONDS,
} from '../cloudflare-read-budget-store.ts';
import {
  analyticsEngineQueryLimit,
  busyResponse,
  readBudgetFor,
} from '../cloudflare-read-budget.ts';
import type { CachedBody } from '../cloudflare-read-budget.ts';
import type { Db } from '../db.ts';
import { getDomainsByProjectId } from '../db/domains.ts';
import { isDevBypass } from '../env.ts';
import type { ApiEnv } from '../env.ts';
import { projectAccess } from '../middleware/project-access.ts';
import { ProjectNotFoundError, projectAccessErrorResponse } from '../project-access.ts';
import { parseRetryAfter } from '../retry-after.ts';
import { projectAnalyticsOffKey } from '../routing-records.ts';
import { projects } from '../schema.ts';
import type { Project } from '../types.ts';
import { requireProjectRouteCapability } from './project-access.ts';
import { getRequestsDataset, queryAnalyticsEngine } from './usage.ts';

const DEFAULT_RANGE: VisitRangeId = '7d';
const DEFAULT_TRAFFIC: VisitTraffic = 'human';
const MAX_PATH_BYTES = 1024;
const QUERY_CONCURRENCY = 3;
/**
 * The bound for one visit read: all its queries, fetches and body reads. A
 * healthy read takes a few seconds. It stays under the 30 s refresh lease
 * (`REFRESH_LEASE_MS`), so a stalled read gives up before a second caller may
 * start refreshing the same report.
 */
export const VISIT_QUERIES_TIMEOUT_MS = 25_000;
const KV_RETRY_DELAYS_MS = [100, 400];

type VisitParameterError =
  | 'invalid_report'
  | 'invalid_range'
  | 'invalid_traffic'
  | 'invalid_path'
  | 'invalid_host'
  | 'invalid_by'
  | 'invalid_limit';

function badParam(context: Context<ApiEnv>, code: VisitParameterError, message: string) {
  return apiError(context, 400, code, message);
}

function isControlCharacter(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/**
 * A path filter: starts with `/`, at most 1024 bytes of UTF-8, no control characters, and no
 * `'` or `\`. The path goes into Analytics Engine SQL as a string literal, and that SQL has no
 * escape: it refuses any literal holding either character with a 422 (design doc 0107, Phase 0
 * check 7). Refusing them here answers 400 instead of failing the query.
 * Recorded paths never hold `\` (URL parsing turns it into `/`).
 */
function validPath(path: string): boolean {
  if (!path.startsWith('/') || new TextEncoder().encode(path).length > MAX_PATH_BYTES) {
    return false;
  }
  for (let index = 0; index < path.length; index++) {
    const code = path.charCodeAt(index);
    if (isControlCharacter(code) || path[index] === "'" || path[index] === '\\') {
      return false;
    }
  }
  return true;
}

/** The hosts dispatch can record for this project: platform host, workers.dev alias, custom domains. */
async function projectHosts(
  db: Db,
  env: ApiEnv['Bindings'],
  project: Project,
): Promise<Array<string>> {
  const domains = await getDomainsByProjectId(db, project.id);
  return [
    ...new Set(
      [
        ...platformProjectHostnames(project, readPlatformApplication(env)),
        ...domains.map((domain) => domain.hostname),
      ].map((host) => host.toLowerCase()),
    ),
  ];
}

class AnalyticsUnavailableError extends Error {}

/** Cloudflare answered 429. */
class AnalyticsRateLimitedError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super('Analytics Engine rate limited');
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function runVisitQuery(
  env: ApiEnv['Bindings'],
  sql: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<Record<string, unknown>>> {
  let text: string;
  try {
    text = await queryAnalyticsEngine(env.CF_ACCOUNT_ID, env.CF_API_TOKEN, sql, {
      signal,
      inspectResponse: async (response) => {
        if (response.status !== 429) {
          return response;
        }
        // A documented rejection of this one query fails the read like any other
        // Analytics Engine error. Any other 429 may be the token's limit. Reading
        // the body never throws, so a broken body cannot hide a confirmed 429.
        const queryLimit = await analyticsEngineQueryLimit(response);
        if (queryLimit !== undefined) {
          throw new AnalyticsUnavailableError(`Analytics Engine rejected the query: ${queryLimit}`);
        }
        throw new AnalyticsRateLimitedError(
          parseRetryAfter(response.headers.get('Retry-After'), DEFAULT_RATE_LIMIT_SECONDS),
        );
      },
    });
  } catch (error) {
    if (error instanceof AnalyticsUnavailableError || error instanceof AnalyticsRateLimitedError) {
      throw error;
    }
    if (error instanceof CloudflareApiError) {
      // Only the status: the body can carry the query and account details.
      throw new AnalyticsUnavailableError(`Analytics Engine returned HTTP ${error.status}`);
    }
    throw new AnalyticsUnavailableError('Analytics Engine request failed', { cause: error });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new AnalyticsUnavailableError('Analytics Engine returned non-JSON', { cause: error });
  }
  const data: unknown = json && typeof json === 'object' ? (json as { data?: unknown }).data : null;
  if (!Array.isArray(data)) {
    throw new AnalyticsUnavailableError('Analytics Engine returned no data array');
  }
  return data.filter(
    (row): row is Record<string, unknown> => row !== null && typeof row === 'object',
  );
}

/**
 * Runs the queries three at a time. The first error stops every query not yet
 * started, so a 429 does not spend more calls on a blocked token.
 *
 * A token 429 ends the set at once: the queries still running are aborted and
 * the error is thrown without waiting for them, so the route records the
 * block and answers stale or busy right away. Other errors wait for the
 * running queries, so a 429 among them still wins and the stale copy is
 * served. `VISIT_QUERIES_TIMEOUT_MS` bounds the whole set (fetches and body
 * reads); past it the queries are aborted and the read fails as unavailable.
 */
async function runVisitQueries(
  env: ApiEnv['Bindings'],
  queries: ReadonlyArray<VisitQuery>,
): Promise<Map<VisitQueryName, ReadonlyArray<Record<string, unknown>>>> {
  const rateLimited = new AbortController();
  using stop = deadline(VISIT_QUERIES_TIMEOUT_MS, {
    parent: rateLimited.signal,
    reason: () =>
      new AnalyticsUnavailableError(
        `Analytics Engine queries did not finish within ${VISIT_QUERIES_TIMEOUT_MS / 1000} s`,
      ),
  });
  let failure: { error: unknown } | undefined;
  const rows = await within(stop, (signal) =>
    mapPool(
      queries,
      async (query) => {
        // After any error no new query starts; its rows are never read.
        if (failure) {
          return [];
        }
        try {
          return await runVisitQuery(env, query.sql, signal);
        } catch (error) {
          if (error instanceof AnalyticsRateLimitedError) {
            rateLimited.abort(error);
            throw error;
          }
          failure ??= { error };
          return [];
        }
      },
      { concurrency: QUERY_CONCURRENCY, signal },
    ),
  );
  if (failure) {
    throw failure.error;
  }
  return new Map(queries.map((query, index) => [query.name, rows[index]]));
}

/** One key per project, dataset, filter and host list. Hosts change the referrer list. */
async function visitCacheKey(parts: ReadonlyArray<unknown>): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(['v1', ...parts])),
  );
  let hex = '';
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

function cachedBody<Body extends object>(copy: CachedBody): Body | null {
  const body = copy.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Body) : null;
}

/**
 * The last copy marked stale, or 503 busy when there is none. The setting
 * stays current. `shape` turns the cached body into this request's answer.
 */
function staleAnswer<Body extends object>(
  context: Context<ApiEnv>,
  retryAfterSeconds: number,
  copy: CachedBody | undefined,
  live: { enabled: boolean; settingPending: boolean },
  shape: (body: Body) => Body = (body) => body,
): Response {
  const body = copy ? cachedBody<Body>(copy) : null;
  if (!body || !copy) {
    return busyResponse(context, retryAfterSeconds);
  }
  const answer = {
    ...shape(body),
    ...live,
    stale: {
      cachedAt: new Date(copy.cachedAt).toISOString(),
      reason: 'rate_limited',
      retryAfterSeconds,
    },
  };
  return context.json(answer, 200, { 'Cache-Control': 'private, no-store' });
}

/** A fresh cached copy with the current setting, or null when there is none. */
function freshAnswer<Body extends object>(
  context: Context<ApiEnv>,
  copy: CachedBody,
  live: { enabled: boolean; settingPending: boolean },
  shape: (body: Body) => Body = (body) => body,
): Response | null {
  const body = cachedBody<Body>(copy);
  if (!body) {
    return null;
  }
  const age = Math.max(0, Math.floor((Date.now() - copy.cachedAt) / 1000));
  return context.json({ ...shape(body), ...live }, 200, {
    'Cache-Control': `private, max-age=${Math.max(0, 60 - age)}`,
  });
}

type VisitFilters = Readonly<{
  range: VisitRangeId;
  traffic: VisitTraffic;
  /** `PLATFORM_RUNTIME_LOGS=minimal`: paths and user agents are not recorded. */
  pathsHidden: boolean;
  path: string | null;
}>;

/** Reads `range`, `traffic` and `path`, shared by the visit reads. */
function readVisitFilters(context: Context<ApiEnv>): VisitFilters | Response {
  const range = context.req.query('range') || DEFAULT_RANGE;
  if (!isVisitRangeId(range)) {
    return badParam(context, 'invalid_range', 'Use one of 24h, 7d, 30d or 90d.');
  }
  const traffic = context.req.query('traffic') || DEFAULT_TRAFFIC;
  if (!isVisitTraffic(traffic)) {
    return badParam(context, 'invalid_traffic', 'Use one of human, bots or all.');
  }
  const pathsHidden = context.env.PLATFORM_RUNTIME_LOGS === 'minimal';
  const path = context.req.query('path') || null;
  if (path !== null) {
    if (pathsHidden) {
      return badParam(
        context,
        'invalid_path',
        'This platform does not record page paths, so it cannot filter by one.',
      );
    }
    if (!validPath(path)) {
      return badParam(
        context,
        'invalid_path',
        'Use a path that starts with "/", has no control characters, quotes or backslashes, and is at most 1024 bytes.',
      );
    }
  }
  return { range, traffic, pathsHidden, path };
}

type VisitScope = Readonly<{
  hosts: Array<string>;
  host: string | null;
  setting: { enabled: boolean; settingPending: boolean };
}>;

/** The project's hosts, the checked `host` filter and the current setting. */
async function readVisitScope(
  context: Context<ApiEnv>,
  project: Project,
): Promise<VisitScope | Response> {
  const [hosts, setting] = await Promise.all([
    projectHosts(context.get('db'), context.env, project),
    effectiveAnalyticsSetting(context.env.ROUTING, project.id, project.analytics_enabled),
  ]);
  const host = context.req.query('host')?.toLowerCase() || null;
  if (host !== null && !hosts.includes(host)) {
    return badParam(
      context,
      'invalid_host',
      `Use one of this project's hosts: ${hosts.join(', ')}.`,
    );
  }
  return { hosts, host, setting };
}

/** `limit` for the breakdown: a whole number from 1 to 1000, default 100. */
function parseBreakdownLimit(value: string | undefined): number | null {
  if (value === undefined || value === '') {
    return VISIT_BREAKDOWN_DEFAULT_LIMIT;
  }
  if (value.length > String(VISIT_BREAKDOWN_MAX_LIMIT).length) {
    return null;
  }
  for (const char of value) {
    if (char < '0' || char > '9') {
      return null;
    }
  }
  const limit = Number(value);
  return limit >= 1 && limit <= VISIT_BREAKDOWN_MAX_LIMIT ? limit : null;
}

class AnalyticsSettingUnavailableError extends Error {}

/** Puts (off) or deletes (on) the marker, with retries. Throws AnalyticsSettingUnavailableError. */
async function writeAnalyticsMarker(
  routing: KVNamespace,
  projectId: string,
  enabled: boolean,
): Promise<void> {
  const key = projectAnalyticsOffKey(projectId);
  try {
    await retry(() => (enabled ? routing.delete(key) : routing.put(key, '1')), {
      delays: KV_RETRY_DELAYS_MS,
      retryOn: () => true,
    });
  } catch (error) {
    throw new AnalyticsSettingUnavailableError('analytics marker write failed', { cause: error });
  }
}

/**
 * Removes the off marker after `analytics_enabled = true` has committed. It runs
 * under the project row lock and checks the committed value again, so a
 * concurrent "off" that committed in between keeps its marker.
 */
async function publishCommittedAnalyticsOn(
  db: Db,
  routing: KVNamespace,
  projectId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ enabled: projects.analytics_enabled })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('update')
      .limit(1);
    if (row?.enabled) {
      await writeAnalyticsMarker(routing, projectId, true);
    }
  });
}

/**
 * The setting dispatch acts on. Dispatch reads only the ROUTING off marker. A
 * change that failed part way ("on" committed but the marker delete failed, or
 * "off" wrote the marker but its commit failed) leaves the column on with the
 * marker there; that is reported as off with `settingPending`. A saved "off"
 * needs no KV read: its marker is written before the column commits. When the
 * marker cannot be read, the saved setting is reported, so a KV hiccup does not
 * fail the whole read.
 */
async function effectiveAnalyticsSetting(
  routing: KVNamespace,
  projectId: string,
  saved: boolean,
): Promise<{ enabled: boolean; settingPending: boolean }> {
  if (!saved) {
    return { enabled: false, settingPending: false };
  }
  let marker: string | null;
  try {
    marker = await routing.get(projectAnalyticsOffKey(projectId));
  } catch (error) {
    console.warn(`[analytics] off marker read failed for project ${projectId}`, error);
    return { enabled: true, settingPending: false };
  }
  return marker === null
    ? { enabled: true, settingPending: false }
    : { enabled: false, settingPending: true };
}

function analyticsUnavailable(context: Context<ApiEnv>) {
  return apiError(
    context,
    503,
    'analytics_unavailable',
    'Analytics is unavailable right now. Try again in a minute.',
  );
}

/** `{"enabled": boolean}` of a switch route, or its 400. */
async function readEnabledBody(context: Context<ApiEnv>): Promise<boolean | Response> {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return apiError(context, 400, 'invalid_json', 'Send a JSON body such as {"enabled":false}.');
  }
  const enabled =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).enabled
      : undefined;
  if (typeof enabled !== 'boolean') {
    return apiError(context, 400, 'invalid_request', 'Set "enabled" to true or false.');
  }
  return enabled;
}

const projectAnalytics = new Hono<ApiEnv>()
  .get('/:id/analytics', projectAccess('read'), async (context) => {
    const access = context.get('projectAccess');
    const projectId = access.project.id;

    const report = context.req.query('report') || null;
    if (report !== null && !isInsightReport(report)) {
      return badParam(context, 'invalid_report', `Use one of ${INSIGHT_REPORTS.join(', ')}.`);
    }
    const filters = readVisitFilters(context);
    if (filters instanceof Response) {
      return filters;
    }
    const { range: rangeParam, traffic: trafficParam, pathsHidden, path } = filters;
    if (report !== null && path !== null) {
      return badParam(
        context,
        'invalid_path',
        'A report covers the whole project. Leave out report to see one page with path, or write a custom report.',
      );
    }
    // A report refuses a filter it cannot apply; one it takes is applied to its numbers.
    const trafficGiven = Boolean(context.req.query('traffic'));
    if (report !== null) {
      const refused = refusedReportFilter(
        report,
        context.req.query('host') || null,
        trafficGiven ? trafficParam : null,
      );
      if (refused) {
        return badParam(context, refused.code, refused.message);
      }
    }
    const traffic =
      report === null || trafficGiven ? trafficParam : INSIGHT_REPORT_FILTERS[report].traffic[0];

    // People comes from people_stats alone: no hosts query, no KV read, no Cloudflare call.
    if (report === 'people') {
      try {
        const body = await readPeopleBody(
          context.get('db'),
          access.project,
          rangeParam,
          Date.now(),
          pathsHidden,
        );
        return context.json(body, 200, { 'Cache-Control': 'private, max-age=60' });
      } catch (error) {
        if (!(error instanceof PeopleRangeError)) {
          throw error;
        }
        return badParam(context, 'invalid_range', error.message);
      }
    }

    const scope = await readVisitScope(context, access.project);
    if (scope instanceof Response) {
      return scope;
    }
    const { hosts, host: hostParam, setting } = scope;

    // Without a path the overview and every report come from the Insights rollups in
    // Postgres: no Cloudflare call and no read budget (design doc 0107 D13).
    if (path === null) {
      const body = await readInsightsBody({
        db: context.get('db'),
        env: context.env,
        projectId,
        report,
        range: rangeParam,
        traffic,
        host: hostParam,
        hosts,
        pathsHidden,
        enabled: setting.enabled,
        settingPending: setting.settingPending,
        people: pathsHidden ? null : access.project,
        now: Date.now(),
      });
      return context.json(body, 200, { 'Cache-Control': 'private, max-age=60' });
    }

    // With a path: the live per-page report, as before (capped by the user read budget).

    const window = visitWindow(VISIT_RANGES[rangeParam], new Date());
    const bodyInput = {
      projectId,
      range: rangeParam,
      window,
      ...setting,
      pathsHidden,
      hosts,
      filter: { host: hostParam, path, traffic: trafficParam },
    };
    const headers = { 'Cache-Control': 'private, max-age=60' };

    // Dev bypass: skip the slow Analytics Engine API, as the usage routes do.
    if (isDevBypass(context.env)) {
      const body: ProjectAnalyticsBody = buildVisitBody({ ...bodyInput, rows: EMPTY_VISIT_ROWS });
      return context.json(body, 200, headers);
    }

    const dataset = getRequestsDataset(context.env);
    const queries = buildVisitQueries({
      dataset,
      projectId,
      window,
      host: hostParam,
      path,
      traffic: trafficParam,
      pathsHidden,
      referrerLimit: 10 + hosts.length,
    });
    const cacheKey = await visitCacheKey([
      projectId,
      dataset,
      rangeParam,
      trafficParam,
      hostParam,
      path,
      pathsHidden,
      [...hosts].sort(),
    ]);
    // The setting is always current; only the numbers come from a cached copy.
    const live = { enabled: setting.enabled, settingPending: setting.settingPending };

    const budget = readBudgetFor(context);
    const begun = await budget.begin(queries.length, 'rest', cacheKey);
    if (begun.status === 'fresh') {
      const answer = freshAnswer<ProjectAnalyticsBody>(context, begun, live);
      if (answer) {
        return answer;
      }
    }
    if (begun.status === 'refused') {
      return staleAnswer<ProjectAnalyticsBody>(context, begun.retryAfterSeconds, begun.stale, live);
    }

    let results: Map<VisitQueryName, ReadonlyArray<Record<string, unknown>>>;
    try {
      results = await runVisitQueries(context.env, queries);
    } catch (error) {
      if (error instanceof AnalyticsRateLimitedError) {
        console.warn(
          `[analytics] Cloudflare rate limited the visit queries for project ${projectId}`,
        );
        const limited = await budget.rateLimited(error.retryAfterSeconds, cacheKey);
        return staleAnswer<ProjectAnalyticsBody>(
          context,
          limited.retryAfterSeconds,
          limited.stale,
          live,
        );
      }
      if (!(error instanceof AnalyticsUnavailableError)) {
        throw error;
      }
      console.error(`[analytics] visit query failed for project ${projectId}: ${error.message}`);
      return analyticsUnavailable(context);
    }

    const rows: VisitRows = {
      series: results.get('series') ?? [],
      pages: pathsHidden ? null : (results.get('pages') ?? []),
      referrers: pathsHidden ? null : (results.get('referrers') ?? []),
      countries: results.get('countries') ?? [],
      devices: results.get('devices') ?? [],
      browsers: results.get('browsers') ?? [],
    };
    const body: ProjectAnalyticsBody = buildVisitBody({ ...bodyInput, rows });
    await budget.store(cacheKey, body);
    return context.json(body, 200, headers);
  })

  // Views grouped by page path, raw user agent or both. One query from the
  // same read budget and cache as /analytics, under its own cache key. It
  // always reads the largest limit and caches that body, so every `limit`
  // shares one read and one copy; each answer is that copy sliced to `limit`.
  // A thousand long paths and user agents can pass the cache's size cap, so
  // the least viewed rows are cut until the body fits and is always cached.
  .get('/:id/analytics/breakdown', projectAccess('read'), async (context) => {
    const access = context.get('projectAccess');
    const projectId = access.project.id;

    const by = parseVisitBreakdownBy(context.req.query('by') ?? '');
    if (by === null) {
      return badParam(context, 'invalid_by', 'Use one of path, userAgent or path,userAgent.');
    }
    const filters = readVisitFilters(context);
    if (filters instanceof Response) {
      return filters;
    }
    const limit = parseBreakdownLimit(context.req.query('limit'));
    if (limit === null) {
      return badParam(
        context,
        'invalid_limit',
        `Use a whole number from 1 to ${VISIT_BREAKDOWN_MAX_LIMIT}.`,
      );
    }
    const scope = await readVisitScope(context, access.project);
    if (scope instanceof Response) {
      return scope;
    }

    const { range, traffic, pathsHidden, path } = filters;
    const { hosts, host, setting } = scope;
    const window = visitWindow(VISIT_RANGES[range], new Date());
    const bodyInput = {
      projectId,
      range,
      window,
      by,
      limit,
      ...setting,
      pathsHidden,
      hosts,
      filter: { host, path, traffic },
      maxBytes: CACHE_MAX_BODY_BYTES,
    };
    const headers = { 'Cache-Control': 'private, max-age=60' };

    // Minimal runtime logs record no path or user agent, so there is nothing
    // to group. Rows from before the switch are not read, as on /analytics.
    if (pathsHidden) {
      const body: ProjectAnalyticsBreakdownBody = buildVisitBreakdownBody({
        ...bodyInput,
        rows: null,
      });
      return context.json(body, 200, headers);
    }
    if (isDevBypass(context.env)) {
      const body: ProjectAnalyticsBreakdownBody = buildVisitBreakdownBody({
        ...bodyInput,
        rows: [],
      });
      return context.json(body, 200, headers);
    }

    const dataset = getRequestsDataset(context.env);
    const query = buildVisitBreakdownQuery({
      dataset,
      projectId,
      window,
      host,
      path,
      traffic,
      by,
      limit: VISIT_BREAKDOWN_MAX_LIMIT,
    });
    const cacheKey = await visitCacheKey([
      'breakdown',
      projectId,
      dataset,
      range,
      traffic,
      host,
      path,
      by.join(','),
      [...hosts].sort(),
    ]);
    const live = { enabled: setting.enabled, settingPending: setting.settingPending };
    const toLimit = (body: ProjectAnalyticsBreakdownBody) => sliceVisitBreakdownBody(body, limit);

    const budget = readBudgetFor(context);
    const begun = await budget.begin(1, 'rest', cacheKey);
    if (begun.status === 'fresh') {
      const answer = freshAnswer<ProjectAnalyticsBreakdownBody>(context, begun, live, toLimit);
      if (answer) {
        return answer;
      }
    }
    if (begun.status === 'refused') {
      return staleAnswer<ProjectAnalyticsBreakdownBody>(
        context,
        begun.retryAfterSeconds,
        begun.stale,
        live,
        toLimit,
      );
    }

    let rows: ReadonlyArray<Record<string, unknown>>;
    try {
      rows = (await runVisitQueries(context.env, [query])).get('breakdown') ?? [];
    } catch (error) {
      if (error instanceof AnalyticsRateLimitedError) {
        console.warn(
          `[analytics] Cloudflare rate limited the breakdown query for project ${projectId}`,
        );
        const limited = await budget.rateLimited(error.retryAfterSeconds, cacheKey);
        return staleAnswer<ProjectAnalyticsBreakdownBody>(
          context,
          limited.retryAfterSeconds,
          limited.stale,
          live,
          toLimit,
        );
      }
      if (!(error instanceof AnalyticsUnavailableError)) {
        throw error;
      }
      console.error(
        `[analytics] breakdown query failed for project ${projectId}: ${error.message}`,
      );
      return analyticsUnavailable(context);
    }

    const body: ProjectAnalyticsBreakdownBody = buildVisitBreakdownBody({
      ...bodyInput,
      limit: VISIT_BREAKDOWN_MAX_LIMIT,
      rows,
    });
    await budget.store(cacheKey, body);
    return context.json(toLimit(body), 200, headers);
  })

  .put('/:id/analytics/settings', projectAccess('settings'), async (context) => {
    const projectId = context.get('projectAccess').project.id;
    const enabled = await readEnabledBody(context);
    if (enabled instanceof Response) {
      return enabled;
    }

    // Dispatch reads only the ROUTING marker, and KV is not part of the
    // transaction. Each step is ordered so that a failure at any point (KV
    // error, unknown KV outcome, failed commit) leaves collection off, never
    // on while the column says off:
    //   off: put marker -> commit false
    //   on:  commit true -> delete marker (under the row lock, if still true)
    // A failure answers an error; sending the setting again repairs it.
    const db = context.get('db');
    let locked: Response | null;
    try {
      locked = await db.transaction(async (tx) => {
        await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
        const lockedAccess = await requireProjectRouteCapability(
          context,
          projectId,
          'settings',
          tx,
        );
        if (lockedAccess instanceof Response) {
          return lockedAccess;
        }
        if (!enabled) {
          await writeAnalyticsMarker(context.env.ROUTING, projectId, false);
        }
        await tx
          .update(projects)
          .set({ analytics_enabled: enabled })
          .where(eq(projects.id, projectId));
        return null;
      });
      if (!locked && enabled) {
        await publishCommittedAnalyticsOn(db, context.env.ROUTING, projectId);
      }
    } catch (error) {
      if (!(error instanceof AnalyticsSettingUnavailableError)) {
        throw error;
      }
      console.error(`[analytics] setting not saved for project ${projectId}`, error.cause);
      return apiError(
        context,
        503,
        'analytics_setting_unavailable',
        'The analytics setting could not be saved. Try again.',
      );
    }
    if (locked) {
      return locked;
    }
    const result: ProjectAnalyticsSettingsBody = { projectId, enabled };
    return context.json(result);
  })

  // People analytics (design doc 0108), apart from the visit analytics switch above.
  .put('/:id/analytics/people', projectAccess('settings'), async (context) => {
    const projectId = context.get('projectAccess').project.id;
    const enabled = await readEnabledBody(context);
    if (enabled instanceof Response) {
      return enabled;
    }
    if (context.env.PLATFORM_RUNTIME_LOGS === 'minimal') {
      return apiError(
        context,
        409,
        'people_analytics_unavailable',
        'This platform keeps minimal runtime logs, so it does not offer People analytics.',
      );
    }
    let result: ProjectPeopleSettingsBody | Response | null;
    try {
      // As for the analytics setting: check the caller again under the project row lock.
      result = await savePeopleSetting(
        context.get('db'),
        context.env,
        projectId,
        enabled,
        async (tx) => {
          const locked = await requireProjectRouteCapability(context, projectId, 'settings', tx);
          return locked instanceof Response ? locked : null;
        },
      );
    } catch (error) {
      if (!(error instanceof PeopleRootUnavailableError)) {
        throw error;
      }
      console.error(
        `[people] setting not saved for project ${projectId}: the people root is unavailable`,
      );
      return apiError(
        context,
        503,
        'people_setting_unavailable',
        'The People setting could not be saved. Try again.',
      );
    }
    if (!result) {
      return projectAccessErrorResponse(context, new ProjectNotFoundError());
    }
    if (result instanceof Response) {
      return result;
    }
    return context.json(result);
  });

export default projectAnalytics;
