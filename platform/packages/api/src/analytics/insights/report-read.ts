/**
 * The Insights read path: `GET /projects/:id/analytics` without `path` (the overview)
 * and with `report=<name>`, built from Postgres only (design doc 0107 D13, D21, D22).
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
import { readPeopleOverview } from '../people/read.ts';
import type { PeopleOverviewInput } from '../people/read.ts';
import { CONTENT_CLASS_NAMES } from '../report-sql/columns.ts';
import { VISIT_TOP_LIMIT, foldBotLabels, visitTime } from '../visit-queries.ts';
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
  insightsWindow,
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

type InsightsReadInput = Readonly<{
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
  /** The People switch for the overview's `people` field; `null` when not offered. */
  people?: PeopleOverviewInput;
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

function iso(ms: number): string {
  return visitTime(new Date(ms));
}

function round(value: number): number {
  return Math.round(value);
}

function roundValues<T extends Record<string, number>>(record: T): T {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, Math.round(value)]),
  ) as T;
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

/** Rows per key, in first-seen order; `key` returns `null` to skip a row. */
function groupBy<T, K>(rows: Iterable<T>, key: (row: T) => K | null): Map<K, Array<T>> {
  const groups = new Map<K, Array<T>>();
  for (const row of rows) {
    const id = key(row);
    if (id !== null) {
      const group = groups.get(id) ?? [];
      group.push(row);
      groups.set(id, group);
    }
  }
  return groups;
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
    const total = totals.get(id) ?? zeros(values.length);
    for (const [index, value] of values.entries()) {
      total[index] += value;
    }
    totals.set(id, total);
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

type CoreBucket = {
  m: Record<CoreMeasure, number>;
  /** Effective rows of each request type in this bucket. */
  byType: Map<string, Array<CoreBucketRow>>;
};

function rowSum(rows: ReadonlyArray<CoreBucketRow>, name: CoreMeasure): number {
  return rows.reduce((sum, row) => sum + row.m[name], 0);
}

function coreBuckets(window: VisitWindow, rows: ReadonlyArray<CoreBucketRow>): Array<CoreBucket> {
  const byBucket = groupBy(rows, (row) => {
    const index = bucketIndex(window, row.start);
    return index < 0 ? null : index;
  });
  return window.buckets.map((_, index) => {
    const bucketRows = byBucket.get(index) ?? [];
    const m = Object.fromEntries(CORE_MEASURES.map((name) => [name, rowSum(bucketRows, name)]));
    return { m: m as CoreBucket['m'], byType: groupBy(bucketRows, (row) => row.type) };
  });
}

function sumMeasure(buckets: ReadonlyArray<CoreBucket>, name: CoreMeasure): number {
  return buckets.reduce((sum, bucket) => sum + bucket.m[name], 0);
}

function roundMs(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10) / 10;
}

/** p50 and p95 of the rows' merged latency histogram, in ms. */
function latency(rows: ReadonlyArray<CoreBucketRow>) {
  let bins: Array<number> = [];
  for (const row of rows) {
    bins = mergeBins(bins, row.bins);
  }
  return {
    p50: roundMs(histogramQuantile(bins, 0.5)),
    p95: roundMs(histogramQuantile(bins, 0.95)),
  };
}

function crawlerRows(
  row: DimsBucketRow,
  host: string | null,
): ReadonlyArray<ReadonlyArray<ListCell>> {
  const source = readStoredSet(LIST_SPECS.crawlers, { crawlers: row.crawlers }, null);
  return source?.rows.filter((cells) => host === null || cells[0] === host) ?? [];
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
      const target = series.get(key) ?? zeros(window.buckets.length);
      series.set(key, target);
      addSpread(target, window, row.start, row.grain === '1d' ? DAY_MS : HOUR_MS, value, weights);
    }
  }
  return series;
}

