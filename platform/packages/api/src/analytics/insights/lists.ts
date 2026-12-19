/**
 * Insights top lists (design doc 0107 "reports", "storage").
 *
 * One DIMS answer holds the full spread of a window for every project of a
 * shard. `buildDims` turns it into one `insight_dims` record per project:
 *
 *   family rows ─▶ per set: project the key, add up, sort by the rank measure
 *              ─▶ keep the top K (or the whole set up to a cap)
 *              ─▶ the rest goes into an exact `other` row and a `floor`
 *                 (no dropped entry ranks above it); `complete` = nothing dropped
 *              ─▶ exact per-host totals for the `host` views series
 *
 * `mergeListSources` adds stored sets over several buckets (24h and 7d at read
 * time, 30d and 90d once a day). An entry missing from an incomplete bucket
 * can hide up to that bucket's floor there, so the merged `bound` is the sum
 * of those floors, and the merged `floor` is the trim floor plus that bound.
 */
import { INSIGHT_LATENCY_BOUNDS_MS } from './core-query.ts';
import { D5_LATENCY_BOUNDS_MS, FAMILY_DIM } from './dims-query.ts';
import type { DimsFamily, DimsRow } from './dims-query.ts';

export type ListCell = string | number;
type MeasureOp = 'sum' | 'max';

/** How many entries a set keeps. */
export type ListLimit =
  | Readonly<{ kind: 'top'; n: number }>
  /** All entries up to `n`, else the top `n`. */
  | Readonly<{ kind: 'whole'; n: number }>
  | Readonly<{ kind: 'all' }>
  /** Per host: the top `n` non-asset entries and the top `asset` asset entries (content class 7). */
  | Readonly<{ kind: 'perHost'; n: number; asset: number }>
  /** The top `n` of each group the spec's `group` names, so a busy group cannot push out a quiet one. */
  | Readonly<{ kind: 'perGroup'; n: number }>;

type ListSpec = Readonly<{
  name: InsightListName;
  family: DimsFamily;
  keyColumns: ReadonlyArray<string>;
  measureColumns: ReadonlyArray<string>;
  ops: ReadonlyArray<MeasureOp>;
  /** The measure entries are ranked by. */
  rank: number;
  /** Index of the host cell in the key, or `null` (D5 has no host). */
  hostColumn: number | null;
  /** Index of the content class cell, for `perHost` asset limits. */
  classColumn: number | null;
  /** The group of an entry's key, for `perGroup` limits. */
  group: ((key: ReadonlyArray<ListCell>) => string) | null;
  hourly: ListLimit;
  daily: ListLimit;
  /** Hidden in minimal mode (path or referrer), and stripped from stored rows. */
  minimalHidden: boolean;
  project(row: DimsRow): { key: Array<ListCell>; measures: Array<number> } | null;
}>;

/** dispatch double7: 7 = static asset. */
const ASSET_CLASS = 7;

/** A referrer that is the request host itself (www. ignored) is not a source. */
function sameHost(referrer: ListCell, host: ListCell): boolean {
  const bare = (value: ListCell) => {
    const text = String(value).toLowerCase();
    return text.startsWith('www.') ? text.slice(4) : text;
  };
  return bare(referrer) === bare(host);
}

function isErrorStatus(status: ListCell): boolean {
  const text = String(status);
  return text.startsWith('4') || text.startsWith('5');
}

/**
 * A failing path's allowance: 5xx, 404 or another 4xx, for humans or bots. The Errors
 * report lists 5xx and 404 paths and filters by traffic after the cut, so bot 404s from
 * scanners must not push out a rare 5xx or a human's 404.
 */
function failingGroup(key: ReadonlyArray<ListCell>): string {
  const status = String(key[2]);
  const kind = status.startsWith('5') ? '5xx' : status === '404' ? '404' : '4xx';
  return `${kind}:${String(key[3])}`;
}

const D5_BIN_COLUMNS = Array.from(
  { length: D5_LATENCY_BOUNDS_MS.length + 1 },
  (_, index) => `b${index + 1}`,
);

