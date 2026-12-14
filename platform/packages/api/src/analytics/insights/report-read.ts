/**
 * The Insights read path: `GET /projects/:id/analytics` without `path` (the overview)
 * and with `report=<name>`, built from Postgres only (design doc 0101 D13, D21, D22).
 *
 *   route ─▶ readInsightsBody ─┬─ freshness (scheduler DO, cached) or capacity fallback
 *                              ├─ core rows  (5m / 1h / 1d, one row per bucket counts once)
 *                              ├─ dims rows  (host totals, crawlers per hour or day)
 *                              └─ lists      (read.ts: 24h/7d merged, 30d/90d prebuilt)
 *                          ─▶ body + meta (generatedAt, dataThrough, tier, gaps, since)
 *                          ─▶ legacy `stale` only while the scheduler is held back
 *
 * Minimal mode is applied here too: path and referrer lists are hidden even when stored
 * rows still hold them.
 */
import { VISIT_RANGES } from '@void/edge/visit-analytics';
import type { VisitRangeId } from '@void/edge/visit-analytics';
import type { DbOrTx } from '../../db.ts';
import type { ApiEnv } from '../../env.ts';
import { CONTENT_CLASS_NAMES } from '../report-sql/columns.ts';
import { VISIT_TOP_LIMIT, foldBotLabels, visitTime, visitWindow } from '../visit-queries.ts';
import type { ProjectAnalyticsBody, VisitTraffic, VisitWindow } from '../visit-queries.ts';
import { INSIGHT_TIER_MINUTES, isSelfHostedPlatform, readInsightsCapacity } from './capacity.ts';
import type { InsightTier, InsightsCapacity } from './capacity.ts';
import type { CoreMeasure } from './core-query.ts';
import { CORE_MEASURES } from './core-query.ts';
import { readInsightsFreshness } from './freshness.ts';
import type { InsightsFreshness } from './freshness.ts';
import {
  LIST_SPECS,
  coarseQuantile,
  histogramQuantile,
  mergeBins,
  readStoredSet,
} from './lists.ts';
import type { InsightListName, ListCell } from './lists.ts';
import { ALARM_LAG_MS, DAY_MS, HOUR_MS, MINUTE_MS } from './plan.ts';
import { readInsightList } from './read.ts';
import type { InsightListResult } from './read.ts';
import {
  GRAIN_MS,
  addSpread,
  bucketIndex,
  coreSpans,
  effectiveCoreRows,
  effectiveDimsRows,
  readCoreRows,
  readDimsBuckets,
  readDeployMarkers,
  readOldestCoreBucket,
  readProductionDeploys,
} from './report-data.ts';
import type { CoreBucketRow, DimsBucketRow, ProductionDeploy } from './report-data.ts';
import type {
  AgentFileEntry,
  AudienceReportBody,
  BotsReportBody,
  CrawlerEntry,
  DeployEntry,
  DeployWindowStats,
  DeploysReportBody,
  ErrorsReportBody,
  FailingPathEntry,
  InsightReportName,
  InsightsDeployMarker,
  InsightsHidden,
  InsightsListMeta,
  InsightsMeta,
  InsightsReportBase,
  InsightsReportBody,
  InsightsStale,
  LatencyPoint,
  PageEntry,
  PagesReportBody,
  PerformanceReportBody,
  ReferrerGroup,
  SourcesReportBody,
  TrafficReportBody,
} from './report-types.ts';

export type InsightsReadInput = Readonly<{
  db: DbOrTx;
  env: Pick<ApiEnv['Bindings'], 'INSIGHTS_SCHEDULER' | 'PLATFORM_INSTALLATION_ID'>;
  projectId: string;
  report: InsightReportName | null;
  range: VisitRangeId;
  traffic: VisitTraffic;
  host: string | null;
  hosts: ReadonlyArray<string>;
  /** `PLATFORM_RUNTIME_LOGS=minimal`. */
  pathsHidden: boolean;
  enabled: boolean;
  settingPending: boolean;
  now: number;
}>;

/** Entries a report lists; the CLI shows fewer. */
const REPORT_LIMIT = 50;
const FILES_LIMIT = 200;
const ERROR_PATHS_LIMIT = 20;
const SLOW_PATH_MIN_REQUESTS = 20;
const DEPLOYS_SHOWN = 10;
/** Deploys read to order rollbacks; only the newest `DEPLOYS_SHOWN` are listed. */
const DEPLOYS_READ = 50;
const DEPLOY_MIN_REQUESTS = 200;
const DYNAMIC_TYPES: ReadonlySet<string> = new Set(['ssr', 'isr', 'api']);
const ASSET_CLASS = 7;

// ---------------------------------------------------------------------------
// Small helpers.
// ---------------------------------------------------------------------------

function iso(ms: number): string {
  return visitTime(new Date(ms));
}

function round(value: number): number {
  return Math.round(value);
}

function ratio(part: number, whole: number): number {
  return whole > 0 ? part / whole : 0;
}

function floorTo(at: number, size: number): number {
  return Math.floor(at / size) * size;
}

function zeros(length: number): Array<number> {
  return Array.from({ length }, () => 0);
}

function text(cell: ListCell | undefined): string {
  return cell === undefined ? '' : String(cell);
}

function num(cell: ListCell | undefined): number {
  return typeof cell === 'number' && Number.isFinite(cell) ? cell : 0;
}

function withoutWww(host: string): string {
  const lower = host.toLowerCase();
  return lower.startsWith('www.') ? lower.slice(4) : lower;
}

/** Sums measures per key; `key` returns `null` to skip a row. */
function sumBy(
  rows: ReadonlyArray<ReadonlyArray<ListCell>>,
  key: (row: ReadonlyArray<ListCell>) => string | null,
  measures: (row: ReadonlyArray<ListCell>) => Array<number>,
): Map<string, Array<number>> {
  const totals = new Map<string, Array<number>>();
  for (const row of rows) {
    const id = key(row);
    if (id === null) {
      continue;
    }
    const values = measures(row);
    const total = totals.get(id);
    if (total) {
      for (let index = 0; index < values.length; index++) {
        total[index] += values[index];
      }
    } else {
      totals.set(id, [...values]);
    }
  }
  return totals;
}

/** Entries by `rank` descending, ties by key; at most `limit`. */
function topEntries(
  totals: Map<string, Array<number>>,
  rank: number,
  limit: number,
): Array<[string, Array<number>]> {
  return [...totals]
    .sort(
      ([leftKey, left], [rightKey, right]) =>
        right[rank] - left[rank] || (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0),
    )
    .slice(0, limit);
}

function keyOf(...parts: ReadonlyArray<ListCell>): string {
  return JSON.stringify(parts);
}

function partsOf(key: string): Array<string> {
  return (JSON.parse(key) as Array<ListCell>).map(String);
}

function seenAt(seconds: number): string | null {
  return seconds > 0 ? iso(seconds * 1000) : null;
}

function matchesTraffic(isBot: number, traffic: VisitTraffic): boolean {
  return traffic === 'all' || (traffic === 'bots' ? isBot === 1 : isBot === 0);
}

// ---------------------------------------------------------------------------
// Core rows per window bucket.
// ---------------------------------------------------------------------------

type CoreBucket = {
  m: Record<CoreMeasure, number>;
  /** Effective rows of each request type in this bucket. */
  byType: Map<string, Array<CoreBucketRow>>;
};

function emptyMeasures(): Record<CoreMeasure, number> {
  const measures = {} as Record<CoreMeasure, number>;
  for (const name of CORE_MEASURES) {
    measures[name] = 0;
  }
  return measures;
}