/** Host total measure `index` of `dim` rows per bucket: one host's, or every host's with `null`. */
function hostSeries(
  window: VisitWindow,
  rows: ReadonlyArray<DimsBucketRow>,
  dim: DimsBucketRow['dim'],
  host: string | null,
  index: number,
  weights: ReadonlyArray<number>,
): Array<number> {
  const value = (row: DimsBucketRow) =>
    Object.entries(row.hostTotals).reduce(
      (sum, [name, totals]) => (host === null || name === host ? sum + (totals[index] ?? 0) : sum),
      0,
    );
  return (
    dimsSeries(
      window,
      rows.filter((row) => row.dim === dim),
      (row) => [['v', value(row)]],
      weights,
    ).get('v') ?? zeros(window.buckets.length)
  );
}

/** Views, bot views and visits per bucket; with a host, that host's from dims host totals. */
function viewSeries(
  window: VisitWindow,
  buckets: ReadonlyArray<CoreBucket>,
  dims: ReadonlyArray<DimsBucketRow>,
  host: string | null,
) {
  const views = buckets.map((bucket) => bucket.m.views);
  const botViews = buckets.map((bucket) => bucket.m.bot_views);
  if (host === null) {
    return { views, botViews, visits: buckets.map((bucket) => bucket.m.visits) };
  }
  const bots = hostSeries(window, dims, 'bots', host, 1, botViews);
  return {
    views: hostSeries(window, dims, 'pages', host, 0, views).map((value, i) => value + bots[i]),
    botViews: bots,
    visits: hostSeries(window, dims, 'pages', host, 1, views),
  };
}

/** What the read path assumes when the scheduler is not bound or does not answer. */
function fallbackFreshness(capacity: InsightsCapacity, now: number): InsightsFreshness {
  const next = (tier: InsightTier) => {
    const size = INSIGHT_TIER_MINUTES[tier] * MINUTE_MS;
    return floorTo(now - ALARM_LAG_MS, size) + size + ALARM_LAG_MS;
  };
  return {
    updatedAt: null,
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
  capacity: InsightsCapacity;
}>;

async function loadFreshness(input: InsightsReadInput): Promise<Freshness> {
  const [live, capacity] = await Promise.all([
    readInsightsFreshness(input.env, input.projectId, input.now),
    readInsightsCapacity(input.db, isSelfHostedPlatform(input.env)),
  ]);
  return { value: live ?? fallbackFreshness(capacity, input.now), capacity };
}

type MetaKind = 'core' | 'dims' | 'd5';

/** Lists a body holds, with their own freshness. */
type MetaLists = Readonly<{ kind: MetaKind; results: ReadonlyArray<InsightListResult | null> }>;

function tierOf(freshness: InsightsFreshness, kind: MetaKind): InsightTier {
  return freshness.tiers[kind === 'dims' ? 'd1d4' : kind];
}

function nextOf(freshness: InsightsFreshness, kind: MetaKind): number {
  return kind === 'core' ? freshness.nextCoreAt : freshness.nextDimsAt;
}

function listMeta(freshness: InsightsFreshness, lists: MetaLists): InsightsListMeta {
  const present = lists.results.filter((result): result is InsightListResult => result !== null);
  const through =
    freshness.dimsThrough ??
    (present.length > 0 ? Math.min(...present.map((result) => result.dataThrough)) : null);
  return {
    tier: tierOf(freshness, lists.kind),
    dataThrough: through === null ? null : iso(through),
    nextUpdateAt: iso(nextOf(freshness, lists.kind)),
    complete: present.every((result) => result.hidden || result.body.complete),
    provisional: present.some((result) => result.provisional),
    prebuilt: present.length > 0 && present.every((result) => result.source === 'prebuilt'),
  };
}

/**
 * `rows` are the core rows read, for the fallback times. `estimated`: the body holds an
 * estimate besides its lists (merged percentiles, a day of dims spread over smaller buckets).
 */
type MetaArgs = [
  kind: MetaKind,
  rows: ReadonlyArray<CoreBucketRow>,
  lists?: MetaLists,
  estimated?: boolean,
];

/** Some list was cut, read with a HAVING floor or merged from cut buckets. */
function listsEstimated(lists: MetaLists | undefined): boolean {
  return (
    lists?.results.some((result) => result !== null && !result.hidden && !result.body.complete) ??
    false
  );
}

/** A 1d dims row in buckets smaller than a day is spread by weights: its series are estimates. */
function spreadsDays(window: VisitWindow, rows: ReadonlyArray<DimsBucketRow>): boolean {
  return window.bucketSeconds * 1000 < DAY_MS && rows.some((row) => row.grain === '1d');
}

/** Meta fields of a body. */
function buildMeta(
  loaded: Loaded,
  ...[kind, rows, lists, estimated]: MetaArgs
): InsightsMeta & { stale?: InsightsStale } {
  const now = loaded.input.now;
  const value = loaded.freshness.value;
  const generated =
    value.updatedAt ??
    rows.reduce<number | null>((newest, row) => Math.max(newest ?? -Infinity, row.updatedAt), null);
  // The newest end of a core row, capped at `now`.
  const through =
    kind === 'core'
      ? (value.coreThrough ??
        rows.reduce<number | null>(
          (end, row) => Math.max(end ?? -Infinity, Math.min(now, row.start + GRAIN_MS[row.grain])),
          null,
        ))
      : (value.dimsThrough ?? null);
  const from = loaded.window.from.getTime();
  const families: ReadonlySet<string> =
    kind === 'core' ? new Set(['core', 'settle']) : new Set(['dims']);
  const meta: InsightsMeta = {
    generatedAt: generated === null ? null : iso(generated),
    dataThrough: through === null ? null : iso(Math.min(through, now)),
    tier: tierOf(value, kind),
    estimated: estimated === true || listsEstimated(lists),
    ...(loaded.since !== null && loaded.since > from ? { since: iso(loaded.since) } : {}),
    gaps: value.gaps
      .filter((gap) => families.has(gap.family) && gap.to > from && gap.from < now)
      .map((gap) => ({ from: iso(gap.from), to: iso(gap.to) })),
    nextUpdateAt: iso(nextOf(value, kind)),
    ...(lists ? { lists: listMeta(value, lists) } : {}),
  };
  // Old CLIs print "platform is busy" for any `stale`, so it is set only when true.
  const held = value.heldBack;
  return held
    ? {
        ...meta,
        stale: {
          cachedAt: meta.generatedAt ?? iso(now),
          reason: 'rate_limited',
          retryAfterSeconds: Math.max(1, Math.ceil((held.until - now) / 1000)),
        },
      }
    : meta;
}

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

/** Fields the overview and every report start with. */
function header(loaded: Loaded) {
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
  };
}