/** Defaults: ranked by the first measure, host first, no class column, all sums, hidden in minimal mode. */
const SPEC_INPUT = {
  // Ranked per page (host and path), as the reports add it up; nav views keep the
  // document and in-app navigation split.
  pages: {
    family: 'd1',
    keyColumns: ['host', 'path'],
    measureColumns: ['views', 'visits', 'nav_views'],
    hourly: { kind: 'top', n: 100 },
    daily: { kind: 'top', n: 500 },
    project: (row) => ({
      key: [row.key[0], row.key[1]],
      measures: [row.measures[0], row.measures[1], row.key[2] === 'nav' ? row.measures[0] : 0],
    }),
  },
  landing: {
    family: 'd1',
    keyColumns: ['host', 'path'],
    measureColumns: ['visits', 'views'],
    hourly: { kind: 'top', n: 100 },
    daily: { kind: 'top', n: 500 },
    project: (row) =>
      row.measures[1] > 0
        ? { key: [row.key[0], row.key[1]], measures: [row.measures[1], row.measures[0]] }
        : null,
  },
  referrers: {
    family: 'd2',
    keyColumns: ['host', 'referrer'],
    measureColumns: ['views', 'visits'],
    hourly: { kind: 'top', n: 50 },
    daily: { kind: 'top', n: 200 },
    project: (row) =>
      sameHost(row.key[1], row.key[0])
        ? null
        : { key: [row.key[0], row.key[1]], measures: row.measures },
  },
  ref_pages: {
    family: 'd2',
    keyColumns: ['host', 'referrer', 'path'],
    measureColumns: ['views', 'visits'],
    hourly: { kind: 'top', n: 100 },
    daily: { kind: 'top', n: 500 },
    project: (row) =>
      row.key[1] === '' || sameHost(row.key[1], row.key[0])
        ? null
        : { key: row.key, measures: row.measures },
  },
  audience: {
    family: 'd3',
    keyColumns: ['host', 'country', 'device', 'browser', 'is_bot'],
    measureColumns: ['requests', 'views'],
    rank: 1,
    hourly: { kind: 'whole', n: 2000 },
    daily: { kind: 'whole', n: 2000 },
    minimalHidden: false,
    project: (row) => ({ key: row.key, measures: row.measures.slice(0, 2) }),
  },
  crawlers: {
    family: 'd4',
    keyColumns: ['host', 'label', 'group', 'class', 'status_class'],
    measureColumns: ['requests', 'views', 'bytes', 'last_seen'],
    ops: ['sum', 'sum', 'sum', 'max'],
    classColumn: 3,
    hourly: { kind: 'all' },
    daily: { kind: 'all' },
    minimalHidden: false,
    project: (row) => ({
      key: [row.key[0], row.key[1], row.key[2], row.key[4], row.key[5]],
      measures: row.measures,
    }),
  },
  agent_files: {
    family: 'd4',
    keyColumns: ['host', 'label', 'path', 'class', 'status_class'],
    measureColumns: ['requests', 'views', 'bytes', 'last_seen'],
    ops: ['sum', 'sum', 'sum', 'max'],
    classColumn: 3,
    hourly: { kind: 'top', n: 200 },
    daily: { kind: 'perHost', n: 2000, asset: 200 },
    project: (row) => ({
      key: [row.key[0], row.key[1], row.key[3], row.key[4], row.key[5]],
      measures: row.measures,
    }),
  },
  failing_paths: {
    family: 'd5',
    keyColumns: ['path', 'type', 'status', 'is_bot'],
    measureColumns: ['requests', 'last_seen'],
    ops: ['sum', 'max'],
    hostColumn: null,
    group: failingGroup,
    hourly: { kind: 'perGroup', n: 50 },
    daily: { kind: 'perGroup', n: 100 },
    project: (row) =>
      isErrorStatus(row.key[2])
        ? { key: row.key, measures: [row.measures[0], row.measures.at(-1) ?? 0] }
        : null,
  },
  slow_paths: {
    family: 'd5',
    keyColumns: ['path', 'type'],
    measureColumns: ['requests', ...D5_BIN_COLUMNS, 'last_seen'],
    ops: ['sum', ...D5_BIN_COLUMNS.map((): MeasureOp => 'sum'), 'max'],
    hostColumn: null,
    hourly: { kind: 'top', n: 100 },
    daily: { kind: 'top', n: 200 },
    project: (row) =>
      row.key[1] === 'ssr' || row.key[1] === 'isr' || row.key[1] === 'api'
        ? { key: [row.key[0], row.key[1]], measures: row.measures }
        : null,
  },
} satisfies Record<
  string,
  Omit<
    ListSpec,
    'name' | 'ops' | 'rank' | 'hostColumn' | 'classColumn' | 'group' | 'minimalHidden'
  > &
    Partial<ListSpec>