function addMeasures(target: Record<CoreMeasure, number>, row: CoreBucketRow): void {
  for (const name of CORE_MEASURES) {
    target[name] += row.m[name];
  }
}

function coreBuckets(window: VisitWindow, rows: ReadonlyArray<CoreBucketRow>): Array<CoreBucket> {
  const buckets = window.buckets.map(() => ({ m: emptyMeasures(), byType: new Map() }));
  for (const row of rows) {
    const index = bucketIndex(window, row.start);
    if (index < 0) {
      continue;
    }
    const bucket: CoreBucket = buckets[index];
    addMeasures(bucket.m, row);
    const list = bucket.byType.get(row.type);
    if (list) {
      list.push(row);
    } else {
      bucket.byType.set(row.type, [row]);
    }
  }
  return buckets;
}

function sumMeasure(buckets: ReadonlyArray<CoreBucket>, name: CoreMeasure): number {
  return buckets.reduce((sum, bucket) => sum + bucket.m[name], 0);
}

function mergedBins(rows: ReadonlyArray<CoreBucketRow>): Array<number> {
  let bins: Array<number> = [];
  for (const row of rows) {
    bins = mergeBins(bins, row.bins);
  }
  return bins;
}

/** p50 and p95 of a latency histogram, in ms. */
type Quantiles = { p50: number | null; p95: number | null };

function quantiles(bins: ReadonlyArray<number>): Quantiles {
  return { p50: histogramQuantile(bins, 0.5), p95: histogramQuantile(bins, 0.95) };
}

function roundMs(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10) / 10;
}

/** The newest end of a row, capped at `now`. */
function newestRowEnd(rows: ReadonlyArray<CoreBucketRow>, now: number): number | null {
  let end: number | null = null;
  for (const row of rows) {
    const rowEnd = Math.min(now, row.start + GRAIN_MS[row.grain]);
    end = end === null ? rowEnd : Math.max(end, rowEnd);
  }
  return end;
}

function newestUpdate(rows: ReadonlyArray<CoreBucketRow>): number | null {
  let newest: number | null = null;
  for (const row of rows) {
    newest = newest === null ? row.updatedAt : Math.max(newest, row.updatedAt);
  }
  return newest;
}

// ---------------------------------------------------------------------------
// Dims rows per window bucket.
// ---------------------------------------------------------------------------

function crawlerRows(row: DimsBucketRow, host: string | null): Array<Array<ListCell>> {
  const source = readStoredSet(LIST_SPECS.crawlers, { crawlers: row.crawlers }, null);
  if (!source) {
    return [];
  }
  return source.rows
    .filter((cells) => host === null || cells[0] === host)
    .map((cells) => [...cells]);
}

/**
 * Per-key values per window bucket from dims rows. A 1d row in smaller buckets is
 * spread by `weights` (a core series).
 */
function dimsSeries(
  window: VisitWindow,
  rows: ReadonlyArray<DimsBucketRow>,
  pick: (row: DimsBucketRow) => Iterable<[string, number]>,
  weights: ReadonlyArray<number> | null,
): Map<string, Array<number>> {
  const series = new Map<string, Array<number>>();
  for (const row of rows) {
    for (const [key, value] of pick(row)) {
      if (value === 0) {
        continue;
      }
      let target = series.get(key);
      if (!target) {
        target = zeros(window.buckets.length);
        series.set(key, target);
      }
      addSpread(target, window, row.start, row.grain === '1d' ? DAY_MS : HOUR_MS, value, weights);
    }
  }
  return series;
}

/** Host total measure `index` of `dim` rows for one host, per bucket. */
function hostSeries(
  window: VisitWindow,
  rows: ReadonlyArray<DimsBucketRow>,
  dim: 'pages' | 'bots',
  host: string,
  index: number,
  weights: ReadonlyArray<number>,
): Array<number> {
  return (
    dimsSeries(
      window,
      rows.filter((row) => row.dim === dim),
      (row) => [['v', row.hostTotals[host]?.[index] ?? 0]],
      weights,
    ).get('v') ?? zeros(window.buckets.length)
  );
}

// ---------------------------------------------------------------------------
// Freshness and meta.
// ---------------------------------------------------------------------------

function tierMs(tier: InsightTier): number {
  return INSIGHT_TIER_MINUTES[tier] * MINUTE_MS;
}

/** What the read path assumes when the scheduler is not bound or does not answer. */
function fallbackFreshness(capacity: InsightsCapacity, now: number): InsightsFreshness {
  const next = (tier: InsightTier) =>
    floorTo(now - ALARM_LAG_MS, tierMs(tier)) + tierMs(tier) + ALARM_LAG_MS;
  return {
    lastTickAt: null,
    coreThrough: null,
    dimsThrough: null,
    dailyThrough: null,
    tiers: { core: capacity.coreTier, d1d4: capacity.dimsTier.d1d4, d5: capacity.dimsTier.d5 },
    nextCoreAt: next(capacity.coreTier),
    nextDimsAt: next(capacity.dimsTier.d1d4),
    heldBack: null,
    gaps: [],
  };
}

type Freshness = Readonly<{
  value: InsightsFreshness;
  /** The scheduler answered (else the capacity fallback). */
  live: boolean;
  capacity: InsightsCapacity;
}>;

async function loadFreshness(input: InsightsReadInput): Promise<Freshness> {
  const [live, capacity] = await Promise.all([
    readInsightsFreshness(input.env, input.projectId, input.now),
    readInsightsCapacity(input.db, isSelfHostedPlatform(input.env)),
  ]);
  return {
    value: live ?? fallbackFreshness(capacity, input.now),
    live: live !== null,
    capacity,
  };
}

type MetaKind = 'core' | 'dims' | 'd5';

type MetaInput = Readonly<{
  freshness: Freshness;
  kind: MetaKind;
  window: VisitWindow;
  now: number;
  /** Core rows read, for the fallback times. */
  rows: ReadonlyArray<CoreBucketRow>;
  since: number | null;
  /** Lists the body holds, with their own freshness. */
  lists?: Readonly<{ kind: MetaKind; results: ReadonlyArray<InsightListResult | null> }>;
}>;

function tierOf(freshness: InsightsFreshness, kind: MetaKind): InsightTier {
  return kind === 'core'
    ? freshness.tiers.core
    : kind === 'd5'
      ? freshness.tiers.d5
      : freshness.tiers.d1d4;
}

function nextOf(freshness: InsightsFreshness, kind: MetaKind): number {
  return kind === 'core' ? freshness.nextCoreAt : freshness.nextDimsAt;
}

function listMeta(
  freshness: InsightsFreshness,
  kind: MetaKind,
  results: ReadonlyArray<InsightListResult | null>,
): InsightsListMeta {
  const present = results.filter((result): result is InsightListResult => result !== null);
  const through =
    freshness.dimsThrough ??
    (present.length > 0 ? Math.min(...present.map((result) => result.dataThrough)) : null);
  return {
    tier: tierOf(freshness, kind),
    dataThrough: through === null ? null : iso(through),
    nextUpdateAt: iso(nextOf(freshness, kind)),
    complete: present.every((result) => result.hidden || result.body.complete),
    provisional: present.some((result) => result.provisional),
    prebuilt: present.length > 0 && present.every((result) => result.source === 'prebuilt'),
  };
}

