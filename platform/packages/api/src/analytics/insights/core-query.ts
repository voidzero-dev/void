/**
 * CORE and SETTLE: one cross-project Analytics Engine query per shard (design
 * doc 0107, plan "reports"). CORE reads 5-minute buckets, SETTLE reads closed
 * hours. Both use the same columns:
 *
 *   counts weighted by _sample_interval · bytes · views · human visits · bot share
 *   · 4xx / 404 / bot 4xx / 5xx / platform failures · cache status · exact
 *   p50/p95 · a cumulative latency histogram (48 bounds, ratio 1.25)
 *
 * Preview requests (double10 = 1) and Browser Run rows (blob2 = 'browser') are
 * left out. Rows written before row v2 read double10 = 0, so older preview
 * traffic stays in. Aliases are never column names: an alias would replace
 * the column of the same name in WHERE (Phase 0 check 7).
 */
import { isProjectId } from '../../id.ts';
import { analyticsStringLiteral, formatAnalyticsDate } from '../../routes/usage.ts';

/** Geometric bounds from 1 ms to 30 s with ratio 1.25 (Phase 0 check 3): 48 values. */
export const INSIGHT_LATENCY_BOUNDS_MS: ReadonlyArray<number> = (() => {
  const bounds: Array<number> = [];
  for (let bound = 1; bound < 30_000; bound *= 1.25) {
    bounds.push(Math.round(bound * 100) / 100);
  }
  bounds.push(30_000);
  return bounds;
})();

/** One bin per bound plus the last bin (at or above 30 s). */
export const INSIGHT_LATENCY_BIN_COUNT = INSIGHT_LATENCY_BOUNDS_MS.length + 1;

const SI = '_sample_interval';

/** Measure columns in the order the writer stores them. */
export const CORE_MEASURES = [
  'requests',
  'bytes',
  'views',
  'visits',
  'bot_requests',
  'bot_views',
  's4xx',
  's404',
  'bot_s4xx',
  's5xx',
  'platform_failures',
  'cache_hit',
  'cache_stale',
  'cache_miss',
  'cache_bypass',
  'cache_storage',
] as const;
export type CoreMeasure = (typeof CORE_MEASURES)[number];

/**
 * The SQL expression and result alias of each measure. Cache codes: dispatch double8.
 * Visits count humans only, like the D1/D2 lists: dispatch sets the visit flag on bot views
 * too. The if() gates the integer weight: AE refuses if() branches of Double and Integer.
 */
const MEASURE_SQL: Readonly<Record<CoreMeasure, readonly [string, string]>> = {
  requests: [`SUM(${SI})`, 'm_req'],
  bytes: [`SUM(${SI} * double2)`, 'm_bytes'],
  views: [`SUM(${SI} * double5)`, 'm_views'],
  visits: [`SUM(if(blob15 = '', ${SI}, 0) * double9)`, 'm_visits'],
  bot_requests: [`SUM(if(blob15 != '', ${SI}, 0))`, 'm_bot_req'],
  bot_views: [`SUM(if(blob15 != '' AND double5 > 0, ${SI}, 0))`, 'm_bot_views'],
  s4xx: [`SUM(if(blob4 LIKE '4%', ${SI}, 0))`, 'm_s4'],
  s404: [`SUM(if(blob4 = '404', ${SI}, 0))`, 'm_s404'],
  bot_s4xx: [`SUM(if(blob4 LIKE '4%' AND blob15 != '', ${SI}, 0))`, 'm_bot_s4'],
  s5xx: [`SUM(if(blob4 LIKE '5%', ${SI}, 0))`, 'm_s5'],
  platform_failures: [`SUM(if(blob6 != '', ${SI}, 0))`, 'm_pfail'],
  cache_hit: [`SUM(if(double8 = 2, ${SI}, 0))`, 'm_hit'],
  cache_stale: [`SUM(if(double8 = 3, ${SI}, 0))`, 'm_stale'],
  cache_miss: [`SUM(if(double8 = 4, ${SI}, 0))`, 'm_miss'],
  cache_bypass: [`SUM(if(double8 = 5, ${SI}, 0))`, 'm_bypass'],
  cache_storage: [`SUM(if(double8 = 6, ${SI}, 0))`, 'm_storage'],
};

/**
 * A shard: a blob1 string range (Phase 0 check 1, compared byte by byte).
 * Bounds are `proj_` plus up to 4 characters of 0-9a-z; `null` is open.
 */
export type ShardRange = Readonly<{ lo: string | null; hi: string | null }>;

function isShardBound(value: string): boolean {
  if (!value.startsWith('proj_') || value.length < 6 || value.length > 9) {
    return false;
  }
  for (const char of value.slice(5)) {
    const digit = char >= '0' && char <= '9';
    const letter = char >= 'a' && char <= 'z';
    if (!digit && !letter) {
      return false;
    }
  }
  return true;
}

/** ` AND blob1 >= lo AND blob1 < hi` for a shard; open bounds are left out. */
export function shardPredicate(range: ShardRange): string {
  const parts: Array<string> = [];
  for (const [bound, operator] of [
    [range.lo, '>='],
    [range.hi, '<'],
  ] as const) {
    if (bound === null) {
      continue;
    }
    if (!isShardBound(bound)) {
      throw new TypeError(`invalid shard bound ${JSON.stringify(bound)}`);
    }
    parts.push(` AND blob1 ${operator} ${analyticsStringLiteral(bound)}`);
  }
  return parts.join('');
}