/** The common fields of a report body: header, markers, meta and `stale`. */
function head(loaded: Loaded, ...meta: MetaArgs) {
  return { ...header(loaded), markers: [...loaded.markers], ...buildMeta(loaded, ...meta) };
}

function times(window: VisitWindow): Array<string> {
  return window.buckets.map((bucket) => visitTime(new Date(bucket * 1000)));
}

/** Views per path of human pages and agent files, rows with views only. */
function pagePaths(
  pages: InsightListResult | null,
  files: InsightListResult | null,
): Map<string, Array<number>> {
  const rows = [
    ...(pages?.body.rows ?? []).map((row) => [row[1], row[2]]),
    ...(files?.body.rows ?? []).map((row) => [row[2], row[6]]),
  ];
  return sumBy(
    rows,
    (row) => (num(row[1]) > 0 ? text(row[0]) : null),
    (row) => [num(row[1])],
  );
}

function ownHostFilter(hosts: ReadonlyArray<string>): (referrer: string) => boolean {
  const own = new Set(hosts.map(withoutWww));
  return (referrer) => referrer === '' || !own.has(withoutWww(referrer));
}

/**
 * [views, visits] per referrer host, the project's own hosts left out. Dispatch stores no
 * referrer for a move inside the site, so the `''` row holds every later page of a visit
 * next to the arrivals with no referrer. It counts arrivals only: its visits, one view each.
 */