function buildMeta(input: MetaInput): { meta: InsightsMeta; stale?: InsightsStale } {
  const { freshness, kind, window, now } = input;
  const value = freshness.value;
  const generated = value.lastTickAt ?? newestUpdate(input.rows);
  const through =
    kind === 'core'
      ? (value.coreThrough ?? newestRowEnd(input.rows, now))
      : (value.dimsThrough ?? null);
  const from = window.from.getTime();
  const families: ReadonlySet<string> =
    kind === 'core' ? new Set(['core', 'settle']) : new Set(['dims']);
  const meta: InsightsMeta = {
    generatedAt: generated === null ? null : iso(generated),
    dataThrough: through === null ? null : iso(Math.min(through, now)),
    tier: tierOf(value, kind),
    estimated: true,
    ...(input.since !== null && input.since > from ? { since: iso(input.since) } : {}),
    gaps: value.gaps
      .filter((gap) => families.has(gap.family) && gap.to > from && gap.from < now)
      .map((gap) => ({ from: iso(gap.from), to: iso(gap.to) })),
    nextUpdateAt: iso(nextOf(value, kind)),
    ...(input.lists ? { lists: listMeta(value, input.lists.kind, input.lists.results) } : {}),
  };
  // Old CLIs print "platform is busy" for any `stale`, so it is set only when true.
  const held = value.heldBack;
  return held
    ? {
        meta,
        stale: {
          cachedAt: meta.generatedAt ?? iso(now),
          reason: 'rate_limited',
          retryAfterSeconds: Math.max(1, Math.ceil((held.until - now) / 1000)),
        },
      }
    : { meta };
}

// ---------------------------------------------------------------------------
// Loading.
// ---------------------------------------------------------------------------

type Loaded = Readonly<{
  input: InsightsReadInput;
  window: VisitWindow;
  freshness: Freshness;
  since: number | null;
  /** Production deploys inside the range (report bodies only). */
  markers: ReadonlyArray<InsightsDeployMarker>;
}>;

function list(loaded: Loaded, name: InsightListName): Promise<InsightListResult> {
  const { input } = loaded;
  return readInsightList(input.db, {
    projectId: input.projectId,
    list: name,
    range: input.range,
    now: input.now,
    host: input.host,
    minimal: input.pathsHidden,
  });
}

async function loadCore(loaded: Loaded): Promise<Array<CoreBucketRow>> {
  const { input, window } = loaded;
  const rows = await readCoreRows(input.db, input.projectId, coreSpans(window, input.now));
  return effectiveCoreRows(rows, window.bucketSeconds * 1000);
}

function base(loaded: Loaded): Omit<InsightsReportBase, keyof InsightsMeta> {
  const { input, window } = loaded;
  return {
    projectId: input.projectId,
    range: input.range,
    from: visitTime(window.from),
    to: visitTime(window.to),
    bucketSeconds: window.bucketSeconds,
    enabled: input.enabled,
    settingPending: input.settingPending,
    pathsHidden: input.pathsHidden,
    hosts: [...input.hosts],
    filter: { host: input.host, path: null, traffic: input.traffic },
    markers: [...loaded.markers],
  };
}

function times(window: VisitWindow): Array<string> {
  return window.buckets.map((bucket) => visitTime(new Date(bucket * 1000)));
}

// ---------------------------------------------------------------------------
// Overview (today's ProjectAnalyticsBody, from rollups).
// ---------------------------------------------------------------------------

function pagePaths(
  pages: InsightListResult | null,
  files: InsightListResult | null,
): Map<string, Array<number>> {
  const totals = new Map<string, Array<number>>();
  const add = (path: string, views: number) => {
    if (views > 0) {
      const total = totals.get(path) ?? [0];
      total[0] += views;
      totals.set(path, total);
    }
  };
  for (const row of pages?.body.rows ?? []) {
    add(text(row[1]), num(row[3]));
  }
  for (const row of files?.body.rows ?? []) {
    add(text(row[2]), num(row[6]));
  }
  return totals;
}

function ownHostFilter(hosts: ReadonlyArray<string>): (referrer: string) => boolean {
  const own = new Set(hosts.map(withoutWww));
  return (referrer) => referrer === '' || !own.has(withoutWww(referrer));
}

async function overviewBody(loaded: Loaded): Promise<ProjectAnalyticsBody> {
  const { input, window } = loaded;
  const humans = input.traffic !== 'bots';
  const bots = input.traffic !== 'human';
  const [rows, dimsRows, pages, files, referrers, audience] = await Promise.all([
    loadCore(loaded),
    readDimsBuckets(input.db, input.projectId, window, input.now),
    list(loaded, 'pages'),
    bots ? list(loaded, 'agent_files') : Promise.resolve(null),
    list(loaded, 'referrers'),
    list(loaded, 'audience'),
  ]);
  const dims = effectiveDimsRows(dimsRows);
  const buckets = coreBuckets(window, rows);
  const viewsWeights = buckets.map((bucket) => bucket.m.views);
  const botWeights = buckets.map((bucket) => bucket.m.bot_views);
  let views = buckets.map((bucket) => bucket.m.views);
  let botViews = buckets.map((bucket) => bucket.m.bot_views);
  if (input.host !== null) {
    const human = hostSeries(window, dims, 'pages', input.host, 0, viewsWeights);
    botViews = hostSeries(window, dims, 'bots', input.host, 1, botWeights);
    views = human.map((value, index) => value + botViews[index]);
  }
  // Views per bot label and the label's most common group.
  const labelGroups = new Map<string, Map<string, number>>();
  const byLabel = dimsSeries(
    window,
    dims.filter((row) => row.dim === 'bots'),
    (row) => {
      const perLabel = new Map<string, number>();
      for (const cells of crawlerRows(row, input.host)) {
        const label = text(cells[1]) || 'Other bot';
        const group = text(cells[2]) || 'other';
        const labelViews = num(cells[6]);
        perLabel.set(label, (perLabel.get(label) ?? 0) + labelViews);
        const groups = labelGroups.get(label) ?? new Map<string, number>();
        groups.set(group, (groups.get(group) ?? 0) + labelViews);
        labelGroups.set(label, groups);
      }
      return perLabel;
    },
    botWeights,
  );
  for (const [label, groups] of labelGroups) {
    if ([...groups.values()].every((value) => value <= 0)) {
      labelGroups.delete(label);
    }
  }
  const labels = foldBotLabels(labelGroups);
  const named = new Set(labels.map((label) => label.key).filter((key) => key !== 'other'));
  const hasOther = labels.some((label) => label.key === 'other');

  const totalViews = views.reduce((sum, value) => sum + value, 0);
  const totalBotViews = botViews.reduce((sum, value) => sum + value, 0);
  // Nav views of humans and bots: D3 host totals, kept whole in minimal mode.
  const navSeries = dimsSeries(
    window,
    dims.filter((row) => row.dim === 'audience'),
    (row) => {
      let nav = 0;
      for (const [host, totals] of Object.entries(row.hostTotals)) {
        if (input.host === null || host === input.host) {
          nav += totals[2] ?? 0;
        }
      }
      return [['v', nav]];
    },
    viewsWeights,
  ).get('v');
  const navViews = Math.min(navSeries?.reduce((sum, value) => sum + value, 0) ?? 0, totalViews);
  const pathsHidden = input.pathsHidden;
  const topPages = pathsHidden
    ? null
    : topEntries(pagePaths(humans ? pages : null, files), 0, VISIT_TOP_LIMIT).map(
        ([path, [pathViews]]) => ({ path, views: round(pathViews) }),
      );
  const keepReferrer = ownHostFilter(input.hosts);
  const referrerTotals = sumBy(
    humans ? referrers.body.rows : [],
    (row) => (keepReferrer(text(row[1])) ? text(row[1]) : null),
    (row) => [num(row[2]), num(row[3])],
  );
  const audienceRows = audience.body.rows.filter((row) =>
    matchesTraffic(num(row[4]), input.traffic),
  );
  const audienceTop = (column: number) =>
    topEntries(
      sumBy(
        audienceRows,
        (row) => text(row[column]),
        (row) => [num(row[6])],
      ),
      0,
      VISIT_TOP_LIMIT,
    ).filter(([, [value]]) => value > 0);
  const { meta, stale } = buildMeta({
    freshness: loaded.freshness,
    kind: input.host === null ? 'core' : 'dims',
    window,
    now: input.now,
    rows,
    since: loaded.since,
    lists: { kind: 'dims', results: [pages, files, referrers, audience] },
  });
  const labelTimes = times(window);
  return {
    projectId: input.projectId,
    range: input.range,
    from: visitTime(window.from),
    to: visitTime(window.to),
    bucketSeconds: window.bucketSeconds,
    enabled: input.enabled,
    settingPending: input.settingPending,
    pathsHidden,
    hosts: [...input.hosts],
    filter: { host: input.host, path: null, traffic: input.traffic },
    totals: {
      views: round(totalViews),
      humanViews: round(totalViews - totalBotViews),
      botViews: round(totalBotViews),
      documentViews: round(totalViews - navViews),
      navViews: round(navViews),
    },
    series: labelTimes.map((t, index) => ({
      t,
      views: round(views[index]),
      botViews: round(botViews[index]),
    })),
    bots: {
      labels: labels.map((label) => ({ ...label, views: round(label.views) })),
      series: labelTimes.map((t, index) => {
        const counts: Record<string, number> = {};
        for (const key of named) {
          counts[key] = 0;
        }
        if (hasOther) {
          counts.other = 0;
        }
        for (const [label, values] of byLabel) {
          const key = named.has(label) ? label : 'other';
          if (key in counts) {
            counts[key] += values[index];
          }
        }
        for (const key of Object.keys(counts)) {
          counts[key] = round(counts[key]);
        }
        return { t, human: round(Math.max(0, views[index] - botViews[index])), byLabel: counts };
      }),
    },
    topPages,
    referrers: pathsHidden
      ? null
      : topEntries(referrerTotals, 0, VISIT_TOP_LIMIT).map(([host, [refViews, visits]]) => ({
          host,
          views: round(refViews),
          visits: round(visits),
        })),
    countries: audienceTop(1).map(([code, [value]]) => ({ code, views: round(value) })),
    devices: audienceTop(2).map(([device, [value]]) => ({ device, views: round(value) })),
    browsers: audienceTop(3).map(([browser, [value]]) => ({ browser, views: round(value) })),
    ...meta,
    ...(stale ? { stale } : {}),
  };
}