>;

export type InsightListName = keyof typeof SPEC_INPUT;

export const LIST_SPECS = Object.fromEntries(
  Object.entries(SPEC_INPUT).map(([name, input]): [string, ListSpec] => [
    name,
    {
      name: name as InsightListName,
      ops: input.measureColumns.map((): MeasureOp => 'sum'),
      rank: 0,
      hostColumn: 0,
      classColumn: null,
      group: null,
      minimalHidden: true,
      ...input,
    },
  ]),
) as Readonly<Record<InsightListName, ListSpec>>;

export const LIST_NAMES = Object.keys(LIST_SPECS) as ReadonlyArray<InsightListName>;

/**
 * Measures summed into per-host totals: D1/D2 views and visits, D3 requests,
 * views and nav views (humans and bots), D4 requests, views and bytes.
 */
const HOST_TOTAL_MEASURES: Readonly<Record<DimsFamily, number>> = {
  d1: 2,
  d2: 2,
  d3: 3,
  d4: 3,
  d5: 0,
};

/** One stored set: the kept entries (key cells then measures), the floor and whether nothing was dropped. */
type StoredSet = { rows: Array<Array<ListCell>>; floor: number; complete: boolean };

export type DimsRecord = {
  projectId: string;
  dim: (typeof FAMILY_DIM)[DimsFamily];
  entries: Record<string, StoredSet>;
  /** Exact measures of the dropped entries, per set. */
  other: Record<string, Array<number>>;
  hostTotals: Record<string, Array<number>>;
  floor: number;
  complete: boolean;
};

function combine(
  target: Array<number>,
  measures: ReadonlyArray<number>,
  ops: ReadonlyArray<MeasureOp>,
) {
  for (let index = 0; index < ops.length; index++) {
    const value = measures[index] ?? 0;
    target[index] = ops[index] === 'max' ? Math.max(target[index], value) : target[index] + value;
  }
}

function zeros(spec: ListSpec): Array<number> {
  return spec.ops.map(() => 0);
}

type Entry = { key: Array<ListCell>; measures: Array<number> };
/** An added-up entry; `id` is its key as JSON. */
type Ranked = Entry & { id: string };

/** By the rank measure, then the next measure, then the key (a stable order for ties). */
function compareEntries(spec: ListSpec) {
  const second = spec.rank === 0 ? 1 : 0;
  return (left: Ranked, right: Ranked) =>
    right.measures[spec.rank] - left.measures[spec.rank] ||
    (right.measures[second] ?? 0) - (left.measures[second] ?? 0) ||
    (left.id < right.id ? -1 : 1);
}

/** Sorted, with the kept and dropped entries split by the limit. */
function applyLimit(spec: ListSpec, entries: Array<Ranked>, limit: ListLimit) {
  entries.sort(compareEntries(spec));
  if (limit.kind === 'all' || (limit.kind === 'whole' && entries.length <= limit.n)) {
    return { kept: entries, dropped: [] as Array<Ranked> };
  }
  if (limit.kind === 'top' || limit.kind === 'whole') {
    return { kept: entries.slice(0, limit.n), dropped: entries.slice(limit.n) };
  }
  if (limit.kind === 'perGroup') {
    return limitPerGroup(spec, entries, limit.n);
  }
  const counts = new Map<string, number>();
  const kept: Array<Ranked> = [];
  const dropped: Array<Ranked> = [];
  for (const entry of entries) {
    const host = spec.hostColumn === null ? '' : String(entry.key[spec.hostColumn]);
    const asset = spec.classColumn !== null && entry.key[spec.classColumn] === ASSET_CLASS;
    const group = JSON.stringify([host, asset]);
    const count = counts.get(group) ?? 0;
    if (count < (asset ? limit.asset : limit.n)) {
      counts.set(group, count + 1);
      kept.push(entry);
    } else {
      dropped.push(entry);
    }
  }
  return { kept, dropped };
}

/**
 * The top `n` of each group of sorted `entries`. The kept entries are ordered by their
 * place in their group first, so a byte cap (`fitListBody`) trims every group evenly.
 */