function referrerTotals(
  rows: ReadonlyArray<ReadonlyArray<ListCell>>,
  hosts: ReadonlyArray<string>,
): Map<string, Array<number>> {
  const keep = ownHostFilter(hosts);
  return sumBy(
    rows,
    (row) => (keep(text(row[1])) ? text(row[1]) : null),
    (row) => [text(row[1]) === '' ? num(row[3]) : num(row[2]), num(row[3])],
  );
}

/** The overview: today's ProjectAnalyticsBody, from rollups. */
async function overviewBody(loaded: Loaded): Promise<ProjectAnalyticsBody> {
  const { input, window } = loaded;
  const humans = input.traffic !== 'bots';
  const bots = input.traffic !== 'human';
  const [rows, dimsRows, pages, files, referrers, audience, people] = await Promise.all([
    loadCore(loaded),
    readDimsBuckets(input.db, input.projectId, window, input.now),
    list(loaded, 'pages'),
    bots ? list(loaded, 'agent_files') : Promise.resolve(null),
    list(loaded, 'referrers'),
    list(loaded, 'audience'),
    readPeopleOverview(input.db, input.projectId, input.people ?? null),
  ]);
  const dims = effectiveDimsRows(dimsRows);
  const buckets = coreBuckets(window, rows);
  const viewsWeights = buckets.map((bucket) => bucket.m.views);
  const botWeights = buckets.map((bucket) => bucket.m.bot_views);
  const { views, botViews } = viewSeries(window, buckets, dims, input.host);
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
  const slots = labels.some((label) => label.key === 'other') ? [...named, 'other'] : [...named];

  const totalViews = total(views);
  const totalBotViews = total(botViews);
  // Page loads and in-app navigations split the views of the hours the hourly lists hold:
  // D3 host totals (humans and bots, kept whole in minimal mode) give both, so views of a
  // later hour CORE already counts are never taken for page loads.
  const listViews = total(hostSeries(window, dims, 'audience', input.host, 1, viewsWeights));
  const navViews = Math.min(
    total(hostSeries(window, dims, 'audience', input.host, 2, viewsWeights)),
    listViews,
  );
  const pathsHidden = input.pathsHidden;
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
  const labelTimes = times(window);
  return {
    ...header(loaded),
    totals: {
      views: round(totalViews),
      humanViews: round(totalViews - totalBotViews),
      botViews: round(totalBotViews),
      documentViews: round(listViews - navViews),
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
        const counts: Record<string, number> = Object.fromEntries(slots.map((key) => [key, 0]));
        for (const [label, values] of byLabel) {
          const key = named.has(label) ? label : 'other';
          if (key in counts) {
            counts[key] += values[index];
          }
        }
        const human = round(Math.max(0, views[index] - botViews[index]));
        return { t, human, byLabel: roundValues(counts) };
      }),
    },
    topPages: pathsHidden
      ? null
      : topEntries(pagePaths(humans ? pages : null, files), 0, VISIT_TOP_LIMIT).map(
          ([path, [pathViews]]) => ({ path, views: round(pathViews) }),
        ),
    referrers: pathsHidden
      ? null
      : topEntries(
          referrerTotals(humans ? referrers.body.rows : [], input.hosts),
          0,
          VISIT_TOP_LIMIT,
        ).map(([host, [refViews, visits]]) => ({
          host,
          views: round(refViews),
          visits: round(visits),
        })),
    countries: audienceTop(1).map(([code, [value]]) => ({ code, views: round(value) })),
    devices: audienceTop(2).map(([device, [value]]) => ({ device, views: round(value) })),
    browsers: audienceTop(3).map(([browser, [value]]) => ({ browser, views: round(value) })),
    ...(people ? { people } : {}),
    ...buildMeta(
      loaded,
      input.host === null ? 'core' : 'dims',
      rows,
      { kind: 'dims', results: [pages, files, referrers, audience] },
      // The bots series, and with a host the views series, come from dims rows.
      spreadsDays(
        window,
        dims.filter((row) => row.dim === 'bots' || (input.host !== null && row.dim === 'pages')),
      ),
    ),
  };
}

