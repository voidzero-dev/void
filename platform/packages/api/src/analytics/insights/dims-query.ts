/**
 * DIMS: the D1-D5 list families (design doc 0101, plan "reports"). Each is one
 * cross-project Analytics Engine query per shard, with no per-project LIMIT:
 * the JS list builder (`lists.ts`) gets the full spread and trims each project
 * to its top K.
 *
 *   D1 pages     host · path · kind               views · visits         (human views)
 *   D2 sources   host · referrer · path           views · visits         (human views)
 *   D3 audience  host · country · device · browser · is_bot   requests · views · nav views
 *   D4 bots      host · label · group · path · class · status class
 *                                                 requests · views · bytes · last seen
 *   D5 paths     path · type · status · is_bot    requests · 8 latency bins · last seen
 *
 * Same base filter as CORE: no Browser Run rows, no preview rows, the window
 * and the shard range (or an IN list for the new-project pass, one project
 * for a deploy boost). Counts are weighted by `_sample_interval`. Aliases are
 * never column names (Phase 0 check 7).
 */
import { isProjectId } from '../../id.ts';
import { analyticsStringLiteral, formatAnalyticsDate } from '../../routes/usage.ts';
import { cellNumber, isDatasetName, shardPredicate } from './core-query.ts';
import type { ShardRange } from './core-query.ts';

export const DIMS_FAMILIES = ['d1', 'd2', 'd3', 'd4', 'd5'] as const;
export type DimsFamily = (typeof DIMS_FAMILIES)[number];

/** The `insight_dims.dim` each family writes. */
export const FAMILY_DIM = {
  d1: 'pages',
  d2: 'sources',
  d3: 'audience',
  d4: 'bots',
  d5: 'paths',
} as const satisfies Record<DimsFamily, string>;

/** D5 coarse latency bounds in ms: 7 cumulative columns, 8 bins. */
export const D5_LATENCY_BOUNDS_MS: ReadonlyArray<number> = [50, 100, 250, 500, 1000, 2500, 5000];

/** Projects in one IN list (plan "scheduler": ≤400 IDs). */
export const MAX_IN_LIST = 400;

const SI = '_sample_interval';

/** Where a DIMS query reads: a shard range, or a list of projects. */
export type DimsTarget =
  | Readonly<{ shard: ShardRange }>
  | Readonly<{ projects: ReadonlyArray<string> }>;

export type DimsQueryInput = Readonly<{
  dataset: string;
  family: DimsFamily;
  from: Date;
  to: Date;
  target: DimsTarget;
  /**
   * Drop groups under this many weighted requests (views for D1/D2): a shard
   * of one project too big for a single answer still fits. The list keeps the
   * floor, so its bound stays honest.
   */
  minCount?: number;
}>;

type FamilySql = Readonly<{
  keys: ReadonlyArray<readonly [string, string]>;
  measures: ReadonlyArray<readonly [string, string]>;
  where: string;
  /** The aggregate a `minCount` floor applies to. */
  having: string;
}>;

const HUMAN_VIEWS = "double5 > 0 AND blob15 = ''";
const VIEWS: readonly [string, string] = [`SUM(${SI} * double5)`, 'm_views'];
const VISITS: readonly [string, string] = [`SUM(${SI} * double9)`, 'm_visits'];
const REQUESTS: readonly [string, string] = [`SUM(${SI})`, 'm_req'];
const LAST_SEEN: readonly [string, string] = ['max(toUnixTimestamp(timestamp))', 'm_last'];
/** Views of client navigations (blob7 kind 'nav'); the rest are document views. */
const NAV_VIEWS: readonly [string, string] = [
  `SUM(if(blob7 = 'nav', ${SI} * double5, 0))`,
  'm_nav',
];
const IS_BOT: readonly [string, string] = ["if(blob15 != '', 1, 0)", 'c_bot'];
const HOST: readonly [string, string] = ['blob18', 'c_host'];

const FAMILY_SQL: Readonly<Record<DimsFamily, FamilySql>> = {
  d1: {
    keys: [HOST, ['blob8', 'c_path'], ['blob7', 'c_kind']],
    measures: [VIEWS, VISITS],
    where: HUMAN_VIEWS,
    having: VIEWS[0],
  },
  d2: {
    keys: [HOST, ['blob10', 'c_ref'], ['blob8', 'c_path']],
    measures: [VIEWS, VISITS],
    where: HUMAN_VIEWS,
    having: VIEWS[0],
  },
  d3: {
    keys: [HOST, ['blob11', 'c_country'], ['blob12', 'c_device'], ['blob13', 'c_browser'], IS_BOT],
    measures: [REQUESTS, VIEWS, NAV_VIEWS],
    where: '',
    having: REQUESTS[0],
  },
  d4: {
    keys: [
      HOST,
      ['blob14', 'c_label'],
      ['blob15', 'c_group'],
      ['blob17', 'c_path'],
      ['double7', 'c_class'],
      ['substring(blob4, 1, 1)', 'c_sc'],
    ],
    measures: [REQUESTS, VIEWS, [`SUM(${SI} * double2)`, 'm_bytes'], LAST_SEEN],
    where: "blob15 != ''",
    having: REQUESTS[0],
  },
  d5: {
    keys: [['blob17', 'c_path'], ['blob2', 'c_type'], ['blob4', 'c_status'], IS_BOT],
    measures: [
      REQUESTS,
      ...D5_LATENCY_BOUNDS_MS.map(
        (bound, index) => [`SUM(if(double3 < ${bound}, ${SI}, 0))`, `h${index + 1}`] as const,
      ),
      LAST_SEEN,
    ],
    where: "(blob4 LIKE '4%' OR blob4 LIKE '5%' OR blob2 IN ('ssr', 'isr', 'api'))",
    having: REQUESTS[0],
  },
};

