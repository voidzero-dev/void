/**
 * Postgres reads behind the Insights read path (design doc 0101 "How each range is
 * read"). Plain SELECTs on the rollup tables: no Cloudflare call, no read budget.
 *
 *   core rows ─▶ effectiveCoreRows: a 1d row wins its day, a 1h row its hour,
 *               5m rows fill only hours with no 1h row yet (the current hour)
 *   dims rows ─▶ effectiveDimsRows: the same, 1d over 1h
 *   bucket values ─▶ window buckets; a whole-day value is spread over smaller
 *               buckets by a weight series from core rows
 */
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import type { InsightCoreGrain } from '../schema.ts';
import { visitTime } from '../visit-queries.ts';
import type { VisitWindow } from '../visit-queries.ts';
import { CORE_MEASURES } from './core-query.ts';
import type { CoreMeasure } from './core-query.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from './plan.ts';

export const GRAIN_MS: Readonly<Record<InsightCoreGrain, number>> = {
  '5m': 5 * MINUTE_MS,
  '1h': HOUR_MS,
  '1d': DAY_MS,
};

export type CoreBucketRow = {
  grain: InsightCoreGrain;
  /** Epoch ms of the bucket start. */
  start: number;
  type: string;
  deployId: string;
  m: Record<CoreMeasure, number>;
  p50: number | null;
  p95: number | null;
  bins: Array<number>;
  /** Epoch ms the row last changed. */
  updatedAt: number;
};

/** One grain over [from, to). */
export type GrainSpan = Readonly<{ grain: InsightCoreGrain; from: number; to: number }>;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function epochMs(column: string): SQL {
  return sql.raw(`(extract(epoch from ${column}) * 1000)::float8`);
}