/**
 * Totals of whole periods: the last 24 hours against the 24 before, or N UTC days against N.
 * Both windows cover the same hours: they end where CORE has written every bucket, and a
 * closed hour without its 1h row yet is filled from 5m rows.
 */
async function periodChange(
  loaded: Loaded,
): Promise<{ current: Array<CoreBucketRow>; previous: Array<CoreBucketRow> } | null> {
  const { input, freshness } = loaded;
  const range = VISIT_RANGES[input.range];
  const span = range.buckets * range.bucketSeconds * 1000;
  // 24h compares whole hours (1h rows); 7d and longer compare whole UTC days (1d rows,
  // with 1h rows for days not compacted yet).
  const size = span > DAY_MS ? DAY_MS : HOUR_MS;
  const end = floorTo(Math.min(input.now, freshness.value.coreThrough ?? input.now), size);
  const start = end - 2 * span;
  const retentionDays = size === DAY_MS ? freshness.capacity.coreDailyRetentionDays : 8;
  if (input.now - start > retentionDays * DAY_MS) {
    return null;
  }
  const spans = [
    ...(size === DAY_MS
      ? [
          { grain: '1d' as const, from: start, to: end },
          { grain: '1h' as const, from: Math.max(start, end - 8 * DAY_MS), to: end },
        ]
      : [{ grain: '1h' as const, from: start, to: end }]),
    // With several shards, the newest closed hour has no 1h row until its shard's bundle
    // (up to :47); its 5m rows count instead, as in the series.
    {
      grain: '5m' as const,
      from: Math.max(start, floorTo(input.now, HOUR_MS) - 6 * HOUR_MS),
      to: end,
    },
  ];
  const rows = effectiveCoreRows(await readCoreRows(input.db, input.projectId, spans), size);
  return {
    current: rows.filter((row) => row.start >= end - span),
    previous: rows.filter((row) => row.start < end - span),
  };
}