// ---------------------------------------------------------------------------
// Traffic.
// ---------------------------------------------------------------------------

/** Totals of whole periods: the last 24 hours against the 24 before, or N UTC days against N. */
async function periodChange(
  loaded: Loaded,
): Promise<{ current: Array<CoreBucketRow>; previous: Array<CoreBucketRow> } | null> {
  const { input, freshness } = loaded;
  const range = VISIT_RANGES[input.range];
  const span = range.buckets * range.bucketSeconds * 1000;
  // 24h compares whole hours (1h rows); 7d and longer compare whole UTC days (1d rows,
  // with 1h rows for days not compacted yet).
  const size = span > DAY_MS ? DAY_MS : HOUR_MS;
  const end = floorTo(input.now, size);
  const start = end - 2 * span;
  const retentionDays = size === DAY_MS ? freshness.capacity.coreDailyRetentionDays : 8;
  if (input.now - start > retentionDays * DAY_MS) {
    return null;
  }
  const spans =
    size === DAY_MS
      ? [
          { grain: '1d' as const, from: start, to: end },
          { grain: '1h' as const, from: Math.max(start, end - 8 * DAY_MS), to: end },
        ]
      : [{ grain: '1h' as const, from: start, to: end }];
  const rows = effectiveCoreRows(await readCoreRows(input.db, input.projectId, spans), size);
  return {
    current: rows.filter((row) => row.start >= end - span),
    previous: rows.filter((row) => row.start < end - span),
  };
}

function total(values: ReadonlyArray<number>): number {
  return values.reduce((sum, value) => sum + value, 0);
}

function periodSum(list: ReadonlyArray<CoreBucketRow>, name: CoreMeasure): number {
  return list.reduce((sum, row) => sum + row.m[name], 0);
}

function change(current: number, previous: number): number | null {
  return previous > 0 ? Math.round(((current - previous) / previous) * 1000) / 1000 : null;
}