function limitPerGroup(spec: ListSpec, entries: Array<Ranked>, n: number) {
  const counts = new Map<string, number>();
  const kept: Array<{ entry: Ranked; place: number }> = [];
  const dropped: Array<Ranked> = [];
  for (const entry of entries) {
    const group = spec.group?.(entry.key) ?? '';
    const place = counts.get(group) ?? 0;
    if (place < n) {
      counts.set(group, place + 1);
      kept.push({ entry, place });
    } else {
      dropped.push(entry);
    }
  }
  // A stable sort keeps the rank order among entries of the same place.
  kept.sort((left, right) => left.place - right.place);
  return { kept: kept.map((item) => item.entry), dropped };
}

function aggregate(spec: ListSpec, entries: Iterable<Entry>): Array<Ranked> {
  const byKey = new Map<string, Ranked>();
  for (const entry of entries) {
    const id = JSON.stringify(entry.key);
    const existing = byKey.get(id);
    if (existing) {
      combine(existing.measures, entry.measures, spec.ops);
    } else {
      const measures = zeros(spec);
      combine(measures, entry.measures, spec.ops);
      byKey.set(id, { key: [...entry.key], measures, id });
    }
  }
  return [...byKey.values()];
}

/**
 * Adds up and limits `entries`. The dropped entries are added into `other`;
 * `floor` is the highest rank among them.
 */
function limitInto(spec: ListSpec, entries: Array<Entry>, limit: ListLimit, other: Array<number>) {
  const { kept, dropped } = applyLimit(spec, aggregate(spec, entries), limit);
  let floor = 0;
  for (const entry of dropped) {
    combine(other, entry.measures, spec.ops);
    floor = Math.max(floor, entry.measures[spec.rank]);
  }
  const rows = kept.map((entry) => [...entry.key, ...entry.measures]);
  return { rows, complete: dropped.length === 0, floor };
}

/** One `insight_dims` record per project from a D1-D5 answer. */
export function buildDims(
  family: DimsFamily,
  rows: ReadonlyArray<DimsRow>,
  options: Readonly<{
    scale: 'hourly' | 'daily';
    /** `PLATFORM_RUNTIME_LOGS=minimal`: sets with paths or referrers are not stored. */
    minimal: boolean;
    /** The HAVING floor the query ran with (0 = none). */
    minCount?: number;
  }>,
): Map<string, DimsRecord> {
  const byProject = new Map<string, Array<DimsRow>>();
  for (const row of rows) {
    const list = byProject.get(row.projectId);
    if (list) {
      list.push(row);
    } else {
      byProject.set(row.projectId, [row]);
    }
  }
  const sets = LIST_NAMES.map((name) => LIST_SPECS[name]).filter(
    (spec) => spec.family === family && !(options.minimal && spec.minimalHidden),
  );
  const minCount = options.minCount ?? 0;
  const totals = HOST_TOTAL_MEASURES[family];
  const records = new Map<string, DimsRecord>();
  for (const [projectId, projectRows] of byProject) {
    const record: DimsRecord = {
      projectId,
      dim: FAMILY_DIM[family],
      entries: {},
      other: {},
      hostTotals: {},
      floor: 0,
      complete: true,
    };
    for (const spec of sets) {
      const entries: Array<Entry> = [];
      for (const row of projectRows) {
        const projected = spec.project(row);
        if (projected) {
          entries.push(projected);
        }
      }
      const other = zeros(spec);
      const limited = limitInto(spec, entries, spec[options.scale], other);
      // Groups under the query's HAVING floor never arrived: the set is not complete.
      const set: StoredSet = {
        rows: limited.rows,
        floor: Math.max(limited.floor, minCount),
        complete: limited.complete && minCount === 0,
      };
      record.entries[spec.name] = set;
      record.other[spec.name] = other;
      record.floor = Math.max(record.floor, set.floor);
      record.complete &&= set.complete;
    }
    if (totals > 0) {
      for (const row of projectRows) {
        const host = String(row.key[0]);
        const total = (record.hostTotals[host] ??= Array.from({ length: totals }, () => 0));
        for (let index = 0; index < totals; index++) {
          total[index] += row.measures[index] ?? 0;
        }
      }
    }
    records.set(projectId, record);
  }
  return records;
}

// ---------------------------------------------------------------------------
// Merging stored sets over several buckets.
// ---------------------------------------------------------------------------

/** One stored bucket of a set, as read from `insight_dims`. */
export type ListSource = Readonly<{
  rows: ReadonlyArray<ReadonlyArray<ListCell>>;
  floor: number;
  complete: boolean;
  other: ReadonlyArray<number> | null;
}>;

