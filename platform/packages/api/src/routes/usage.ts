import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import { mapPool } from '@void/deploy-core/async';
import { ProxyKeyring } from '@void/platform/platform-key';
import { and, eq, gt, isNull, lt, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { apiError } from '../api-error.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { DEFAULT_RATE_LIMIT_SECONDS } from '../cloudflare-read-budget-store.ts';
import {
  PlatformBusyError,
  busyResponse,
  readBoundedText,
  readBudgetFor,
} from '../cloudflare-read-budget.ts';
import type { ReadBudget } from '../cloudflare-read-budget.ts';
import type { Db } from '../db.ts';
import { isDevBypass } from '../env.ts';
import type { ApiEnv } from '../env.ts';
import { projectAccess } from '../middleware/project-access.ts';
import { deriveAiUsageTag } from '../proxy-token.ts';
import { parseRetryAfter } from '../retry-after.ts';
import { projectOwnershipPeriods, projects as projectsTable } from '../schema.ts';
import { getCurrentBillingPeriodStart } from '../tiers.ts';
import type { Project } from '../types.ts';

const projectUsage = new Hono<ApiEnv>()

  // Project usage for current billing period
  .get('/:id/usage', projectAccess('read'), async (context) => {
    const access = context.get('projectAccess');
    const projectId = access.project.id;

    // Dev bypass — skip slow CF Analytics Engine API calls
    if (isDevBypass(context.env)) {
      return context.json({
        projectId,
        billingPeriodStart: new Date().toISOString(),
        requests: 0,
        bandwidthBytes: 0,
        aiNeurons: 0,
        browserRuntimeSeconds: 0,
      });
    }

    const since = getCurrentBillingPeriodStart(access.owner.billing_cycle_start);
    const requestsDataset = getRequestsDataset(context.env);
    // One Analytics Engine call and one GraphQL call, both from the shared budget.
    const budget = readBudgetFor(context);
    let usage: UsageEntry;
    let aiUsage: { neurons: number };
    try {
      [usage, aiUsage] = await Promise.all([
        queryProjectUsage(
          context.env.CF_ACCOUNT_ID,
          context.env.CF_API_TOKEN,
          requestsDataset,
          projectId,
          since,
          budget,
        ),
        queryProjectAiUsage(
          context.env.CF_ACCOUNT_ID,
          context.env.CF_API_TOKEN,
          context.env.AI_GATEWAY_ID ?? 'void',
          context.env.JWT_SECRET,
          projectId,
          since,
          undefined,
          true,
          budget,
        ),
      ]);
    } catch (error) {
      if (error instanceof PlatformBusyError) {
        return busyResponse(context, error.retryAfterSeconds);
      }
      return apiError(
        context,
        503,
        'usage_unavailable',
        'Usage is unavailable right now. Try again in a minute.',
      );
    }

    return context.json({
      projectId,
      billingPeriodStart: since.toISOString(),
      ...usage,
      aiNeurons: aiUsage.neurons,
    });
  });

const accountUsage = new Hono<ApiEnv>()

  // Aggregate usage across all user's projects
  .get('/', async (context) => {
    const since = getCurrentBillingPeriodStart(context.get('user').billing_cycle_start);
    const until = new Date();
    const projectWindows = await getAccountUsageProjectWindows(
      context.get('db'),
      context.get('user').id,
      since,
      until,
    );
    if (projectWindows.length === 0) {
      return context.json({
        requests: 0,
        bandwidthBytes: 0,
        aiNeurons: 0,
        browserRuntimeSeconds: 0,
        projects: [],
      });
    }

    // Dev bypass — skip slow CF Analytics Engine API calls
    if (isDevBypass(context.env)) {
      return context.json({
        billingPeriodStart: since.toISOString(),
        requests: 0,
        bandwidthBytes: 0,
        aiNeurons: 0,
        browserRuntimeSeconds: 0,
        projects: projectWindows.map(({ project }) => ({
          projectId: project.id,
          slug: project.slug,
          requests: 0,
          bandwidthBytes: 0,
          aiNeurons: 0,
          browserRuntimeSeconds: 0,
        })),
      });
    }

    const requestsDataset = getRequestsDataset(context.env);
    // Each Analytics Engine page and each batched GraphQL request takes one budget unit.
    const budget = readBudgetFor(context);

    let usageMap: Map<string, UsageEntry>;
    let aiUsages: Array<number>;
    try {
      [usageMap, aiUsages] = await Promise.all([
        queryBatchProjectUsageWindows(
          context.env.CF_ACCOUNT_ID,
          context.env.CF_API_TOKEN,
          requestsDataset,
          projectWindows,
          true,
          budget,
        ),
        sumAiUsageForWindows(
          context.env.CF_ACCOUNT_ID,
          context.env.CF_API_TOKEN,
          context.env.AI_GATEWAY_ID ?? 'void',
          context.env.JWT_SECRET,
          projectWindows.map(({ project, intervals }) => ({ projectId: project.id, intervals })),
          budget,
        ),
      ]);
    } catch (error) {
      if (error instanceof PlatformBusyError) {
        return busyResponse(context, error.retryAfterSeconds);
      }
      return apiError(
        context,
        503,
        'usage_unavailable',
        'Usage is unavailable right now. Try again in a minute.',
      );
    }
    const projectUsages = projectWindows.map(({ project }, i) => ({
      projectId: project.id,
      slug: project.slug,
      ...(usageMap.get(project.id) ?? ZERO_USAGE),
      aiNeurons: aiUsages[i],
    }));

    const totals = projectUsages.reduce(
      (acc, u) => ({
        requests: acc.requests + u.requests,
        bandwidthBytes: acc.bandwidthBytes + u.bandwidthBytes,
        aiNeurons: acc.aiNeurons + u.aiNeurons,
        browserRuntimeSeconds: acc.browserRuntimeSeconds + u.browserRuntimeSeconds,
      }),
      { requests: 0, bandwidthBytes: 0, aiNeurons: 0, browserRuntimeSeconds: 0 },
    );

    return context.json({
      billingPeriodStart: since.toISOString(),
      ...totals,
      projects: projectUsages,
    });
  });

type AnalyticsRow = Readonly<{
  requests: number;
  bandwidth_bytes: number;
  browser_ms?: number;
}>;

type BatchAnalyticsRow = AnalyticsRow & {
  blob1: string;
};

type TopProjectTrafficRow = BatchAnalyticsRow & {
  last_seen: string;
};

type TopProjectTrafficEntry = Readonly<{
  projectId: string;
  requests: number;
  bandwidthBytes: number;
  lastSeen: string;
}>;

type ProjectRequestOverviewRow = Readonly<{
  project_id: string;
  bucket: number;
  last_seen: string;
  requests: number;
  responses_4xx: number;
  responses_5xx: number;
}>;

type ProjectRequestOverview = {
  requests5m: number;
  requests15m: number;
  lastSeenAt: string | null;
  sparkline5m: Array<number>;
  responses4xx15m: number;
  responses5xx15m: number;
  errorRate5xx15m: number;
};

function getRequestsDataset(env: { REQUESTS_DATASET?: string; PLATFORM_ENV?: string }): string {
  if (env.REQUESTS_DATASET) {
    return env.REQUESTS_DATASET;
  }
  return env.PLATFORM_ENV === 'staging' ? 'void_requests_staging' : 'void_requests';
}

/** How a caller bounds and checks one Analytics Engine SQL query. */
export type AnalyticsEngineQueryInit = Readonly<{
  /** Aborts the request and its body read. */
  signal?: AbortSignal;
  /**
   * Sees every answer before its body is read, such as the read budget's 429 check. `signal` is
   * the request's deadline, for a body read here.
   */
  inspectResponse?: (response: Response, signal: AbortSignal) => Promise<Response> | Response;
}>;

/**
 * Run one Analytics Engine SQL query through the shared client and return the 2xx body, read to
 * its end within the request's deadline. Any other status throws a `CloudflareApiError`.
 */
export function queryAnalyticsEngine(
  accountId: string,
  apiToken: string,
  query: string,
  init: AnalyticsEngineQueryInit = {},
): Promise<string> {
  const inspect = init.inspectResponse;
  return platformCloudflareApi(apiToken).requestText(
    'POST',
    apiPath`/accounts/${accountId}/analytics_engine/sql`,
    {
      rawBody: { body: query, contentType: 'text/plain' },
      ...(init.signal ? { signal: init.signal } : {}),
      ...(inspect
        ? {
            inspectResponse: (response: Response, _request: string, signal: AbortSignal) =>
              inspect(response, signal),
          }
        : {}),
    },
  );
}

/**
 * `queryAnalyticsEngine` for a user-triggered read: with a `budget`, it takes
 * one unit first and turns a Cloudflare 429 into `PlatformBusyError`, except
 * a documented rejection of this one query, which comes back as a 429 the
 * caller handles like any HTTP error. Without one (background callers) the
 * call is uncapped, as before.
 */
async function budgetedAnalyticsQuery(
  accountId: string,
  apiToken: string,
  query: string,
  budget: ReadBudget | undefined,
): Promise<string> {
  if (!budget) {
    return queryAnalyticsEngine(accountId, apiToken, query);
  }
  await budget.spend(1);
  return queryAnalyticsEngine(accountId, apiToken, query, {
    inspectResponse: (response) => budget.checkAnalyticsResponse(response),
  });
}

/**
 * The images that the platform made for each project since `since`. It's empty when the platform has
 * no image from before, of any project, because it may then have started counting later than `since`.
 */
export async function queryProjectImages(
  env: Pick<
    ApiEnv['Bindings'],
    'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'REQUESTS_DATASET' | 'PLATFORM_ENV'
  >,
  projectIds: ReadonlyArray<string>,
  since: Date,
  budget: ReadBudget,
): Promise<ReadonlyMap<string, number>> {
  const start = `toDateTime('${formatAnalyticsDate(since)}')`;
  const query = async <Row>(sql: string): Promise<ReadonlyArray<Row>> => {
    const text = await budgetedAnalyticsQuery(env.CF_ACCOUNT_ID, env.CF_API_TOKEN, sql, budget);
    return (JSON.parse(text) as { data: ReadonlyArray<Row> }).data;
  };
  const [before, data] = await Promise.all([
    query<{ earlier: number | string | null }>(`
      SELECT SUM(_sample_interval) as earlier
      FROM ${getRequestsDataset(env)}
      WHERE blob2 = 'images' AND timestamp < ${start}
    `),
    query<{ project_id: string; images: number | string }>(`
      SELECT blob1 as project_id, SUM(_sample_interval) as images
      FROM ${getRequestsDataset(env)}
      WHERE blob1 IN (${projectIds.map(analyticsStringLiteral).join(', ')})
        AND blob2 = 'images' AND timestamp >= ${start}
      GROUP BY blob1
    `),
  ]);
  if (!before.some(({ earlier }) => Number(earlier) > 0)) {
    return new Map();
  }
  // A project without images has no row.
  return new Map([
    ...projectIds.map((id) => [id, 0] as const),
    ...data.map((row) => [row.project_id, Math.round(Number(row.images))] as const),
  ]);
}

async function queryProjectUsage(
  accountId: string,
  apiToken: string,
  requestsDataset: string,
  projectId: string,
  since: Date,
  budget?: ReadBudget,
): Promise<UsageEntry> {
  const sinceStr = formatAnalyticsDate(since);
  const query = `
    SELECT
      SUM(_sample_interval * double1) as requests,
      SUM(_sample_interval * double2) as bandwidth_bytes,
      SUM(_sample_interval * double4) as browser_ms
    FROM ${requestsDataset}
    WHERE blob1 = '${projectId}'
      AND timestamp >= toDateTime('${sinceStr}')
  `;

  let text: string;
  try {
    text = await budgetedAnalyticsQuery(accountId, apiToken, query, budget);
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      throw new Error(`Usage query failed with HTTP ${error.status}`, { cause: error });
    }
    throw error;
  }

  const result = JSON.parse(text) as { data: ReadonlyArray<AnalyticsRow> };
  const row = result.data?.[0];
  return {
    requests: Math.round(row?.requests ?? 0),
    bandwidthBytes: Math.round(row?.bandwidth_bytes ?? 0),
    browserRuntimeSeconds: browserSeconds(row?.browser_ms),
  };
}