function total(values: ReadonlyArray<number>): number {
  return values.reduce((sum, value) => sum + value, 0);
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
  const dims = effectiveDimsRows(dimsRows);
  let { views, botViews, visits } = viewSeries(window, buckets, dims, input.host);
  if (viewsHidden) {
    views = views.map(() => 0);
    botViews = botViews.map(() => 0);
    visits = visits.map(() => 0);
  }
  const requests = sumMeasure(buckets, 'requests');
  const cached =
    sumMeasure(buckets, 'cache_hit') +
    sumMeasure(buckets, 'cache_stale') +
    sumMeasure(buckets, 'cache_storage');
  const cacheKnown =
    cached + sumMeasure(buckets, 'cache_miss') + sumMeasure(buckets, 'cache_bypass');
  const changeOf = (name: CoreMeasure, wholeProject: boolean) =>
    periods && (wholeProject || (input.host === null && !viewsHidden))
      ? change(rowSum(periods.current, name), rowSum(periods.previous, name))
      : null;
  return {
    ...head(loaded, 'core', rows, undefined, input.host !== null && spreadsDays(window, dims)),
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
          (sum, bucket) => sum + rowSum(bucket.byType.get('api') ?? [], 'requests'),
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
      return {
        t,
        requests: round(bucket.m.requests),
        bytes: round(bucket.m.bytes),
        views: round(views[index]),
        botViews: round(botViews[index]),
        visits: round(visits[index]),
        byType: Object.fromEntries(
          [...bucket.byType].map(([type, typeRows]) => [
            type,
            {
              requests: round(rowSum(typeRows, 'requests')),
              bytes: round(rowSum(typeRows, 'bytes')),
            },
          ]),
        ),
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
  const { input } = loaded;
  const hidden = hiddenReason(input);
  const humans = input.traffic !== 'bots';
  const bots = input.traffic !== 'human';
  const [pages, landing, files] =
    hidden === null
      ? await Promise.all([
          // Page lists and their tiles count human views only.
          humans ? list(loaded, 'pages') : Promise.resolve(null),
          humans ? list(loaded, 'landing') : Promise.resolve(null),
          bots ? list(loaded, 'agent_files') : Promise.resolve(null),
        ])
      : [null, null, null];
  // [host, path, views, visits] of human pages and of agent files with views.
  const totals = sumBy(
    [
      ...(pages?.body.rows ?? []).map((row) => [row[0], row[1], row[2], row[3]]),
      ...(files?.body.rows ?? [])
        .filter((row) => num(row[6]) > 0)
        .map((row) => [row[0], row[2], row[6], 0]),
    ],
    (row) => keyOf(text(row[0]), text(row[1])),
    (row) => [num(row[2]), num(row[3])],
  );
  let document = 0;
  let nav = 0;
  // [host, path, views, visits, nav views]: the rest of a page's views are page loads.
  for (const row of pages?.body.rows ?? []) {
    nav += num(row[4]);
    document += num(row[2]) - num(row[4]);
  }
  const other = pages?.body.other;
  return {
    ...head(loaded, 'dims', [], { kind: 'dims', results: [pages, landing, files] }),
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
    kinds: hidden === null && humans ? { document: round(document), nav: round(nav) } : null,
    other:
      hidden === null && other && humans
        ? { views: round(num(other[0])), visits: round(num(other[1])) }
        : null,
  };
}

/** In the order a sources body lists them. */
const REFERRER_GROUPS: ReadonlyArray<ReferrerGroup> = ['direct', 'search', 'social', 'ai', 'other'];

// Referrer groups from a small static host table (design doc 0107 "reports").
const AI_REFERRERS = (
  'chatgpt.com chat.openai.com perplexity.ai claude.ai gemini.google.com copilot.microsoft.com ' +
  'chat.deepseek.com grok.com meta.ai you.com phind.com poe.com'
).split(' ');
const SEARCH_REFERRERS = (
  'bing.com duckduckgo.com search.yahoo.com yandex.com yandex.ru baidu.com ecosia.org ' +
  'search.brave.com kagi.com startpage.com qwant.com'
).split(' ');
const SOCIAL_REFERRERS = (
  'twitter.com x.com t.co facebook.com instagram.com linkedin.com lnkd.in reddit.com ' +
  'news.ycombinator.com bsky.app threads.net youtube.com mastodon.social discord.com'
).split(' ');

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
  const { input } = loaded;
  const hidden = hiddenReason(input);
  const [referrers, refPages] =
    hidden === null
      ? await Promise.all([list(loaded, 'referrers'), list(loaded, 'ref_pages')])
      : [null, null];
  const keep = ownHostFilter(input.hosts);
  const totals = referrerTotals(referrers?.body.rows ?? [], input.hosts);
  const groups = Object.fromEntries(
    REFERRER_GROUPS.map((group) => [group, { views: 0, visits: 0 }]),
  ) as Record<ReferrerGroup, { views: number; visits: number }>;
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
  return {
    ...head(loaded, 'dims', [], { kind: 'dims', results: [referrers, refPages] }),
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
            Object.entries(groups).map(([name, value]) => [name, roundValues(value)]),
          ) as typeof groups)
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

async function audienceBody(loaded: Loaded): Promise<AudienceReportBody> {
  const { input } = loaded;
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
  return {
    ...head(loaded, 'dims', [], { kind: 'dims', results: [audience] }),
    report: 'audience',
    countries: by(1, REPORT_LIMIT).map(({ key, ...rest }) => ({ code: key, ...rest })),
    devices: by(2, REPORT_LIMIT).map(({ key, ...rest }) => ({ device: key, ...rest })),
    browsers: by(3, REPORT_LIMIT).map(({ key, ...rest }) => ({ browser: key, ...rest })),
  };
}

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
    const statusKey = `s${text(row[4])}xx`;
    if (statusKey in entry.status) {
      entry.status[statusKey as keyof CrawlerEntry['status']] += requests;
    }
    const name = className(num(row[3]));
    entry.classes[name] = (entry.classes[name] ?? 0) + requests;
    entry.groupRequests.set(group, (entry.groupRequests.get(group) ?? 0) + requests);
    if (name === 'llms' || name === 'robots') {
      cards[name] += requests;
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
        status: roundValues(entry.status),
        classes: roundValues(entry.classes),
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
  const botDims = effectiveDimsRows(dimsRows).filter((row) => row.dim === 'bots');
  const byGroup = dimsSeries(
    window,
    botDims,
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
          .filter((row) => className(num(row[3])) !== 'asset')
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
  return {
    ...head(
      loaded,
      'dims',
      rows,
      { kind: 'dims', results: [crawlers, files] },
      spreadsDays(window, botDims),
    ),
    report: 'bots',
    hidden: filesHidden,
    crawlers: crawlerList,
    groups: [...groupTotals]
      .map(([group, total]) => ({ group, ...total }))
      .sort((left, right) => right.requests - left.requests),
    series: times(window).map((t, index) => ({
      t,
      byGroup: roundValues(Object.fromEntries([...byGroup].map(([group, v]) => [group, v[index]]))),
    })),
    files: fileEntries,
    cards: { llms: { requests: round(cards.llms) }, robots: { requests: round(cards.robots) } },
  };
}

function pathKey(row: ReadonlyArray<ListCell>): string {
  return keyOf(text(row[0]), text(row[1]), text(row[2]));
}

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
  const platformFailures = sumMeasure(buckets, 'platform_failures');
  const failingRows = failing?.body.rows ?? [];
  // Last seen of a path, type and status over all traffic.
  const lastSeen = new Map<string, number>();
  for (const row of failingRows) {
    const key = pathKey(row);
    lastSeen.set(key, Math.max(lastSeen.get(key) ?? 0, num(row[5])));
  }
  const failingTop = (accept: (status: string) => boolean): Array<FailingPathEntry> =>
    topEntries(
      sumBy(
        failingRows.filter(
          (row) => accept(text(row[2])) && matchesTraffic(num(row[3]), input.traffic),
        ),
        pathKey,
        (row) => [num(row[4])],
      ),
      0,
      ERROR_PATHS_LIMIT,
    ).map(([key, [count]]) => {
      const [path, type, status] = partsOf(key);
      return {
        path,
        type,
        status,
        requests: round(count),
        lastSeen: seenAt(lastSeen.get(key) ?? 0),
      };
    });
  return {
    ...head(loaded, 'core', rows, { kind: 'd5', results: [failing] }),
    report: 'errors',
    totalsAllTraffic: input.traffic !== 'all',
    totals: roundValues({ requests, s4xx, s404, s5xx, botS4xx, platformFailures }),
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

/** Exact when one row of the bucket's own size holds it (one deploy); else the merged bins. */
function latencyPoint(rows: ReadonlyArray<CoreBucketRow>, bucketMs: number): LatencyPoint {
  if (rows.length === 1 && GRAIN_MS[rows[0].grain] === bucketMs && rows[0].p50 !== null) {
    return { p50: roundMs(rows[0].p50), p95: roundMs(rows[0].p95), exact: true };
  }
  return { ...latency(rows), exact: false };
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
  const bucketMs = window.bucketSeconds * 1000;
  const binCount = LIST_SPECS.slow_paths.measureColumns.length - 2;
  const byType = [...groupBy(timed, (row) => row.type)]
    .map(([type, typeRows]) => ({
      type,
      requests: round(rowSum(typeRows, 'requests')),
      ...latency(typeRows),
    }))
    .sort((left, right) => right.requests - left.requests);
  const slowPaths = pathsHidden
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
        .sort((left, right) => (right.p95 ?? 0) - (left.p95 ?? 0) || right.requests - left.requests)
        .slice(0, ERROR_PATHS_LIMIT);
  // The type percentiles come from merged histograms, the path ones from coarse bins.
  const estimated =
    byType.some((entry) => entry.p50 !== null || entry.p95 !== null) ||
    (slowPaths?.length ?? 0) > 0;
  return {
    ...head(loaded, 'core', rows, { kind: 'd5', results: [slow] }, estimated),
    report: 'performance',
    byType,
    series: times(window).map((t, index) => {
      const points: Record<string, LatencyPoint> = {};
      for (const [type, typeRows] of buckets[index].byType) {
        points[type] = latencyPoint(typeRows, bucketMs);
      }
      return { t, byType: points };
    }),
    slowPaths,
  };
}

function windowStats(rows: ReadonlyArray<CoreBucketRow>): DeployWindowStats {
  const requests = rowSum(rows, 'requests');
  return {
    requests: round(requests),
    rate4xx: ratio(rowSum(rows, 's4xx'), requests),
    rate5xx: ratio(rowSum(rows, 's5xx'), requests),
    p95: latency(rows.filter((row) => DYNAMIC_TYPES.has(row.type))).p95,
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
  const perDeploy = groupBy(rows, (row) => row.deployId || null);
  const entries: Array<DeployEntry> = deploys.slice(0, DEPLOYS_SHOWN).map((deploy) => {
    const deployRows = perDeploy.get(deploy.id) ?? [];
    const requests = rowSum(deployRows, 'requests');
    const first = deployRows.length > 0 ? Math.min(...deployRows.map((row) => row.start)) : null;
    const last =
      deployRows.length > 0
        ? Math.min(now, Math.max(...deployRows.map((row) => row.start + GRAIN_MS[row.grain])))
        : null;
    const hours = first !== null && last !== null ? Math.max(1, (last - first) / HOUR_MS) : null;
    const { p50, p95 } = latency(deployRows.filter((row) => DYNAMIC_TYPES.has(row.type)));
    return {
      id: deploy.id,
      deployedAt: iso(deploy.deployedAt),
      commit: deploy.commit,
      firstSeen: first === null ? null : iso(first),
      lastSeen: last === null ? null : iso(last),
      requests: round(requests),
      requestsPerHour: hours === null ? null : round(requests / hours),
      rate4xx: requests > 0 ? ratio(rowSum(deployRows, 's4xx'), requests) : null,
      rate5xx: requests > 0 ? ratio(rowSum(deployRows, 's5xx'), requests) : null,
      p50Approx: p50,
      p95Approx: p95,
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
    if (serving !== null && fromAt !== undefined && toAt !== undefined && toAt < fromAt) {
      rollbacks.push({ t: iso(seriesWindow.buckets[index] * 1000), from: serving, to: top });
    }
    serving = top;
  }
  // Deploy percentiles come from merged histograms.
  const estimated = entries.some(
    (entry) =>
      entry.p50Approx !== null ||
      entry.p95Approx !== null ||
      (entry.vsPrevious.before?.p95 ?? null) !== null ||
      (entry.vsPrevious.after?.p95 ?? null) !== null,
  );
  return {
    ...head(loaded, 'core', rows, undefined, estimated),
    report: 'deploys',
    deploys: entries,
    series48h: seriesWindow.buckets.map((bucket, index) => ({
      t: iso(bucket * 1000),
      byDeploy: roundValues(Object.fromEntries(series[index])),
    })),
    rollbacks,
  };
}

/** People is read from `people_stats`, not from the Insights rollups. */
const REPORT_BUILDERS: Readonly<
  Record<Exclude<InsightReportName, 'people'>, (loaded: Loaded) => Promise<InsightsReportBody>>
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
  const report = input.report;
  if (report === 'people') {
    throw new Error('the people report is not built from the Insights rollups');
  }
  const window = insightsWindow(input.range, input.now);
  const [freshness, since, markers] = await Promise.all([
    loadFreshness(input),
    readOldestCoreBucket(input.db, input.projectId),
    report === null
      ? Promise.resolve([])
      : readDeployMarkers(input.db, input.projectId, window.from, window.to),
  ]);
  const loaded: Loaded = { input, window, freshness, since, markers };
  return report === null ? overviewBody(loaded) : REPORT_BUILDERS[report](loaded);
}