function finite(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function spanFilter(spans: ReadonlyArray<GrainSpan>): SQL {
  return sql.join(
    spans.map(
      (span) =>
        sql`(grain = ${span.grain} AND bucket_start >= ${iso(span.from)}::timestamptz AND bucket_start < ${iso(span.to)}::timestamptz)`,
    ),
    sql` OR `,
  );
}

/** Core rows of one project for each grain span. */
export async function readCoreRows(
  db: DbOrTx,
  projectId: string,
  spans: ReadonlyArray<GrainSpan>,
): Promise<Array<CoreBucketRow>> {
  const useful = spans.filter((span) => span.to > span.from);
  if (useful.length === 0) {
    return [];
  }
  const measures = sql.raw(CORE_MEASURES.map((name) => `"${name}"`).join(', '));
  const result = await db.execute<Record<string, unknown>>(sql`
    SELECT grain, ${epochMs('bucket_start')} AS t, type, deploy_id, ${measures},
      p50_ms, p95_ms, latency_bins, ${epochMs('updated_at')} AS u
    FROM insight_core
    WHERE project_id = ${projectId} AND (${spanFilter(useful)})`);
  return result.rows.map((row) => {
    const m = {} as Record<CoreMeasure, number>;
    for (const name of CORE_MEASURES) {
      m[name] = finite(row[name]);
    }
    return {
      grain: row.grain as InsightCoreGrain,
      start: finite(row.t),
      type: String(row.type ?? ''),
      deployId: String(row.deploy_id ?? ''),
      m,
      p50: nullableNumber(row.p50_ms),
      p95: nullableNumber(row.p95_ms),
      bins: Array.isArray(row.latency_bins) ? row.latency_bins.map(finite) : [],
      updatedAt: finite(row.u),
    };
  });
}

function floorTo(at: number, size: number): number {
  return Math.floor(at / size) * size;
}

/**
 * The rows that count once: a 1d row covers its day, a 1h row its hour, and 5m rows
 * only an hour with no 1h row. Grains coarser than `maxGrainMs` are left out.
 */
export function effectiveCoreRows<Row extends { grain: InsightCoreGrain; start: number }>(
  rows: ReadonlyArray<Row>,
  maxGrainMs: number,
): Array<Row> {
  const days = new Set<number>();
  const hours = new Set<number>();
  for (const row of rows) {
    if (row.grain === '1d' && maxGrainMs >= DAY_MS) {
      days.add(row.start);
    } else if (row.grain === '1h') {
      hours.add(row.start);
    }
  }
  return rows.filter((row) => {
    if (GRAIN_MS[row.grain] > maxGrainMs) {
      return false;
    }
    if (row.grain === '1d') {
      return true;
    }
    if (days.has(floorTo(row.start, DAY_MS))) {
      return false;
    }
    return row.grain === '1h' || !hours.has(floorTo(row.start, HOUR_MS));
  });
}

/** The core spans a window needs: 1d only for day buckets; 5m only for recent hours. */
export function coreSpans(window: VisitWindow, now: number): Array<GrainSpan> {
  const from = window.from.getTime();
  const to = now + 1;
  const spans: Array<GrainSpan> = [
    // 5m rows matter only for hours SETTLE has not written yet.
    { grain: '5m', from: Math.max(from, floorTo(now, HOUR_MS) - 6 * HOUR_MS), to },
  ];
  if (window.bucketSeconds * 1000 >= DAY_MS) {
    // 1h rows are kept 8 days; older days have 1d rows.
    spans.push(
      { grain: '1d', from, to },
      { grain: '1h', from: Math.max(from, floorTo(now, DAY_MS) - 8 * DAY_MS), to },
    );
  } else {
    spans.push({ grain: '1h', from, to });
  }
  return spans;
}

/** The window bucket that holds `at`, or -1. */
export function bucketIndex(window: VisitWindow, at: number): number {
  const size = window.bucketSeconds * 1000;
  const first = window.buckets[0] * 1000;
  const index = Math.floor((at - first) / size);
  return index >= 0 && index < window.buckets.length ? index : -1;
}

/**
 * Adds `value` for a source bucket [start, start + sizeMs) to `target`. A source no
 * larger than a window bucket lands in one bucket; a larger one (a 1d row in 6h
 * buckets) is spread over the buckets it covers by `weights`, or evenly without any.
 */
export function addSpread(
  target: Array<number>,
  window: VisitWindow,
  start: number,
  sizeMs: number,
  value: number,
  weights: ReadonlyArray<number> | null,
): void {
  const bucketMs = window.bucketSeconds * 1000;
  if (sizeMs <= bucketMs) {
    const index = bucketIndex(window, start);
    if (index >= 0) {
      target[index] += value;
    }
    return;
  }
  const covered: Array<number> = [];
  for (let at = start; at < start + sizeMs; at += bucketMs) {
    const index = bucketIndex(window, at);
    if (index >= 0) {
      covered.push(index);
    }
  }
  if (covered.length === 0) {
    return;
  }
  const total = covered.reduce((sum, index) => sum + (weights?.[index] ?? 0), 0);
  for (const index of covered) {
    target[index] += total > 0 ? (value * (weights?.[index] ?? 0)) / total : value / covered.length;
  }
}

// ---------------------------------------------------------------------------
// Dims rows with per-bucket data (host totals and the crawlers set).
// ---------------------------------------------------------------------------

export type DimsBucketRow = {
  grain: '1h' | '1d';
  start: number;
  dim: 'pages' | 'bots' | 'audience';
  hostTotals: HostTotals;
  /** `entries.crawlers` of a bots row; `null` for pages rows. */
  crawlers: unknown;
};

/** `host_totals` of a dims row: host → the dim's total measures. */
type HostTotals = Record<string, Array<number>>;

function readHostTotals(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const totals: HostTotals = {};
  for (const [host, measures] of Object.entries(value)) {
    if (Array.isArray(measures)) {
      totals[host] = measures.map(finite);
    }
  }
  return totals;
}

/** Pages, bots and audience dims rows of one project: host totals, and the crawlers set of bots rows. */
export async function readDimsBuckets(
  db: DbOrTx,
  projectId: string,
  window: VisitWindow,
  now: number,
): Promise<Array<DimsBucketRow>> {
  const from = window.from.getTime();
  const spans: Array<GrainSpan> = [{ grain: '1h', from, to: now + 1 }];
  if (window.bucketSeconds * 1000 > HOUR_MS) {
    spans.push({ grain: '1d', from: floorTo(from, DAY_MS), to: now + 1 });
  }
  const result = await db.execute<Record<string, unknown>>(sql`
    SELECT grain, ${epochMs('bucket_start')} AS t, dim, host_totals,
      CASE WHEN dim = 'bots' THEN entries -> 'crawlers' ELSE NULL END AS crawlers
    FROM insight_dims
    WHERE project_id = ${projectId} AND dim IN ('pages', 'bots', 'audience') AND (${spanFilter(spans)})`);
  return result.rows.map((row) => ({
    grain: row.grain === '1d' ? '1d' : '1h',
    start: finite(row.t),
    dim: row.dim === 'bots' || row.dim === 'audience' ? row.dim : 'pages',
    hostTotals: readHostTotals(row.host_totals),
    crawlers: row.crawlers ?? null,
  }));
}

/** 1d rows win their day; 1h rows count for days without one. Per dim. */
export function effectiveDimsRows(rows: ReadonlyArray<DimsBucketRow>): Array<DimsBucketRow> {
  const days = new Set(
    rows.flatMap((row) => (row.grain === '1d' ? [`${row.dim}:${row.start}`] : [])),
  );
  return rows.filter(
    (row) => row.grain === '1d' || !days.has(`${row.dim}:${floorTo(row.start, DAY_MS)}`),
  );
}

/** Epoch ms of the project's oldest core row, or `null`. */
export async function readOldestCoreBucket(db: DbOrTx, projectId: string): Promise<number | null> {
  const result = await db.execute<{ t: unknown }>(sql`
    SELECT ${epochMs('min(bucket_start)')} AS t FROM insight_core WHERE project_id = ${projectId}`);
  return nullableNumber(result.rows[0]?.t);
}

export type ProductionDeploy = { id: string; deployedAt: number; commit: string | null };

/** A `timestamp without time zone` column read back as UTC. */
function utcTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value !== 'string' || value === '') {
    return null;
  }
  const text = value.includes('T') ? value : value.replace(' ', 'T');
  const last = text.at(-1);
  const zoned = last === 'Z' || text.lastIndexOf('+') > 10 || text.lastIndexOf('-') > 10;
  const time = Date.parse(zoned ? text : `${text}Z`);
  return Number.isFinite(time) ? time : null;
}