/**
 * Usage read from the requests dataset. Dispatch writes one row per request;
 * the proxy writes one per Browser Run Quick Action with no request or bytes
 * and the browser time in `double4`. Limits are enforced by UsageCounter, not
 * from these totals.
 */
type UsageEntry = Readonly<{
  requests: number;
  bandwidthBytes: number;
  browserRuntimeSeconds: number;
}>;
const ZERO_USAGE: UsageEntry = { requests: 0, bandwidthBytes: 0, browserRuntimeSeconds: 0 };

function browserSeconds(ms: number | undefined): number {
  return Math.round((ms ?? 0) / 1000);
}

type AccountUsageInterval = Readonly<{ start: Date; end: Date }>;
type AccountUsageProjectWindow = Readonly<{
  project: Project;
  intervals: ReadonlyArray<AccountUsageInterval>;
}>;

function databaseTimestampMs(value: string): number {
  const normalized = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(value)
    ? value
    : `${value.replace(' ', 'T')}Z`;
  return Date.parse(normalized);
}

/**
 * Resolve the portions of the actor's current billing window for which they
 * owned each project.
 */
async function getAccountUsageProjectWindows(
  db: Db,
  userId: string,
  since: Date,
  until: Date,
): Promise<ReadonlyArray<AccountUsageProjectWindow>> {
  const sinceIso = since.toISOString();
  const untilIso = until.toISOString();
  const rows = await db
    .select({
      project: projectsTable,
      startsAt: projectOwnershipPeriods.starts_at,
      endsAt: projectOwnershipPeriods.ends_at,
    })
    .from(projectOwnershipPeriods)
    .innerJoin(projectsTable, eq(projectOwnershipPeriods.project_id, projectsTable.id))
    .where(
      and(
        eq(projectOwnershipPeriods.owner_user_id, userId),
        lt(projectOwnershipPeriods.starts_at, untilIso),
        or(isNull(projectOwnershipPeriods.ends_at), gt(projectOwnershipPeriods.ends_at, sinceIso)),
      ),
    );

  const windows = new Map<string, { project: Project; intervals: Array<AccountUsageInterval> }>();
  for (const row of rows) {
    const start = new Date(Math.max(since.getTime(), databaseTimestampMs(row.startsAt)));
    const end = new Date(
      Math.min(until.getTime(), row.endsAt ? databaseTimestampMs(row.endsAt) : until.getTime()),
    );
    if (start < end) {
      const entry = windows.get(row.project.id) ?? { project: row.project, intervals: [] };
      entry.intervals.push({ start, end });
      windows.set(row.project.id, entry);
    }
  }

  return [...windows.values()].sort((a, b) =>
    b.project.created_at.localeCompare(a.project.created_at),
  );
}