type CoreQueryInput = Readonly<{
  dataset: string;
  /** 300 for CORE (5m rows), 3600 for SETTLE (1h rows). */
  grainSeconds: 300 | 3600;
  from: Date;
  to: Date;
  shard: ShardRange;
}>;

/** A dataset name of letters, digits and `_` (it is written into SQL as is). */
export function isDatasetName(name: string): boolean {
  if (name.length === 0 || name.length > 64) {
    return false;
  }
  for (const char of name) {
    const ok =
      (char >= 'a' && char <= 'z') ||
      (char >= 'A' && char <= 'Z') ||
      (char >= '0' && char <= '9') ||
      char === '_';
    if (!ok) {
      return false;
    }
  }
  return true;
}

/** FROM, the base filter shared by CORE and DIMS, the window and `predicate`. */
export function analyticsWindow(dataset: string, from: Date, to: Date, predicate: string) {
  if (!isDatasetName(dataset)) {
    throw new TypeError(`invalid dataset ${JSON.stringify(dataset)}`);
  }
  return [
    `FROM ${dataset}`,
    `WHERE blob2 != 'browser' AND double10 = 0`,
    `AND timestamp >= toDateTime('${formatAnalyticsDate(from)}')`,
    `AND timestamp < toDateTime('${formatAnalyticsDate(to)}')${predicate}`,
  ];
}

/** The CORE (or SETTLE, with `grainSeconds: 3600`) query for one shard and window. */
export function buildCoreQuery(input: CoreQueryInput): string {
  const { dataset, grainSeconds, from, to } = input;
  if (from.getTime() >= to.getTime() || from.getTime() % (grainSeconds * 1000) !== 0) {
    throw new RangeError('the window must start on a bucket edge and end after it starts');
  }
  const columns = [
    'blob1 AS c_project',
    `intDiv(toUnixTimestamp(timestamp), ${grainSeconds}) * ${grainSeconds} AS c_bucket`,
    'blob2 AS c_type',
    'blob19 AS c_deploy',
    ...CORE_MEASURES.map((measure) => `${MEASURE_SQL[measure][0]} AS ${MEASURE_SQL[measure][1]}`),
    `quantileExactWeighted(0.5)(double3, ${SI}) AS m_p50`,
    `quantileExactWeighted(0.95)(double3, ${SI}) AS m_p95`,
    ...INSIGHT_LATENCY_BOUNDS_MS.map(
      (bound, index) => `SUM(if(double3 < ${bound}, ${SI}, 0)) AS h${index + 1}`,
    ),
  ];
  return [
    `SELECT ${columns.join(', ')}`,
    ...analyticsWindow(dataset, from, to, shardPredicate(input.shard)),
    'GROUP BY c_project, c_bucket, c_type, c_deploy',
    'FORMAT JSON',
  ].join(' ');
}

export type CoreRow = {
  projectId: string;
  /** Epoch ms of the bucket start. */
  bucketStart: number;
  type: string;
  deployId: string;
  measures: Record<CoreMeasure, number>;
  p50: number | null;
  p95: number | null;
  /** Per-bin counts (`INSIGHT_LATENCY_BIN_COUNT` entries). */
  bins: Array<number>;
};

export function cellNumber(value: unknown): number {
  const number =
    typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(number) ? number : 0;
}

function cellQuantile(value: unknown): number | null {
  const number =
    typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/** Short label text (type, deploy ID): a string of at most 200 characters, else ''. */
function cellLabel(value: unknown): string {
  return typeof value === 'string' && value.length <= 200 ? value : '';
}

/** Per-bin counts from cumulative columns `h1`..`h<count>`; the last bin is what is left of `total`. */
export function binsFromCumulative(row: Record<string, unknown>, count: number, total: number) {
  const bins: Array<number> = [];
  let previous = 0;
  for (let index = 1; index <= count; index++) {
    const cumulative = cellNumber(row[`h${index}`]);
    bins.push(Math.max(0, cumulative - previous));
    previous = Math.max(previous, cumulative);
  }
  bins.push(Math.max(0, total - previous));
  return bins;
}

/**
 * Rows of a CORE/SETTLE answer. Rows whose blob1 is not a project ID are
 * dropped (the writer's JOIN on projects drops unknown IDs too). The
 * cumulative histogram becomes per-bin counts; the last bin is what is left
 * of `requests`.
 */
export function parseCoreRows(data: ReadonlyArray<unknown>): Array<CoreRow> {
  const rows: Array<CoreRow> = [];
  for (const raw of data) {
    if (typeof raw !== 'object' || raw === null) {
      continue;
    }
    const row = raw as Record<string, unknown>;
    const projectId = row.c_project;
    if (!isProjectId(projectId)) {
      continue;
    }
    const measures = {} as Record<CoreMeasure, number>;
    for (const measure of CORE_MEASURES) {
      measures[measure] = cellNumber(row[MEASURE_SQL[measure][1]]);
    }
    rows.push({
      projectId,
      bucketStart: cellNumber(row.c_bucket) * 1000,
      type: cellLabel(row.c_type),
      deployId: cellLabel(row.c_deploy),
      measures,
      p50: cellQuantile(row.m_p50),
      p95: cellQuantile(row.m_p95),
      bins: binsFromCumulative(row, INSIGHT_LATENCY_BOUNDS_MS.length, measures.requests),
    });
  }
  return rows;
}