/** The newest production deploys that went live (`deployed_at` set). */
export async function readProductionDeploys(
  db: DbOrTx,
  projectId: string,
  limit: number,
): Promise<Array<ProductionDeploy>> {
  const result = await db.execute<{ id: string; deployed_at: unknown; commit: unknown }>(sql`
    SELECT id, deployed_at, commit FROM deployments
    WHERE project_id = ${projectId} AND deployed_at IS NOT NULL
    ORDER BY deployed_at DESC, id DESC
    LIMIT ${limit}`);
  return result.rows.flatMap((row) => {
    const deployedAt = utcTimestamp(row.deployed_at);
    return deployedAt === null
      ? []
      : [
          {
            id: row.id,
            deployedAt,
            commit: typeof row.commit === 'string' && row.commit !== '' ? row.commit : null,
          },
        ];
  });
}

/** Production deploys that went live in `[from, to)`, oldest first, for chart markers. */
export async function readDeployMarkers(
  db: DbOrTx,
  projectId: string,
  from: Date,
  to: Date,
  limit = 50,
): Promise<Array<{ id: string; deployedAt: string }>> {
  const result = await db.execute<{ id: string; deployed_at: unknown }>(sql`
    SELECT id, deployed_at FROM (
      SELECT id, deployed_at FROM deployments
      WHERE project_id = ${projectId} AND deployed_at >= ${from.toISOString()}
        AND deployed_at < ${to.toISOString()}
      ORDER BY deployed_at DESC, id DESC
      LIMIT ${limit}
    ) newest
    ORDER BY deployed_at, id`);
  return result.rows.flatMap((row) => {
    const at = utcTimestamp(row.deployed_at);
    return at === null ? [] : [{ id: row.id, deployedAt: visitTime(new Date(at)) }];
  });
}