/** Quote a value as an Analytics Engine SQL string literal, escaping `\` and `'`. */
function analyticsStringLiteral(value: string): string {
  return `'${value.replaceAll('\\', String.raw`\\`).replaceAll("'", String.raw`\'`)}'`;
}

async function queryBatchProjectUsageWindows(
  accountId: string,
  apiToken: string,
  requestsDataset: string,
  windows: ReadonlyArray<AccountUsageProjectWindow>,
  failOnError = false,
  budget?: ReadBudget,
): Promise<Map<string, UsageEntry>> {
  if (windows.length === 0) {
    return new Map();
  }
  const predicates = windows.flatMap(({ project, intervals }) =>
    intervals.map(
      ({ start, end }) =>
        `(blob1 = ${analyticsStringLiteral(project.id)} AND timestamp >= toDateTime64(${analyticsStringLiteral(formatAnalyticsDateMilliseconds(start))}, 3) AND timestamp < toDateTime64(${analyticsStringLiteral(formatAnalyticsDateMilliseconds(end))}, 3))`,
    ),
  );
  const usage = new Map<string, UsageEntry>();
  for (let offset = 0; offset < predicates.length; offset += 50) {
    const query = `
    SELECT
      blob1,
      SUM(_sample_interval * double1) as requests,
      SUM(_sample_interval * double2) as bandwidth_bytes,
      SUM(_sample_interval * double4) as browser_ms
    FROM ${requestsDataset}
    WHERE ${predicates.slice(offset, offset + 50).join('\n      OR ')}
    GROUP BY blob1
  `;

    let text: string;
    try {
      text = await budgetedAnalyticsQuery(accountId, apiToken, query, budget);
    } catch (error) {
      if (!(error instanceof CloudflareApiError)) {
        throw error;
      }
      if (failOnError) {
        throw new Error(`Usage query failed with HTTP ${error.status}`, { cause: error });
      }
      return new Map();
    }
    const json = JSON.parse(text) as { data: ReadonlyArray<BatchAnalyticsRow> };
    for (const row of json.data ?? []) {
      const previous = usage.get(row.blob1) ?? ZERO_USAGE;
      usage.set(row.blob1, {
        requests: previous.requests + Math.round(row.requests ?? 0),
        bandwidthBytes: previous.bandwidthBytes + Math.round(row.bandwidth_bytes ?? 0),
        browserRuntimeSeconds: previous.browserRuntimeSeconds + browserSeconds(row.browser_ms),
      });
    }
  }
  return usage;
}

/**
 * (project, interval) pairs per GraphQL request in account usage. Cloudflare
 * allows aliased nodes in one request but does not publish how many; going
 * over is an HTTP 429, which blocks every capped read. Ten stays close to the
 * seven nodes `void project analytics` already sends in one request, and to
 * the documented 10-zone scope limit.
 *
 * The read budget charges one 'graphql' unit per HTTP request, not per alias.
 * Cloudflare may count each alias toward its own GraphQL quota, so the
 * sub-cap is looser than it looks; Cloudflare-side use is still no higher than
 * the one-request-per-pair code this replaced.
 */
export const AI_USAGE_BATCH_SIZE = 10;
/** Batched GraphQL requests in flight at once for one account usage read. */
const AI_USAGE_BATCH_CONCURRENCY = 2;

type AiUsageTask = Readonly<{ usageTag: string; interval: AccountUsageInterval; index: number }>;

/**
 * Sum AI neurons per project over its ownership intervals for `GET /usage`.
 * Pairs go out in batches of `AI_USAGE_BATCH_SIZE` aliased nodes, each batch
 * one GraphQL request and one budget unit. The filters and the signed tag are
 * those of `queryProjectAiUsage`, so the totals are the same. Any error fails
 * the whole sum. Billing (`UsageCounter`) keeps `queryProjectAiUsage`.
 */
export async function sumAiUsageForWindows(
  accountId: string,
  apiToken: string,
  gatewayId: string,
  jwtSecret: string,
  windows: ReadonlyArray<{ projectId: string; intervals: ReadonlyArray<AccountUsageInterval> }>,
  budget?: ReadBudget,
): Promise<Array<number>> {
  const totals = windows.map(() => 0);
  const tasks: Array<AiUsageTask> = [];
  for (const [index, { projectId, intervals }] of windows.entries()) {
    if (intervals.length === 0) {
      continue;
    }
    const usageTag = await deriveAiUsageTag(ProxyKeyring.fromRoot(jwtSecret), projectId);
    for (const interval of intervals) {
      tasks.push({ usageTag, interval, index });
    }
  }
  const batches: Array<ReadonlyArray<AiUsageTask>> = [];
  for (let start = 0; start < tasks.length; start += AI_USAGE_BATCH_SIZE) {
    batches.push(tasks.slice(start, start + AI_USAGE_BATCH_SIZE));
  }
  // The whole sum fails on the first error, which also ends the request in flight.
  await mapPool(
    batches,
    async (batch, _index, signal) => {
      const neurons = await queryAiUsageBatch(
        accountId,
        apiToken,
        gatewayId,
        batch,
        budget,
        signal,
      );
      for (const [position, task] of batch.entries()) {
        totals[task.index] += neurons[position];
      }
    },
    { concurrency: AI_USAGE_BATCH_CONCURRENCY },
  );
  return totals;
}

async function queryTopProjectTraffic(
  accountId: string,
  apiToken: string,
  requestsDataset: string,
  since: Date,
  limit: number,
  budget?: ReadBudget,
): Promise<ReadonlyArray<TopProjectTrafficEntry> | null> {
  if (limit <= 0) {
    return [];
  }

  const sinceStr = formatAnalyticsDate(since);
  const query = `
    SELECT
      blob1,
      MAX(timestamp) as last_seen,
      SUM(_sample_interval * double1) as requests,
      SUM(_sample_interval * double2) as bandwidth_bytes
    FROM ${requestsDataset}
    WHERE timestamp >= toDateTime('${sinceStr}')
      AND blob2 IN ('static', 'ssr', 'isr')
      AND blob3 IN ('GET', 'HEAD')
    GROUP BY blob1
    ORDER BY requests DESC
    LIMIT ${limit}
  `;

  let text: string;
  try {
    text = await budgetedAnalyticsQuery(accountId, apiToken, query, budget);
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      return null;
    }
    throw error;
  }

  const json = JSON.parse(text) as { data: ReadonlyArray<TopProjectTrafficRow> };
  return (json.data ?? []).map((row) => ({
    projectId: row.blob1,
    requests: Math.round(row.requests ?? 0),
    bandwidthBytes: Math.round(row.bandwidth_bytes ?? 0),
    lastSeen: row.last_seen,
  }));
}

function formatAnalyticsDate(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function formatAnalyticsDateMilliseconds(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 23);
}

function normalizeAnalyticsDate(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  if (value.includes('T')) {
    return value;
  }
  return `${value.replace(' ', 'T')}Z`;
}

function emptyRequestOverview(): ProjectRequestOverview {
  const bucketCount = 20;
  return {
    requests5m: 0,
    requests15m: 0,
    lastSeenAt: null,
    sparkline5m: Array.from({ length: bucketCount }, () => 0),
    responses4xx15m: 0,
    responses5xx15m: 0,
    errorRate5xx15m: 0,
  };
}

async function queryProjectRequestOverview(
  accountId: string,
  apiToken: string,
  requestsDataset: string,
  projectIds: ReadonlyArray<string>,
  now = new Date(),
  budget?: ReadBudget,
): Promise<Map<string, ProjectRequestOverview>> {
  const bucketSizeSeconds = 15;
  const bucketCount = 20;
  const healthWindowMs = 15 * 60 * 1000;
  const overview = new Map<string, ProjectRequestOverview>();
  for (const projectId of projectIds) {
    overview.set(projectId, emptyRequestOverview());
  }
  if (projectIds.length === 0) {
    return overview;
  }

  const since = new Date(now.getTime() - healthWindowMs);
  const sinceStr = formatAnalyticsDate(since);
  const inList = projectIds.map((id) => `'${id}'`).join(', ');
  const query = `
    SELECT
      blob1 as project_id,
      intDiv(toUnixTimestamp(timestamp), ${bucketSizeSeconds}) * ${bucketSizeSeconds} as bucket,
      MAX(timestamp) as last_seen,
      SUM(_sample_interval * double1) as requests,
      SUM(if(blob4 LIKE '4%', _sample_interval * double1, 0.0)) as responses_4xx,
      SUM(if(blob4 LIKE '5%', _sample_interval * double1, 0.0)) as responses_5xx
    FROM ${requestsDataset}
    WHERE blob1 IN (${inList})
      AND timestamp >= toDateTime('${sinceStr}')
      AND blob2 NOT IN ('browser', 'images')
    GROUP BY blob1, bucket
    ORDER BY bucket ASC
  `;

  // A refused budget or a Cloudflare 429 also falls back to the zeros.
  let json: { data: ReadonlyArray<ProjectRequestOverviewRow> };
  try {
    json = JSON.parse(await budgetedAnalyticsQuery(accountId, apiToken, query, budget)) as {
      data: ReadonlyArray<ProjectRequestOverviewRow>;
    };
  } catch {
    return overview;
  }

  const firstSparkBucket =
    Math.floor(now.getTime() / 1000 / bucketSizeSeconds) * bucketSizeSeconds -
    (bucketCount - 1) * bucketSizeSeconds;

  for (const row of json.data ?? []) {
    const entry = overview.get(row.project_id);
    if (!entry) {
      continue;
    }

    const requests = Math.round(row.requests ?? 0);
    const responses4xx = Math.round(row.responses_4xx ?? 0);
    const responses5xx = Math.round(row.responses_5xx ?? 0);
    entry.requests15m += requests;
    entry.responses4xx15m += responses4xx;
    entry.responses5xx15m += responses5xx;

    const normalizedLastSeen = normalizeAnalyticsDate(row.last_seen);
    if (
      normalizedLastSeen &&
      (!entry.lastSeenAt || new Date(normalizedLastSeen) > new Date(entry.lastSeenAt))
    ) {
      entry.lastSeenAt = normalizedLastSeen;
    }

    const bucket = Number(row.bucket);
    if (bucket >= firstSparkBucket) {
      const index = Math.floor((bucket - firstSparkBucket) / bucketSizeSeconds);
      if (index >= 0 && index < bucketCount) {
        entry.sparkline5m[index] += requests;
        entry.requests5m += requests;
      }
    }
  }

  for (const entry of overview.values()) {
    entry.errorRate5xx15m = entry.requests15m === 0 ? 0 : entry.responses5xx15m / entry.requests15m;
  }

  return overview;
}

type AiGatewayResponse = Readonly<{
  data?: {
    viewer?: {
      accounts?: ReadonlyArray<{
        aiGatewayRequests?: ReadonlyArray<{ sum?: { cost?: number | null } }> | null;
      }> | null;
    } | null;
  } | null;
  errors?: unknown;
}>;

const COST_PER_NEURON = 0.000011;

/**
 * Documented Cloudflare GraphQL errors, compared exactly:
 * https://developers.cloudflare.com/analytics/graphql-api/errors/ (all HTTP
 * 429) and, for `extensions.code: 'budget'`,
 * https://developers.cloudflare.com/analytics/graphql-api/account-based-rate-limiting/.
 */
const GRAPHQL_BUDGET_MESSAGE = 'rate limiter budget depleted, try again after 5 minutes';
const GRAPHQL_TOO_LARGE_MESSAGES: ReadonlySet<string> = new Set([
  'in combination, your request queries too many nodes, zones and accounts',
  'query consumed excessive resources, please try running smaller queries which consume fewer resources',
]);
/** A GraphQL error body is small; a larger 429 body is not read. */
const GRAPHQL_ERROR_BODY_MAX_BYTES = 16 * 1024;

/**
 * `budget`: GraphQL's own rate limit is spent. `too-large`: Cloudflare
 * rejected this query's size or cost, which says nothing about the token's
 * limits. `other`: anything else.
 */
type GraphqlErrorKind = 'budget' | 'too-large' | 'other';

function graphqlErrorKind(error: unknown): GraphqlErrorKind {
  if (!error || typeof error !== 'object') {
    return 'other';
  }
  const extensions: unknown = 'extensions' in error ? error.extensions : undefined;
  if (
    extensions &&
    typeof extensions === 'object' &&
    'code' in extensions &&
    extensions.code === 'budget'
  ) {
    return 'budget';
  }
  const message: unknown = 'message' in error ? error.message : undefined;
  if (message === GRAPHQL_BUDGET_MESSAGE) {
    return 'budget';
  }
  if (typeof message === 'string' && GRAPHQL_TOO_LARGE_MESSAGES.has(message)) {
    return 'too-large';
  }
  return 'other';
}

/** Cloudflare GraphQL says its own rate limit is spent. */
function isGraphqlBudgetError(errors: unknown): boolean {
  return Array.isArray(errors) && errors.some((error) => graphqlErrorKind(error) === 'budget');
}

/**
 * What a GraphQL 429 body says. Only a body whose every error is documented
 * counts: `budget` when any of them is the GraphQL budget, else
 * `too-large`. A missing, unreadable or unknown body is `other`.
 */
function graphqlRateLimitKind(body: unknown): GraphqlErrorKind {
  const errors: unknown =
    body && typeof body === 'object' && 'errors' in body ? body.errors : undefined;
  if (!Array.isArray(errors) || errors.length === 0) {
    return 'other';
  }
  const kinds = new Set(errors.map((error) => graphqlErrorKind(error)));
  if (kinds.has('other')) {
    return 'other';
  }
  return kinds.has('budget') ? 'budget' : 'too-large';
}

/** What a GraphQL 429 body says; `other` when it is too large, not JSON or not sent within 2 s. */
async function graphqlRateLimitKindOf(response: Response): Promise<GraphqlErrorKind> {
  const text = await readBoundedText(response, GRAPHQL_ERROR_BODY_MAX_BYTES);
  if (text === undefined) {
    return 'other';
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return 'other';
  }
  return graphqlRateLimitKind(body);
}

/**
 * `budget.checkResponse` for the GraphQL endpoint, which also answers 429
 * for GraphQL-only limits. The 429 body decides:
 * - the GraphQL budget: block only GraphQL reads, throw `PlatformBusyError`;
 * - a too-large query: block nothing; a body-less 429 comes back, so the
 *   caller fails this read as it fails any HTTP error;
 * - anything else: block every capped read (it could be the 1,200-call
 *   limit), throw `PlatformBusyError`.
 * Any other status comes back unread.
 */
export type CloudflareGraphqlInit = Readonly<{
  /** A user-triggered read: a 429 is recorded and becomes `PlatformBusyError`. */
  budget?: ReadBudget;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}>;

/**
 * POST one query to Cloudflare's GraphQL Analytics API. GraphQL answers with its own JSON,
 * not a v4 envelope, so the 2xx body comes back as text for the caller to parse; any other
 * status throws a `CloudflareApiError`. The request's deadline covers reading the body.
 */
export function postCloudflareGraphql(
  apiToken: string,
  query: string,
  init: CloudflareGraphqlInit = {},
): Promise<string> {
  const { budget } = init;
  return platformCloudflareApi(apiToken, init.fetch ? { fetch: init.fetch } : {}).requestText(
    'POST',
    '/graphql',
    {
      json: { query },
      ...(init.signal ? { signal: init.signal } : {}),
      ...(budget ? { inspectResponse: (response) => checkGraphqlResponse(budget, response) } : {}),
    },
  );
}

async function checkGraphqlResponse(budget: ReadBudget, response: Response): Promise<Response> {
  if (response.status !== 429) {
    return response;
  }
  const retryAfter = parseRetryAfter(
    response.headers.get('Retry-After'),
    DEFAULT_RATE_LIMIT_SECONDS,
  );
  let kind: GraphqlErrorKind = 'other';
  try {
    kind = await graphqlRateLimitKindOf(response);
  } catch {
    // An unreadable body: treat it as the general limit.
  }
  if (kind === 'too-large') {
    console.warn('[usage] Cloudflare GraphQL rejected an AI usage query as too large');
    return new Response(null, { status: 429 });
  }
  const limited =
    kind === 'budget'
      ? await budget.graphqlRateLimited(retryAfter)
      : await budget.rateLimited(retryAfter);
  throw new PlatformBusyError(limited.retryAfterSeconds);
}

export function aiUsageGraphqlErrors(errors: ReadonlyArray<unknown>, apiToken: string): string {
  return errors
    .slice(0, 3)
    .map((error) => {
      if (
        !error ||
        typeof error !== 'object' ||
        !('message' in error) ||
        typeof error.message !== 'string'
      ) {
        return 'Unknown GraphQL error';
      }
      // Provider messages are useful; response extensions, echoed documents,
      // and authentication values do not belong in persisted billing diagnostics.
      let message = error.message;
      if (apiToken) {
        message = message.replaceAll(apiToken, '[redacted]');
      }
      return (
        message
          .replaceAll(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
          .replaceAll(/\s+/g, ' ')
          .replace(/\{.*$/, '[query omitted]')
          .trim()
          .slice(0, 200) || 'Unknown GraphQL error'
      );
    })
    .join('; ');
}

async function queryProjectAiUsage(
  accountId: string,
  apiToken: string,
  gatewayId: string,
  jwtSecret: string,
  projectId: string,
  since: Date,
  until?: Date,
  failOnError = false,
  budget?: ReadBudget,
): Promise<{ neurons: number }> {
  // The platform AI Gateway accepts requests from anyone who knows its URL, so
  // anyone can write a log row with any metadata. The proxy tags its rows with
  // a value signed under JWT_SECRET; filtering on that value means rows the
  // platform did not write are never counted.
  // The proxy owns the whole metadata object and writes only this projectId.
  const usageTag = await deriveAiUsageTag(ProxyKeyring.fromRoot(jwtSecret), projectId);
  const query = `query {
  viewer {
    accounts(filter: { accountTag: "${accountId}" }) {
      aiGatewayRequests: aiGatewayRequestsAdaptiveGroups(
        limit: 1
        filter: {
          gateway: "${gatewayId}"
          metadataRaw: ${JSON.stringify(JSON.stringify({ projectId: usageTag }))}
          datetime_geq: "${since.toISOString()}"
          ${until ? `datetime_lt: "${until.toISOString()}"` : ''}
        }
      ) {
        sum { cost }
      }
    }
  }
}`;

  // A user read takes one GraphQL unit. UsageCounter passes no budget and stays uncapped.
  await budget?.spend(1, 'graphql');
  let text: string;
  try {
    text = await postCloudflareGraphql(apiToken, query, { budget });
  } catch (error) {
    if (!(error instanceof CloudflareApiError)) {
      throw error;
    }
    if (failOnError) {
      throw new Error(`AI usage query failed with HTTP ${error.status}`, { cause: error });
    }
    return { neurons: 0 };
  }

  let result: AiGatewayResponse | null;
  try {
    result = JSON.parse(text) as AiGatewayResponse | null;
  } catch (error) {
    if (failOnError) {
      // oxlint-disable-next-line preserve-caught-error -- The upstream JSON parser error may contain response data.
      throw new Error('AI usage query returned invalid JSON');
    }
    throw error;
  }

  if (budget && isGraphqlBudgetError(result?.errors)) {
    // GraphQL's own limit: GraphQL reads wait, so UsageCounter keeps its share. REST reads go on.
    const limited = await budget.graphqlRateLimited();
    throw new PlatformBusyError(limited.retryAfterSeconds);
  }

  if (failOnError && result?.errors !== null && result?.errors !== undefined) {
    if (!Array.isArray(result.errors)) {
      throw new Error('AI usage query returned invalid GraphQL errors');
    }
    if (result.errors.length > 0) {
      throw new Error(`AI usage query failed: ${aiUsageGraphqlErrors(result.errors, apiToken)}`);
    }
  }

  const accounts = result?.data?.viewer?.accounts;
  const requests = accounts?.[0]?.aiGatewayRequests;
  if (failOnError) {
    if (!Array.isArray(accounts) || accounts.length !== 1) {
      throw new Error('AI usage query returned no account data');
    }
    if (!Array.isArray(requests) || requests.length > 1) {
      throw new Error('AI usage query returned invalid request data');
    }
    if (requests.length === 0) {
      return { neurons: 0 };
    }
    const cost = (requests[0] as { sum?: { cost?: unknown } } | undefined)?.sum?.cost;
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
      throw new Error('AI usage query returned invalid cost data');
    }
    const neurons = Math.round(cost / COST_PER_NEURON);
    if (!Number.isFinite(neurons)) {
      throw new Error('AI usage query returned invalid cost data');
    }
    return { neurons };
  }

  const cost = requests?.[0]?.sum?.cost ?? 0;
  return { neurons: Math.round(cost / COST_PER_NEURON) };
}

type AiUsageBatchResponse = Readonly<{
  data?: {
    viewer?: {
      accounts?: ReadonlyArray<unknown> | null;
    } | null;
  } | null;
  errors?: unknown;
}>;

/**
 * One GraphQL request for a batch of (project, interval) pairs, with the
 * strict checks of `queryProjectAiUsage(..., failOnError = true)` for each
 * alias. Returns neurons in batch order. Not for billing: see
 * `sumAiUsageForWindows`.
 */
async function queryAiUsageBatch(
  accountId: string,
  apiToken: string,
  gatewayId: string,
  batch: ReadonlyArray<AiUsageTask>,
  budget: ReadBudget | undefined,
  signal: AbortSignal,
): Promise<Array<number>> {
  const nodes = batch.map(
    ({ usageTag, interval }, position) => `      t${position}: aiGatewayRequestsAdaptiveGroups(
        limit: 1
        filter: {
          gateway: "${gatewayId}"
          metadataRaw: ${JSON.stringify(JSON.stringify({ projectId: usageTag }))}
          datetime_geq: "${interval.start.toISOString()}"
          datetime_lt: "${interval.end.toISOString()}"
        }
      ) {
        sum { cost }
      }`,
  );
  const query = `query {
  viewer {
    accounts(filter: { accountTag: "${accountId}" }) {
${nodes.join('\n')}
    }
  }
}`;

  await budget?.spend(1, 'graphql');
  let text: string;
  try {
    text = await postCloudflareGraphql(apiToken, query, { budget, signal });
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      throw new Error(`AI usage query failed with HTTP ${error.status}`, { cause: error });
    }
    throw error;
  }

  let result: AiUsageBatchResponse | null;
  try {
    result = JSON.parse(text) as AiUsageBatchResponse | null;
  } catch {
    // The upstream JSON parser error may contain response data.
    throw new Error('AI usage query returned invalid JSON');
  }

  if (budget && isGraphqlBudgetError(result?.errors)) {
    const limited = await budget.graphqlRateLimited();
    throw new PlatformBusyError(limited.retryAfterSeconds);
  }
  if (result?.errors !== null && result?.errors !== undefined) {
    if (!Array.isArray(result.errors)) {
      throw new Error('AI usage query returned invalid GraphQL errors');
    }
    if (result.errors.length > 0) {
      throw new Error(`AI usage query failed: ${aiUsageGraphqlErrors(result.errors, apiToken)}`);
    }
  }

  const accounts = result?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) {
    throw new Error('AI usage query returned no account data');
  }
  const account: unknown = accounts[0];
  return batch.map((_task, position) => {
    const requests: unknown =
      account && typeof account === 'object'
        ? (account as Record<string, unknown>)[`t${position}`]
        : undefined;
    if (!Array.isArray(requests) || requests.length > 1) {
      throw new Error('AI usage query returned invalid request data');
    }
    if (requests.length === 0) {
      return 0;
    }
    const cost = (requests[0] as { sum?: { cost?: unknown } } | undefined)?.sum?.cost;
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
      throw new Error('AI usage query returned invalid cost data');
    }
    const neurons = Math.round(cost / COST_PER_NEURON);
    if (!Number.isFinite(neurons)) {
      throw new Error('AI usage query returned invalid cost data');
    }
    return neurons;
  });
}

export {
  analyticsStringLiteral,
  formatAnalyticsDate,
  getRequestsDataset,
  queryBatchProjectUsageWindows,
  queryTopProjectTraffic,
  queryProjectRequestOverview,
  queryProjectAiUsage,
  getAccountUsageProjectWindows,
  projectUsage,
  accountUsage,
  ZERO_USAGE,
};