/** A merged list, as stored in `insight_lists.body` and served by the read path. */
export type InsightListBody = {
  columns: Array<string>;
  rows: Array<Array<ListCell>>;
  /** Exact measures of everything not listed, or `null` when a host filter made it unknown. */
  other: Array<number> | null;
  /** No unlisted entry ranks above this. */
  floor: number;
  /** A listed entry may be short by up to this much (hidden in incomplete buckets). */
  bound: number;
  complete: boolean;
  /** Buckets merged. */
  buckets: number;
};

export function emptyListBody(spec: ListSpec): InsightListBody {
  return {
    columns: [...spec.keyColumns, ...spec.measureColumns],
    rows: [],
    other: zeros(spec),
    floor: 0,
    bound: 0,
    complete: true,
    buckets: 0,
  };
}

/** Reads a stored set leniently; anything malformed reads as an empty, incomplete set. */
export function readStoredSet(spec: ListSpec, entries: unknown, other: unknown): ListSource | null {
  if (typeof entries !== 'object' || entries === null) {
    return null;
  }
  const set = (entries as Record<string, unknown>)[spec.name];
  if (typeof set !== 'object' || set === null) {
    return null;
  }
  const { rows, floor, complete } = set as Record<string, unknown>;
  const width = spec.keyColumns.length + spec.measureColumns.length;
  const valid = Array.isArray(rows)
    ? rows.filter(
        (row): row is Array<ListCell> =>
          Array.isArray(row) &&
          row.length === width &&
          row.every((cell) => typeof cell === 'string' || typeof cell === 'number'),
      )
    : [];
  const otherValues =
    typeof other === 'object' && other !== null
      ? (other as Record<string, unknown>)[spec.name]
      : undefined;
  return {
    rows: valid,
    floor: typeof floor === 'number' && Number.isFinite(floor) ? floor : 0,
    complete: complete === true && Array.isArray(rows) && valid.length === rows.length,
    other:
      Array.isArray(otherValues) && otherValues.length === spec.ops.length
        ? otherValues.map((value) => (typeof value === 'number' ? value : 0))
        : zeros(spec),
  };
}

/** Adds stored sets of several buckets into one list. */
export function mergeListSources(
  spec: ListSpec,
  sources: ReadonlyArray<ListSource>,
  options: Readonly<{
    limit: ListLimit;
    /** Keep only entries of this host (lists with a host column). */
    host?: string | null;
  }>,
): InsightListBody {
  const keyWidth = spec.keyColumns.length;
  const hostColumn = spec.hostColumn;
  const host = options.host && hostColumn !== null ? options.host : null;
  const entries: Array<Entry> = [];
  const other = zeros(spec);
  let bound = 0;
  let complete = true;
  for (const source of sources) {
    if (!source.complete) {
      bound += source.floor;
      complete = false;
    }
    if (source.other) {
      combine(other, source.other, spec.ops);
    }
    for (const row of source.rows) {
      if (host !== null && hostColumn !== null && row[hostColumn] !== host) {
        continue;
      }
      entries.push({
        key: row.slice(0, keyWidth),
        measures: row.slice(keyWidth).map((cell) => (typeof cell === 'number' ? cell : 0)),
      });
    }
  }
  const limited = limitInto(spec, entries, options.limit, other);
  return {
    columns: [...spec.keyColumns, ...spec.measureColumns],
    rows: limited.rows,
    other: host === null ? other : null,
    floor: limited.floor + bound,
    bound,
    complete: complete && limited.complete,
    buckets: sources.length,
  };
}

/** Entries a fold keeps in full; past this, `foldCut` applies. */
const FOLD_ENTRIES = 10_000;

/**
 * What an oversized fold keeps, as an estimate (`complete: false`, its floor in the
 * bound): a top or whole list its top 5,000; a per-host or per-group list its own
 * allowance, so assets cannot crowd out pages nor bot 404s a 5xx; a list kept whole
 * (crawlers, whose keys are labels, classes and statuses) is never cut, because reports
 * total all its rows.
 */
function foldCut(limit: ListLimit): ListLimit | null {
  if (limit.kind === 'all') {
    return null;
  }
  return limit.kind === 'perHost' || limit.kind === 'perGroup' ? limit : { kind: 'top', n: 5000 };
}