export type ProjectTrafficOverview = {
  requests5m: number;
  requests15m: number;
  lastSeenAt: string | null;
  sparkline5m: Array<number>;
  responses4xx15m: number;
  responses5xx15m: number;
  errorRate5xx15m: number;
};

export const SPARKLINE_BUCKETS = 20;
const FIVE_MINUTES = 5 * MINUTE_MS;

export function emptyTrafficOverview(): ProjectTrafficOverview {
  return {
    requests5m: 0,
    requests15m: 0,
    lastSeenAt: null,
    sparkline5m: Array.from({ length: SPARKLINE_BUCKETS }, () => 0),
    responses4xx15m: 0,
    responses5xx15m: 0,
    errorRate5xx15m: 0,
  };
}

/**
 * The project list's traffic from the newest 5m core rows (product call a): the
 * sparkline is 20 five-minute points ending at `end`, `requests5m` the last one, and
 * health the last three. `lastSeenAt` is the end of the newest bucket with requests
 * in those three. No Cloudflare call.
 */
export async function readProjectTrafficOverview(
  db: DbOrTx,
  projectIds: ReadonlyArray<string>,
  end: number,
): Promise<Map<string, ProjectTrafficOverview>> {
  const overview = new Map<string, ProjectTrafficOverview>();
  for (const id of projectIds) {
    overview.set(id, emptyTrafficOverview());
  }
  if (projectIds.length === 0) {
    return overview;
  }
  const first = end - SPARKLINE_BUCKETS * FIVE_MINUTES;
  const result = await db.execute<Record<string, unknown>>(sql`
    SELECT project_id, ${epochMs('bucket_start')} AS t,
      SUM(requests) AS requests, SUM(s4xx) AS s4xx, SUM(s5xx) AS s5xx
    FROM insight_core
    WHERE grain = '5m'
      AND project_id IN (${sql.join(
        projectIds.map((id) => sql`${id}`),
        sql`, `,
      )})
      AND bucket_start >= ${iso(first)}::timestamptz AND bucket_start < ${iso(end)}::timestamptz
    GROUP BY project_id, bucket_start`);
  const healthFrom = end - 3 * FIVE_MINUTES;
  const newest = new Map<string, number>();
  for (const row of result.rows) {
    const entry = overview.get(String(row.project_id));
    if (!entry) {
      continue;
    }
    const start = finite(row.t);
    const requests = Math.round(finite(row.requests));
    const index = Math.floor((start - first) / FIVE_MINUTES);
    if (index < 0 || index >= SPARKLINE_BUCKETS) {
      continue;
    }
    entry.sparkline5m[index] += requests;
    if (index === SPARKLINE_BUCKETS - 1) {
      entry.requests5m += requests;
    }
    if (start >= healthFrom) {
      entry.requests15m += requests;
      entry.responses4xx15m += Math.round(finite(row.s4xx));
      entry.responses5xx15m += Math.round(finite(row.s5xx));
      if (requests > 0) {
        newest.set(
          String(row.project_id),
          Math.max(newest.get(String(row.project_id)) ?? 0, start),
        );
      }
    }
  }
  for (const [id, entry] of overview) {
    entry.errorRate5xx15m = entry.requests15m === 0 ? 0 : entry.responses5xx15m / entry.requests15m;
    const start = newest.get(id);
    entry.lastSeenAt = start === undefined ? null : iso(start + FIVE_MINUTES);
  }
  return overview;
}