function targetPredicate(target: DimsTarget): string {
  if ('shard' in target) {
    return shardPredicate(target.shard);
  }
  const ids = target.projects;
  if (ids.length === 0 || ids.length > MAX_IN_LIST) {
    throw new RangeError(`an IN list holds 1 to ${MAX_IN_LIST} projects`);
  }
  for (const id of ids) {
    if (!isProjectId(id)) {
      throw new TypeError(`invalid project ID ${JSON.stringify(id)}`);
    }
  }
  return ids.length === 1
    ? ` AND blob1 = ${analyticsStringLiteral(ids[0])}`
    : ` AND blob1 IN (${ids.map((id) => analyticsStringLiteral(id)).join(', ')})`;
}

/** The D1-D5 query for one target and window (5-minute edges). */
export function buildDimsQuery(input: DimsQueryInput): string {
  const { dataset, family, from, to } = input;
  if (!isDatasetName(dataset)) {
    throw new TypeError(`invalid dataset ${JSON.stringify(dataset)}`);
  }
  if (
    from.getTime() >= to.getTime() ||
    from.getTime() % 300_000 !== 0 ||
    to.getTime() % 300_000 !== 0
  ) {
    throw new RangeError('the window must run between 5-minute edges and end after it starts');
  }
  const spec = FAMILY_SQL[family];
  const columns = [
    'blob1 AS c_project',
    ...spec.keys.map(([expression, alias]) => `${expression} AS ${alias}`),
    ...spec.measures.map(([expression, alias]) => `${expression} AS ${alias}`),
  ];
  const minCount = input.minCount ?? 0;
  if (!Number.isInteger(minCount) || minCount < 0) {
    throw new RangeError('minCount must be a whole number');
  }
  return [
    `SELECT ${columns.join(', ')}`,
    `FROM ${dataset}`,
    `WHERE blob2 != 'browser' AND double10 = 0`,
    `AND timestamp >= toDateTime('${formatAnalyticsDate(from)}')`,
    `AND timestamp < toDateTime('${formatAnalyticsDate(to)}')${targetPredicate(input.target)}`,
    ...(spec.where ? [`AND ${spec.where}`] : []),
    `GROUP BY c_project, ${spec.keys.map(([, alias]) => alias).join(', ')}`,
    ...(minCount > 0 ? [`HAVING ${spec.having} >= ${minCount}`] : []),
    'FORMAT JSON',
  ].join(' ');
}

/** One answer row: the project, its key cells and its measures, in the family's order. */
export type DimsRow = {
  projectId: string;
  key: Array<string | number>;
  measures: Array<number>;
};

/** Longest path or label kept; a longer cell reads as ''. */
const MAX_CELL_CHARS = 1024;

function cellText(value: unknown): string {
  if (typeof value === 'number') {
    return String(value);
  }
  return typeof value === 'string' && value.length <= MAX_CELL_CHARS ? value : '';
}

/**
 * Rows of a D1-D5 answer, keys and measures in the family's column order.
 * Rows whose blob1 is not a project ID are dropped. D5's cumulative latency
 * columns become 8 per-bin counts. D4's content class and the is_bot flags
 * are numbers.
 */
export function parseDimsRows(family: DimsFamily, data: ReadonlyArray<unknown>): Array<DimsRow> {
  const spec = FAMILY_SQL[family];
  const rows: Array<DimsRow> = [];
  for (const raw of data) {
    if (typeof raw !== 'object' || raw === null) {
      continue;
    }
    const row = raw as Record<string, unknown>;
    if (!isProjectId(row.c_project)) {
      continue;
    }
    const key = spec.keys.map(([, alias]) =>
      alias === 'c_bot' || alias === 'c_class' ? cellNumber(row[alias]) : cellText(row[alias]),
    );
    let measures: Array<number>;
    if (family === 'd5') {
      const requests = cellNumber(row.m_req);
      const bins: Array<number> = [];
      let previous = 0;
      for (let index = 1; index <= D5_LATENCY_BOUNDS_MS.length; index++) {
        const cumulative = cellNumber(row[`h${index}`]);
        bins.push(Math.max(0, cumulative - previous));
        previous = Math.max(previous, cumulative);
      }
      bins.push(Math.max(0, requests - previous));
      measures = [requests, ...bins, cellNumber(row.m_last)];
    } else {
      measures = spec.measures.map(([, alias]) => cellNumber(row[alias]));
    }
    rows.push({ projectId: row.c_project, key, measures });
  }
  return rows;
}