/**
 * Adds more sources to a fold (`null` at first), for a merge read in parts. The fold
 * keeps every entry, so `mergeListSources(spec, [fold, ...rest], options)` at the end
 * gives what one merge of every source gives. Only a fold past `FOLD_ENTRIES` entries
 * is cut early (`foldCut`), which bounds memory for a list of many one-off paths.
 */
export function foldListSources(
  spec: ListSpec,
  fold: InsightListBody | null,
  sources: ReadonlyArray<ListSource>,
  options: Parameters<typeof mergeListSources>[2],
): InsightListBody {
  if (fold !== null && sources.length === 0) {
    return fold;
  }
  const all = mergeListSources(spec, fold ? [fold, ...sources] : sources, {
    limit: { kind: 'all' },
    host: options.host,
  });
  const cut = foldCut(options.limit);
  const next =
    cut && all.rows.length > FOLD_ENTRIES
      ? mergeListSources(spec, [all], { limit: cut, host: options.host })
      : all;
  return { ...next, buckets: (fold?.buckets ?? 0) + sources.length };
}

/** The list a fold ends as: its own limit applied once. */
export function finishFold(
  spec: ListSpec,
  fold: InsightListBody,
  options: Parameters<typeof mergeListSources>[2],
): InsightListBody {
  return { ...mergeListSources(spec, [fold], options), buckets: fold.buckets };
}

/**
 * Drops the lowest rows until the body's JSON fits `maxBytes` (UTF-8). The
 * dropped rows go into `other` and raise the floor.
 */
export function fitListBody(
  spec: ListSpec,
  body: InsightListBody,
  maxBytes: number,
): InsightListBody {
  const size = (value: InsightListBody) => new TextEncoder().encode(JSON.stringify(value)).length;
  if (size(body) <= maxBytes) {
    return body;
  }
  const keyWidth = spec.keyColumns.length;
  const cut = (count: number): InsightListBody => {
    const other = body.other ? [...body.other] : null;
    let floor = body.floor;
    for (const row of body.rows.slice(count)) {
      const measures = row.slice(keyWidth).map((cell) => (typeof cell === 'number' ? cell : 0));
      if (other) {
        combine(other, measures, spec.ops);
      }
      floor = Math.max(floor, measures[spec.rank] + body.bound);
    }
    return { ...body, rows: body.rows.slice(0, count), other, floor, complete: false };
  };
  let low = 0;
  let high = body.rows.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (size(cut(middle)) <= maxBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return cut(low);
}

// ---------------------------------------------------------------------------
// Latency histograms.
// ---------------------------------------------------------------------------

/** Adds per-bin counts (the longer array wins its tail). */
export function mergeBins(
  left: ReadonlyArray<number>,
  right: ReadonlyArray<number>,
): Array<number> {
  const length = Math.max(left.length, right.length);
  return Array.from({ length }, (_, index) => (left[index] ?? 0) + (right[index] ?? 0));
}

/**
 * The `q` quantile of per-bin counts, interpolated linearly inside the bin
 * that holds it. Bin `i` covers [bounds[i-1], bounds[i]) (the first starts at
 * 0); the last bin has no upper bound and answers its lower bound. `null`
 * when there are no counts.
 */
export function histogramQuantile(
  bins: ReadonlyArray<number>,
  q: number,
  bounds: ReadonlyArray<number> = INSIGHT_LATENCY_BOUNDS_MS,
): number | null {
  if (!(q >= 0 && q <= 1)) {
    throw new RangeError('q must be between 0 and 1');
  }
  let total = 0;
  for (const count of bins) {
    total += Math.max(0, count);
  }
  if (total <= 0) {
    return null;
  }
  const target = q * total;
  let below = 0;
  for (let index = 0; index < bins.length; index++) {
    const count = Math.max(0, bins[index]);
    if (count === 0) {
      continue;
    }
    if (below + count >= target) {
      const lower = index === 0 ? 0 : (bounds[index - 1] ?? bounds.at(-1) ?? 0);
      if (index >= bounds.length) {
        return lower;
      }
      const upper = bounds[index];
      return lower + ((upper - lower) * Math.max(0, target - below)) / count;
    }
    below += count;
  }
  return bounds.at(-1) ?? null;
}

/** D5's 8 coarse bins. */
export function coarseQuantile(bins: ReadonlyArray<number>, q: number): number | null {
  return histogramQuantile(bins, q, D5_LATENCY_BOUNDS_MS);
}