async function trafficBody(loaded: Loaded): Promise<TrafficReportBody> {
  const { input, window } = loaded;
  const [rows, dimsRows, periods] = await Promise.all([
    loadCore(loaded),
    input.host === null
      ? Promise.resolve([])
      : readDimsBuckets(input.db, input.projectId, window, input.now),
    periodChange(loaded),
  ]);
  const buckets = coreBuckets(window, rows);
  const viewsHidden = !input.enabled;
  let views = buckets.map((bucket) => bucket.m.views);
  let botViews = buckets.map((bucket) => bucket.m.bot_views);
  let visits = buckets.map((bucket) => bucket.m.visits);
  if (input.host !== null) {
    const dims = effectiveDimsRows(dimsRows);
    const weights = buckets.map((bucket) => bucket.m.views);
    const human = hostSeries(window, dims, 'pages', input.host, 0, weights);
    visits = hostSeries(window, dims, 'pages', input.host, 1, weights);
    botViews = hostSeries(
      window,
      dims,
      'bots',
      input.host,
      1,
      buckets.map((bucket) => bucket.m.bot_views),
    );
    views = human.map((value, index) => value + botViews[index]);
  }
  if (viewsHidden) {
    views = views.map(() => 0);
    botViews = botViews.map(() => 0);
    visits = visits.map(() => 0);
  }
  const requests = sumMeasure(buckets, 'requests');
  const cacheKnown =
    sumMeasure(buckets, 'cache_hit') +
    sumMeasure(buckets, 'cache_stale') +
    sumMeasure(buckets, 'cache_storage') +
    sumMeasure(buckets, 'cache_miss') +
    sumMeasure(buckets, 'cache_bypass');
  const cached =
    sumMeasure(buckets, 'cache_hit') +
    sumMeasure(buckets, 'cache_stale') +
    sumMeasure(buckets, 'cache_storage');
  const changeOf = (name: CoreMeasure, wholeProject: boolean) =>
    periods && (wholeProject || input.host === null) && !(viewsHidden && !wholeProject)
      ? change(periodSum(periods.current, name), periodSum(periods.previous, name))
      : null;
  const { meta, stale } = buildMeta({
    freshness: loaded.freshness,
    kind: 'core',
    window,
    now: input.now,
    rows,
    since: loaded.since,
  });
  return {
    ...base(loaded),
    ...meta,
    ...(stale ? { stale } : {}),
    report: 'traffic',
    requestsWholeProject: input.host !== null,
    viewsHidden,
    totals: {
      requests: round(requests),
      bytes: round(sumMeasure(buckets, 'bytes')),
      views: round(total(views)),
      visits: round(total(visits)),
      botRequests: round(sumMeasure(buckets, 'bot_requests')),
      botViews: round(total(botViews)),
      apiRequests: round(
        buckets.reduce(
          (sum, bucket) =>
            sum + (bucket.byType.get('api') ?? []).reduce((all, row) => all + row.m.requests, 0),
          0,
        ),
      ),
      botShare: ratio(sumMeasure(buckets, 'bot_requests'), requests),
      cachedShare: cacheKnown > 0 ? cached / cacheKnown : null,
      change: {
        requests: changeOf('requests', true),
        bytes: changeOf('bytes', true),
        views: changeOf('views', false),
        visits: changeOf('visits', false),
      },
    },
    series: times(window).map((t, index) => {
      const bucket = buckets[index];
      const byType: Record<string, { requests: number; bytes: number }> = {};
      for (const [type, typeRows] of bucket.byType) {
        byType[type] = {
          requests: round(typeRows.reduce((sum, row) => sum + row.m.requests, 0)),
          bytes: round(typeRows.reduce((sum, row) => sum + row.m.bytes, 0)),
        };
      }
      return {
        t,
        requests: round(bucket.m.requests),
        bytes: round(bucket.m.bytes),
        views: round(views[index]),
        botViews: round(botViews[index]),
        visits: round(visits[index]),
        byType,
        cache: {
          hit: round(bucket.m.cache_hit),
          stale: round(bucket.m.cache_stale),
          miss: round(bucket.m.cache_miss),
          bypass: round(bucket.m.cache_bypass),
          storage: round(bucket.m.cache_storage),
        },
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Pages and Sources.
// ---------------------------------------------------------------------------

function hiddenReason(input: InsightsReadInput): InsightsHidden {
  return input.pathsHidden ? 'not_recorded' : input.enabled ? null : 'analytics_off';
}

function pageEntries(totals: Map<string, Array<number>>, rank: number): Array<PageEntry> {
  return topEntries(totals, rank, REPORT_LIMIT).map(([key, [views, visits]]) => {
    const [host, path] = partsOf(key);
    return { host, path, views: round(views), visits: round(visits) };
  });
}

async function pagesBody(loaded: Loaded): Promise<PagesReportBody> {
  const { input, window } = loaded;
  const hidden = hiddenReason(input);
  const humans = input.traffic !== 'bots';
  const bots = input.traffic !== 'human';
  const [pages, landing, files] =
    hidden === null
      ? await Promise.all([
          list(loaded, 'pages'),
          list(loaded, 'landing'),
          bots ? list(loaded, 'agent_files') : Promise.resolve(null),
        ])
      : [null, null, null];
  const totals = new Map<string, Array<number>>();
  const add = (key: string, views: number, visits: number) => {
    const total = totals.get(key) ?? [0, 0];
    total[0] += views;
    total[1] += visits;
    totals.set(key, total);
  };
  if (humans) {
    for (const row of pages?.body.rows ?? []) {
      add(keyOf(text(row[0]), text(row[1])), num(row[3]), num(row[4]));
    }
  }
  for (const row of files?.body.rows ?? []) {
    if (num(row[6]) > 0) {
      add(keyOf(text(row[0]), text(row[2])), num(row[6]), 0);
    }
  }
  let document = 0;
  let nav = 0;
  for (const row of pages?.body.rows ?? []) {
    if (text(row[2]) === 'nav') {
      nav += num(row[3]);
    } else {
      document += num(row[3]);
    }
  }
  const other = pages?.body.other;
  const { meta, stale } = buildMeta({
    freshness: loaded.freshness,
    kind: 'dims',
    window,
    now: input.now,
    rows: [],
    since: loaded.since,
    lists: { kind: 'dims', results: [pages, landing, files] },
  });
  return {
    ...base(loaded),
    ...meta,
    ...(stale ? { stale } : {}),
    report: 'pages',
    hidden,
    pages: hidden === null ? pageEntries(totals, 0) : null,
    landing:
      hidden === null && humans
        ? pageEntries(
            sumBy(
              landing?.body.rows ?? [],
              (row) => keyOf(text(row[0]), text(row[1])),
              (row) => [num(row[3]), num(row[2])],
            ),
            1,
          )
        : hidden === null
          ? []
          : null,
    kinds: hidden === null ? { document: round(document), nav: round(nav) } : null,
    other:
      hidden === null && other && humans
        ? { views: round(num(other[0])), visits: round(num(other[1])) }
        : null,
  };
}

// Referrer groups from a small static host table (design doc 0101 "reports").
const AI_REFERRERS = [
  'chatgpt.com',
  'chat.openai.com',
  'perplexity.ai',
  'claude.ai',
  'gemini.google.com',
  'copilot.microsoft.com',
  'chat.deepseek.com',
  'grok.com',
  'meta.ai',
  'you.com',
  'phind.com',
  'poe.com',
];
const SEARCH_REFERRERS = [
  'bing.com',
  'duckduckgo.com',
  'search.yahoo.com',
  'yandex.com',
  'yandex.ru',
  'baidu.com',
  'ecosia.org',
  'search.brave.com',
  'kagi.com',
  'startpage.com',
  'qwant.com',
];
const SOCIAL_REFERRERS = [
  'twitter.com',
  'x.com',
  't.co',
  'facebook.com',
  'instagram.com',
  'linkedin.com',
  'lnkd.in',
  'reddit.com',
  'news.ycombinator.com',
  'bsky.app',
  'threads.net',
  'youtube.com',
  'mastodon.social',
  'discord.com',
];

function hostIn(host: string, table: ReadonlyArray<string>): boolean {
  return table.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

/** `direct`, `ai`, `search`, `social` or `other` for a referrer host. */
export function referrerGroup(referrer: string): ReferrerGroup {
  if (referrer === '') {
    return 'direct';
  }
  const host = withoutWww(referrer);
  if (hostIn(host, AI_REFERRERS)) {
    return 'ai';
  }
  // google.com, google.de, google.co.uk … and their subdomains.
  const labels = host.split('.');
  if (labels.includes('google') || hostIn(host, SEARCH_REFERRERS)) {
    return 'search';
  }
  return hostIn(host, SOCIAL_REFERRERS) ? 'social' : 'other';
}

async function sourcesBody(loaded: Loaded): Promise<SourcesReportBody> {
  const { input, window } = loaded;
  const hidden = hiddenReason(input);
  const [referrers, refPages] =
    hidden === null
      ? await Promise.all([list(loaded, 'referrers'), list(loaded, 'ref_pages')])
      : [null, null];
  const keep = ownHostFilter(input.hosts);
  const totals = sumBy(
    referrers?.body.rows ?? [],
    (row) => (keep(text(row[1])) ? text(row[1]) : null),
    (row) => [num(row[2]), num(row[3])],
  );
  const groups: Record<ReferrerGroup, { views: number; visits: number }> = {
    direct: { views: 0, visits: 0 },
    search: { views: 0, visits: 0 },
    social: { views: 0, visits: 0 },
    ai: { views: 0, visits: 0 },
    other: { views: 0, visits: 0 },
  };
  let allVisits = 0;
  for (const [referrer, [views, visits]] of totals) {
    const group = groups[referrerGroup(referrer)];
    group.views += views;
    group.visits += visits;
    allVisits += visits;
  }
  const other = referrers?.body.other;
  if (other) {
    groups.other.views += num(other[0]);
    groups.other.visits += num(other[1]);
    allVisits += num(other[1]);
  }
  const { meta, stale } = buildMeta({
    freshness: loaded.freshness,
    kind: 'dims',
    window,
    now: input.now,
    rows: [],
    since: loaded.since,
    lists: { kind: 'dims', results: [referrers, refPages] },
  });
  return {
    ...base(loaded),
    ...meta,
    ...(stale ? { stale } : {}),
    report: 'sources',
    hidden,
    referrers:
      hidden === null
        ? topEntries(totals, 0, REPORT_LIMIT).map(([referrer, [views, visits]]) => ({
            referrer,
            group: referrerGroup(referrer),
            views: round(views),
            visits: round(visits),
          }))
        : null,
    groups:
      hidden === null
        ? (Object.fromEntries(
            Object.entries(groups).map(([name, value]) => [
              name,
              { views: round(value.views), visits: round(value.visits) },
            ]),
          ) as Record<ReferrerGroup, { views: number; visits: number }>)
        : null,
    directShare: hidden === null && allVisits > 0 ? groups.direct.visits / allVisits : null,
    refPages:
      hidden === null
        ? topEntries(
            sumBy(
              refPages?.body.rows ?? [],
              (row) => (keep(text(row[1])) ? keyOf(text(row[1]), text(row[2])) : null),
              (row) => [num(row[3]), num(row[4])],
            ),
            0,
            REPORT_LIMIT,
          ).map(([key, [views, visits]]) => {
            const [referrer, path] = partsOf(key);
            return { referrer, path, views: round(views), visits: round(visits) };
          })
        : null,
  };
}

// ---------------------------------------------------------------------------
// Audience.
// ---------------------------------------------------------------------------

async function audienceBody(loaded: Loaded): Promise<AudienceReportBody> {
  const { input, window } = loaded;
  const audience = await list(loaded, 'audience');
  const rows = audience.body.rows.filter((row) => matchesTraffic(num(row[4]), input.traffic));
  const by = (column: number, limit: number) =>
    [
      ...sumBy(
        rows,
        (row) => text(row[column]),
        (row) => [num(row[6]), num(row[5])],
      ),
    ]
      .filter(([, [views, requests]]) => views > 0 || requests > 0)
      .sort(
        ([leftKey, left], [rightKey, right]) =>
          right[0] - left[0] ||
          right[1] - left[1] ||
          (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0),
      )
      .slice(0, limit)
      .map(([key, [views, requests]]) => ({ key, views: round(views), requests: round(requests) }));
  const { meta, stale } = buildMeta({
    freshness: loaded.freshness,
    kind: 'dims',
    window,
    now: input.now,
    rows: [],
    since: loaded.since,
    lists: { kind: 'dims', results: [audience] },
  });
  return {
    ...base(loaded),
    ...meta,
    ...(stale ? { stale } : {}),
    report: 'audience',
    countries: by(1, REPORT_LIMIT).map(({ key, ...rest }) => ({ code: key, ...rest })),
    devices: by(2, REPORT_LIMIT).map(({ key, ...rest }) => ({ device: key, ...rest })),
    browsers: by(3, REPORT_LIMIT).map(({ key, ...rest }) => ({ browser: key, ...rest })),
  };
}

// ---------------------------------------------------------------------------
// Bots & AI.
// ---------------------------------------------------------------------------

function className(code: number): string {
  return CONTENT_CLASS_NAMES[code] ?? 'other';
}

async function botsBody(loaded: Loaded): Promise<BotsReportBody> {
  const { input, window } = loaded;
  const filesHidden: InsightsHidden = input.pathsHidden ? 'not_recorded' : null;
  const [rows, dimsRows, crawlers, files] = await Promise.all([
    loadCore(loaded),
    readDimsBuckets(input.db, input.projectId, window, input.now),
    list(loaded, 'crawlers'),
    filesHidden === null ? list(loaded, 'agent_files') : Promise.resolve(null),
  ]);
  const byLabel = new Map<string, CrawlerEntry & { groupRequests: Map<string, number> }>();
  const cards = { llms: 0, robots: 0 };
  for (const row of crawlers.body.rows) {
    const label = text(row[1]) || 'Other bot';
    const group = text(row[2]) || 'other';
    const classCode = num(row[3]);
    const statusClass = text(row[4]);
    const requests = num(row[5]);
    let entry = byLabel.get(label);
    if (!entry) {
      entry = {
        label,
        group,
        requests: 0,
        views: 0,
        bytes: 0,
        lastSeen: null,
        status: { s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0 },
        classes: {},
        groupRequests: new Map(),
      };
      byLabel.set(label, entry);
    }
    entry.requests += requests;
    entry.views += num(row[6]);
    entry.bytes += num(row[7]);
    const last = seenAt(num(row[8]));
    if (last !== null && (entry.lastSeen === null || last > entry.lastSeen)) {
      entry.lastSeen = last;
    }
    if (statusClass === '2' || statusClass === '3' || statusClass === '4' || statusClass === '5') {
      entry.status[`s${statusClass}xx`] += requests;
    }
    const name = className(classCode);
    entry.classes[name] = (entry.classes[name] ?? 0) + requests;
    entry.groupRequests.set(group, (entry.groupRequests.get(group) ?? 0) + requests);
    if (classCode === 3) {
      cards.llms += requests;
    } else if (classCode === 4) {
      cards.robots += requests;
    }
  }
  const crawlerList = [...byLabel.values()]
    .map(({ groupRequests, ...entry }) => {
      let group = entry.group;
      let most = -1;
      for (const [name, requests] of groupRequests) {
        if (requests > most) {
          group = name;
          most = requests;
        }
      }
      return {
        ...entry,
        group,
        requests: round(entry.requests),
        views: round(entry.views),
        bytes: round(entry.bytes),
        status: {
          s2xx: round(entry.status.s2xx),
          s3xx: round(entry.status.s3xx),
          s4xx: round(entry.status.s4xx),
          s5xx: round(entry.status.s5xx),
        },
        classes: Object.fromEntries(
          Object.entries(entry.classes).map(([name, value]) => [name, round(value)]),
        ),
      };
    })
    .sort((left, right) => right.requests - left.requests || (left.label < right.label ? -1 : 1));
  const groupTotals = new Map<string, { requests: number; views: number }>();
  for (const entry of crawlerList) {
    const total = groupTotals.get(entry.group) ?? { requests: 0, views: 0 };
    total.requests += entry.requests;
    total.views += entry.views;
    groupTotals.set(entry.group, total);
  }
  const buckets = coreBuckets(window, rows);
  const byGroup = dimsSeries(
    window,
    effectiveDimsRows(dimsRows).filter((row) => row.dim === 'bots'),
    (row) => {
      const perGroup = new Map<string, number>();
      for (const cells of crawlerRows(row, input.host)) {
        const group = text(cells[2]) || 'other';
        perGroup.set(group, (perGroup.get(group) ?? 0) + num(cells[5]));
      }
      return perGroup;
    },
    buckets.map((bucket) => bucket.m.bot_requests),
  );
  const fileEntries: Array<AgentFileEntry> | null =
    filesHidden === null
      ? (files?.body.rows ?? [])
          .filter((row) => num(row[3]) !== ASSET_CLASS)
          .sort((left, right) => num(right[5]) - num(left[5]))
          .slice(0, FILES_LIMIT)
          .map((row) => ({
            host: text(row[0]),
            label: text(row[1]),
            path: text(row[2]),
            class: className(num(row[3])),
            statusClass: text(row[4]) === '' ? '' : `${text(row[4])}xx`,
            requests: round(num(row[5])),
            views: round(num(row[6])),
            bytes: round(num(row[7])),
            lastSeen: seenAt(num(row[8])),
          }))
      : null;
  const { meta, stale } = buildMeta({
    freshness: loaded.freshness,
    kind: 'dims',
    window,
    now: input.now,
    rows,
    since: loaded.since,
    lists: { kind: 'dims', results: [crawlers, files] },
  });
  return {
    ...base(loaded),
    ...meta,
    ...(stale ? { stale } : {}),
    report: 'bots',
    hidden: filesHidden,
    crawlers: crawlerList,
    groups: [...groupTotals]
      .map(([group, total]) => ({ group, ...total }))
      .sort((left, right) => right.requests - left.requests),
    series: times(window).map((t, index) => {
      const counts: Record<string, number> = {};
      for (const [group, values] of byGroup) {
        counts[group] = round(values[index]);
      }
      return { t, byGroup: counts };
    }),
    files: fileEntries,
    cards: { llms: { requests: round(cards.llms) }, robots: { requests: round(cards.robots) } },
  };
}

// ---------------------------------------------------------------------------
// Errors.
// ---------------------------------------------------------------------------

async function errorsBody(loaded: Loaded): Promise<ErrorsReportBody> {
  const { input, window } = loaded;
  const pathsHidden = input.pathsHidden;
  const [rows, failing] = await Promise.all([
    loadCore(loaded),
    pathsHidden ? Promise.resolve(null) : list(loaded, 'failing_paths'),
  ]);
  const buckets = coreBuckets(window, rows);
  const requests = sumMeasure(buckets, 'requests');
  const s4xx = sumMeasure(buckets, 's4xx');
  const s404 = sumMeasure(buckets, 's404');
  const s5xx = sumMeasure(buckets, 's5xx');
  const botS4xx = sumMeasure(buckets, 'bot_s4xx');
  const failingTop = (accept: (status: string) => boolean): Array<FailingPathEntry> =>
    topEntries(
      sumBy(
        (failing?.body.rows ?? []).filter(
          (row) => accept(text(row[2])) && matchesTraffic(num(row[3]), input.traffic),
        ),
        (row) => keyOf(text(row[0]), text(row[1]), text(row[2])),
        (row) => [num(row[4]), 0],
      ),
      0,
      ERROR_PATHS_LIMIT,
    ).map(([key, [count]]) => {
      const [path, type, status] = partsOf(key);
      let last = 0;
      for (const row of failing?.body.rows ?? []) {
        if (text(row[0]) === path && text(row[1]) === type && text(row[2]) === status) {
          last = Math.max(last, num(row[5]));
        }
      }
      return { path, type, status, requests: round(count), lastSeen: seenAt(last) };
    });
  const { meta, stale } = buildMeta({
    freshness: loaded.freshness,
    kind: 'core',
    window,
    now: input.now,
    rows,
    since: loaded.since,
    lists: { kind: 'd5', results: [failing] },
  });
  return {
    ...base(loaded),
    ...meta,
    ...(stale ? { stale } : {}),
    report: 'errors',
    totals: {
      requests: round(requests),
      s4xx: round(s4xx),
      s404: round(s404),
      s5xx: round(s5xx),
      botS4xx: round(botS4xx),
      platformFailures: round(sumMeasure(buckets, 'platform_failures')),
    },
    rate5xx: ratio(s5xx, requests),
    rate4xxExcl404: ratio(s4xx - s404, requests),
    count404: round(s404),
    bot4xxShare: ratio(botS4xx, s4xx),
    series: times(window).map((t, index) => ({
      t,
      requests: round(buckets[index].m.requests),
      s4xx: round(buckets[index].m.s4xx),
      s404: round(buckets[index].m.s404),
      s5xx: round(buckets[index].m.s5xx),
    })),
    topPaths: pathsHidden
      ? null
      : {
          s5xx: failingTop((status) => status.startsWith('5')),
          s404: failingTop((status) => status === '404'),
        },
  };
}

// ---------------------------------------------------------------------------
// Performance.
// ---------------------------------------------------------------------------

/** Exact when one row of the bucket's own size holds it (one deploy); else the merged bins. */
function latencyPoint(rows: ReadonlyArray<CoreBucketRow>, bucketMs: number): LatencyPoint {
  if (rows.length === 1 && GRAIN_MS[rows[0].grain] === bucketMs && rows[0].p50 !== null) {
    return { p50: roundMs(rows[0].p50), p95: roundMs(rows[0].p95), exact: true };
  }
  const { p50, p95 } = quantiles(mergedBins(rows));
  return { p50: roundMs(p50), p95: roundMs(p95), exact: false };
}

async function performanceBody(loaded: Loaded): Promise<PerformanceReportBody> {
  const { input, window } = loaded;
  const pathsHidden = input.pathsHidden;
  const [rows, slow] = await Promise.all([
    loadCore(loaded),
    pathsHidden ? Promise.resolve(null) : list(loaded, 'slow_paths'),
  ]);
  const timed = rows.filter((row) => row.type !== 'websocket');
  const buckets = coreBuckets(window, timed);
  const byType = new Map<string, Array<CoreBucketRow>>();
  for (const row of timed) {
    const typeRows = byType.get(row.type) ?? [];
    typeRows.push(row);
    byType.set(row.type, typeRows);
  }
  const bucketMs = window.bucketSeconds * 1000;
  const binCount = LIST_SPECS.slow_paths.measureColumns.length - 2;
  const { meta, stale } = buildMeta({
    freshness: loaded.freshness,
    kind: 'core',
    window,
    now: input.now,
    rows,
    since: loaded.since,
    lists: { kind: 'd5', results: [slow] },
  });
  return {
    ...base(loaded),
    ...meta,
    ...(stale ? { stale } : {}),
    report: 'performance',
    byType: [...byType]
      .map(([type, typeRows]) => {
        const { p50, p95 } = quantiles(mergedBins(typeRows));
        return {
          type,
          requests: round(typeRows.reduce((sum, row) => sum + row.m.requests, 0)),
          p50: roundMs(p50),
          p95: roundMs(p95),
        };
      })
      .sort((left, right) => right.requests - left.requests),
    series: times(window).map((t, index) => {
      const points: Record<string, LatencyPoint> = {};
      for (const [type, typeRows] of buckets[index].byType) {
        points[type] = latencyPoint(typeRows, bucketMs);
      }
      return { t, byType: points };
    }),
    slowPaths: pathsHidden
      ? null
      : (slow?.body.rows ?? [])
          .filter((row) => num(row[2]) >= SLOW_PATH_MIN_REQUESTS)
          .map((row) => {
            const bins = row.slice(3, 3 + binCount).map(num);
            return {
              path: text(row[0]),
              type: text(row[1]),
              requests: round(num(row[2])),
              p50: roundMs(coarseQuantile(bins, 0.5)),
              p95: roundMs(coarseQuantile(bins, 0.95)),
            };
          })
          .sort(
            (left, right) => (right.p95 ?? 0) - (left.p95 ?? 0) || right.requests - left.requests,
          )
          .slice(0, ERROR_PATHS_LIMIT),
  };
}

// ---------------------------------------------------------------------------
// Deploys.
// ---------------------------------------------------------------------------

function windowStats(rows: ReadonlyArray<CoreBucketRow>): DeployWindowStats {
  const requests = rows.reduce((sum, row) => sum + row.m.requests, 0);
  const dynamic = rows.filter((row) => DYNAMIC_TYPES.has(row.type));
  return {
    requests: round(requests),
    rate4xx: ratio(
      rows.reduce((sum, row) => sum + row.m.s4xx, 0),
      requests,
    ),
    rate5xx: ratio(
      rows.reduce((sum, row) => sum + row.m.s5xx, 0),
      requests,
    ),
    p95: roundMs(histogramQuantile(mergedBins(dynamic), 0.95)),
  };
}

/** 60 minutes before against 60 after the cutover, from 5m rows (26 h) or 1h rows (8 d). */
function compareCutover(
  deploy: ProductionDeploy,
  raw: ReadonlyArray<CoreBucketRow>,
  now: number,
): DeployEntry['vsPrevious'] {
  const age = now - deploy.deployedAt;
  const grain = age < 24 * HOUR_MS ? '5m' : age < 7 * DAY_MS ? '1h' : null;
  if (grain === null) {
    return { window: '60m', enoughTraffic: false, before: null, after: null };
  }
  const size = GRAIN_MS[grain];
  const cut = floorTo(deploy.deployedAt, size);
  const afterStart = cut === deploy.deployedAt ? cut : cut + size;
  const rows = raw.filter((row) => row.grain === grain);
  const before = windowStats(rows.filter((row) => row.start >= cut - HOUR_MS && row.start < cut));
  const after = windowStats(
    rows.filter((row) => row.start >= afterStart && row.start < afterStart + HOUR_MS),
  );
  return {
    window: '60m',
    enoughTraffic:
      afterStart + HOUR_MS <= now &&
      before.requests >= DEPLOY_MIN_REQUESTS &&
      after.requests >= DEPLOY_MIN_REQUESTS,
    before,
    after,
  };
}

async function deploysBody(loaded: Loaded): Promise<DeploysReportBody> {
  const { input } = loaded;
  const now = input.now;
  const retention = loaded.freshness.capacity.coreDailyRetentionDays * DAY_MS;
  const [raw, deploys] = await Promise.all([
    readCoreRows(input.db, input.projectId, [
      { grain: '5m', from: now - 26 * HOUR_MS, to: now + 1 },
      { grain: '1h', from: now - 8 * DAY_MS, to: now + 1 },
      { grain: '1d', from: floorTo(now, DAY_MS) - retention, to: now + 1 },
    ]),
    readProductionDeploys(input.db, input.projectId, DEPLOYS_READ),
  ]);
  const rows = effectiveCoreRows(raw, DAY_MS);
  const perDeploy = new Map<string, Array<CoreBucketRow>>();
  for (const row of rows) {
    if (row.deployId === '') {
      continue;
    }
    const deployRows = perDeploy.get(row.deployId) ?? [];
    deployRows.push(row);
    perDeploy.set(row.deployId, deployRows);
  }
  const entries: Array<DeployEntry> = deploys.slice(0, DEPLOYS_SHOWN).map((deploy) => {
    const deployRows = perDeploy.get(deploy.id) ?? [];
    const requests = deployRows.reduce((sum, row) => sum + row.m.requests, 0);
    const first = deployRows.length > 0 ? Math.min(...deployRows.map((row) => row.start)) : null;
    const last =
      deployRows.length > 0
        ? Math.min(now, Math.max(...deployRows.map((row) => row.start + GRAIN_MS[row.grain])))
        : null;
    const hours = first !== null && last !== null ? Math.max(1, (last - first) / HOUR_MS) : null;
    const { p50, p95 } = quantiles(
      mergedBins(deployRows.filter((row) => DYNAMIC_TYPES.has(row.type))),
    );
    return {
      id: deploy.id,
      deployedAt: iso(deploy.deployedAt),
      commit: deploy.commit,
      firstSeen: first === null ? null : iso(first),
      lastSeen: last === null ? null : iso(last),
      requests: round(requests),
      requestsPerHour: hours === null ? null : round(requests / hours),
      rate4xx:
        requests > 0
          ? ratio(
              deployRows.reduce((sum, row) => sum + row.m.s4xx, 0),
              requests,
            )
          : null,
      rate5xx:
        requests > 0
          ? ratio(
              deployRows.reduce((sum, row) => sum + row.m.s5xx, 0),
              requests,
            )
          : null,
      p50Approx: roundMs(p50),
      p95Approx: roundMs(p95),
      vsPrevious: compareCutover(deploy, raw, now),
    };
  });
  // Hourly requests per deploy over 48 hours; the current hour from 5m rows.
  const hour = floorTo(now, HOUR_MS);
  const seriesWindow: VisitWindow = {
    from: new Date(hour - 47 * HOUR_MS),
    to: new Date(now),
    bucketSeconds: 3600,
    buckets: Array.from({ length: 48 }, (_, index) => (hour - (47 - index) * HOUR_MS) / 1000),
  };
  const hourly = effectiveCoreRows(
    raw.filter((row) => row.grain !== '1d'),
    HOUR_MS,
  );
  const series = seriesWindow.buckets.map(() => new Map<string, number>());
  for (const row of hourly) {
    const index = bucketIndex(seriesWindow, row.start);
    if (index >= 0) {
      const key = row.deployId || 'unknown';
      series[index].set(key, (series[index].get(key) ?? 0) + row.m.requests);
    }
  }
  const deployedAt = new Map(deploys.map((deploy) => [deploy.id, deploy.deployedAt]));
  const rollbacks: DeploysReportBody['rollbacks'] = [];
  let serving: string | null = null;
  for (const [index, counts] of series.entries()) {
    let top: string | null = null;
    let most = 0;
    for (const [id, count] of counts) {
      if (id !== 'unknown' && count > most) {
        top = id;
        most = count;
      }
    }
    if (top === null) {
      continue;
    }
    const fromAt = serving === null ? undefined : deployedAt.get(serving);
    const toAt = deployedAt.get(top);
    if (serving !== null && top !== serving && fromAt !== undefined && toAt !== undefined) {
      if (toAt < fromAt) {
        rollbacks.push({ t: iso(seriesWindow.buckets[index] * 1000), from: serving, to: top });
      }
    }
    serving = top;
  }
  const { meta, stale } = buildMeta({
    freshness: loaded.freshness,
    kind: 'core',
    window: loaded.window,
    now,
    rows,
    since: loaded.since,
  });
  return {
    ...base(loaded),
    ...meta,
    ...(stale ? { stale } : {}),
    report: 'deploys',
    deploys: entries,
    series48h: seriesWindow.buckets.map((bucket, index) => ({
      t: iso(bucket * 1000),
      byDeploy: Object.fromEntries([...series[index]].map(([id, count]) => [id, round(count)])),
    })),
    rollbacks,
  };
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

const REPORT_BUILDERS: Readonly<
  Record<InsightReportName, (loaded: Loaded) => Promise<InsightsReportBody>>
> = {
  traffic: trafficBody,
  pages: pagesBody,
  sources: sourcesBody,
  audience: audienceBody,
  bots: botsBody,
  errors: errorsBody,
  performance: performanceBody,
  deploys: deploysBody,
};

/** The overview (`report: null`) or one report, from Postgres. No Cloudflare call. */
export async function readInsightsBody(
  input: InsightsReadInput,
): Promise<ProjectAnalyticsBody | InsightsReportBody> {
  const window = visitWindow(VISIT_RANGES[input.range], new Date(input.now));
  const [freshness, since, markers] = await Promise.all([
    loadFreshness(input),
    readOldestCoreBucket(input.db, input.projectId),
    input.report === null
      ? Promise.resolve([])
      : readDeployMarkers(input.db, input.projectId, window.from, window.to),
  ]);
  const loaded: Loaded = { input, window, freshness, since, markers };
  return input.report === null ? overviewBody(loaded) : REPORT_BUILDERS[input.report](loaded);
}
