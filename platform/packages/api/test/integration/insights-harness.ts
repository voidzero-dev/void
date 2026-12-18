// Shared doubles of the Insights tests: a fake Analytics Engine, the scheduler
// Durable Object on in-memory storage, and Postgres seeders for the rollups.
import { vi } from 'vite-plus/test';
import {
  CORE_MEASURES,
  INSIGHT_LATENCY_BOUNDS_MS,
} from '../../src/analytics/insights/core-query.ts';
import type { CoreRow, ShardRange } from '../../src/analytics/insights/core-query.ts';
import { D5_LATENCY_BOUNDS_MS } from '../../src/analytics/insights/dims-query.ts';
import type { DimsFamily, DimsRow } from '../../src/analytics/insights/dims-query.ts';
import { writeDimsRecords } from '../../src/analytics/insights/dims-writer.ts';
import type { InsightsFreshness } from '../../src/analytics/insights/freshness.ts';
import { buildDims } from '../../src/analytics/insights/lists.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS, newShard } from '../../src/analytics/insights/plan.ts';
import { InsightsScheduler, emptyInsightsState } from '../../src/analytics/insights/scheduler.ts';
import type { InsightsState } from '../../src/analytics/insights/scheduler.ts';
import { insightCore } from '../../src/schema.ts';
import { memoryDurableStorage } from '../helpers/memory-storage.ts';
import { readBudgetNamespace } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

/** 10:00 UTC; tick slot 0 is HOUR + 2 min. */
export const HOUR = Date.UTC(2026, 11, 14, 10);
/** The start of HOUR's day. */
export const TODAY = Date.UTC(2026, 11, 14);

// ---------------------------------------------------------------------------
// A fake Analytics Engine that answers CORE and D1-D5 from request events,
// honouring the window, grain, shard range, IN list, preview filter and each
// family's WHERE.
// ---------------------------------------------------------------------------

export type Event = {
  project: string;
  at: number;
  type?: string;
  deploy?: string;
  host?: string;
  path?: string;
  kind?: string;
  ref?: string;
  view?: boolean;
  visit?: boolean;
  country?: string;
  label?: string;
  group?: string;
  /** A bot without a label group. */
  bot?: boolean;
  cls?: number;
  status?: string;
  latency?: number;
  bytes?: number;
  preview?: boolean;
};

/** The text after `marker` up to the next `'`. */
function quotedAfter(text: string, marker: string): string | null {
  const start = text.indexOf(marker);
  if (start < 0) {
    return null;
  }
  const from = start + marker.length;
  return text.slice(from, text.indexOf("'", from));
}

function analyticsDate(text: string | null): number {
  return Date.parse(`${(text ?? '').replace(' ', 'T')}Z`);
}

/** The projects of an `IN (...)` list or `blob1 = '…'`, or `null`. */
function projectFilter(query: string): Set<string> | null {
  const single = quotedAfter(query, "AND blob1 = '");
  if (single !== null) {
    return new Set([single]);
  }
  const marker = 'AND blob1 IN (';
  const start = query.indexOf(marker);
  if (start < 0) {
    return null;
  }
  const inner = query.slice(start + marker.length, query.indexOf(')', start));
  return new Set(inner.split(', ').map((item) => item.slice(1, -1)));
}

function count(events: ReadonlyArray<Event>, test: (event: Event) => unknown): number {
  return events.filter(test).length;
}

function sum(events: ReadonlyArray<Event>, value: (event: Event) => number): number {
  return events.reduce((total, event) => total + value(event), 0);
}

const isBot = (event: Event) => Boolean(event.group) || Boolean(event.bot);
const status = (event: Event) => event.status ?? '200';

export type Family = 'core' | 'd1' | 'd2' | 'd3' | 'd4' | 'd5';

/** Each family has one column alias no other family has. */
const FAMILY_MARKERS: ReadonlyArray<readonly [string, Family]> = [
  ['AS m_p50', 'core'],
  ['blob7 AS c_kind', 'd1'],
  ['blob10 AS c_ref', 'd2'],
  ['blob11 AS c_country', 'd3'],
  ['blob14 AS c_label', 'd4'],
];

export function familyOf(query: string): Family {
  return FAMILY_MARKERS.find(([marker]) => query.includes(marker))?.[1] ?? 'd5';
}

const WHERE: Record<Family, (event: Event) => boolean> = {
  core: () => true,
  d1: (event) => Boolean(event.view) && !isBot(event),
  d2: (event) => Boolean(event.view) && !isBot(event),
  d3: () => true,
  d4: isBot,
  d5: (event) =>
    status(event).startsWith('4') ||
    status(event).startsWith('5') ||
    ['ssr', 'isr', 'api'].includes(event.type ?? 'ssr'),
};

function keyOf(family: Family, event: Event, grain: number): Record<string, unknown> {
  const host = event.host ?? 'example.com';
  const path = event.path ?? '/';
  switch (family) {
    case 'core':
      return {
        c_bucket: String(Math.floor(event.at / 1000 / grain) * grain),
        c_type: event.type ?? 'ssr',
        c_deploy: event.deploy ?? '',
      };
    case 'd1':
      return { c_host: host, c_path: path, c_kind: event.kind ?? 'document' };
    case 'd2':
      return { c_host: host, c_ref: event.ref ?? '', c_path: path };
    case 'd3':
      return {
        c_host: host,
        c_country: event.country ?? 'US',
        c_device: 'desktop',
        c_browser: 'Chrome',
        c_bot: isBot(event) ? 1 : 0,
      };
    case 'd4':
      return {
        c_host: host,
        c_label: event.label ?? '',
        c_group: event.group ?? '',
        c_path: path,
        c_class: event.cls ?? 1,
        c_sc: status(event).slice(0, 1),
      };
    case 'd5':
      return {
        c_path: path,
        c_type: event.type ?? 'ssr',
        c_status: status(event),
        c_bot: isBot(event) ? 1 : 0,
      };
  }
}

function histogram(
  row: Record<string, unknown>,
  latencies: Array<number>,
  bounds: ReadonlyArray<number>,
) {
  bounds.forEach((bound, index) => {
    row[`h${index + 1}`] = latencies.filter((latency) => latency < bound).length;
  });
}

/** The SQL expression of the column `alias` names: back from ` AS alias` to the `,` before it. */
function columnExpression(query: string, alias: string): string {
  const end = query.indexOf(` AS ${alias}`);
  if (end < 0) {
    return '';
  }
  let depth = 0;
  for (let at = end - 1; at >= 0; at--) {
    const char = query[at];
    if (char === ')') {
      depth++;
    } else if (char === '(') {
      depth--;
    } else if (char === ',' && depth === 0) {
      return query.slice(at + 1, end).trim();
    }
  }
  return query.slice(0, end).trim();
}

function answer(events: ReadonlyArray<Event>, query: string): Array<Record<string, unknown>> {
  const family = familyOf(query);
  // CORE visits count bot views too unless the query gates them on an empty bot group.
  const humanVisits = columnExpression(query, 'm_visits').includes("blob15 = ''");
  const from = analyticsDate(quotedAfter(query, "timestamp >= toDateTime('"));
  const to = analyticsDate(quotedAfter(query, "timestamp < toDateTime('"));
  const lo = quotedAfter(query, "blob1 >= '");
  const hi = quotedAfter(query, "blob1 < '");
  const only = projectFilter(query);
  const withoutPreview = query.includes('double10 = 0');
  const grain = query.includes(', 3600) * 3600') ? 3600 : 300;
  const groups = new Map<string, Array<Event>>();
  for (const event of events) {
    if (
      event.at < from ||
      event.at >= to ||
      (withoutPreview && event.preview) ||
      (lo !== null && event.project < lo) ||
      (hi !== null && event.project >= hi) ||
      (only !== null && !only.has(event.project)) ||
      !WHERE[family](event)
    ) {
      continue;
    }
    const id = JSON.stringify([event.project, keyOf(family, event, grain)]);
    let group = groups.get(id);
    if (!group) {
      group = [];
      groups.set(id, group);
    }
    group.push(event);
  }
  return [...groups.entries()].map(([id, group]) => {
    const [projectId, cells] = JSON.parse(id) as [string, Record<string, unknown>];
    const latencies = group.map((event) => event.latency ?? 10).sort((a, b) => a - b);
    const last = Math.max(...group.map((event) => Math.floor(event.at / 1000)));
    const views = sum(group, (event) => (event.view ? 1 : 0));
    const bytes = sum(group, (event) => event.bytes ?? 0);
    const row: Record<string, unknown> = { c_project: projectId, ...cells };
    switch (family) {
      case 'core':
        Object.assign(row, {
          m_req: group.length,
          m_views: views,
          m_visits: count(group, (event) => event.visit && !(humanVisits && isBot(event))),
          m_bytes: bytes,
          m_s404: count(group, (event) => event.status === '404'),
          m_s4: count(group, (event) => status(event).startsWith('4')),
          m_bot_req: count(group, isBot),
          m_p50: latencies[Math.floor((latencies.length - 1) / 2)],
          m_p95: latencies[Math.floor((latencies.length - 1) * 0.95)],
        });
        histogram(row, latencies, INSIGHT_LATENCY_BOUNDS_MS);
        break;
      case 'd1':
      case 'd2':
        Object.assign(row, { m_views: views, m_visits: count(group, (event) => event.visit) });
        break;
      case 'd3':
        Object.assign(row, { m_req: group.length, m_views: views });
        break;
      case 'd4':
        Object.assign(row, { m_req: group.length, m_views: views, m_bytes: bytes, m_last: last });
        break;
      case 'd5':
        Object.assign(row, { m_req: group.length, m_last: last });
        histogram(row, latencies, D5_LATENCY_BOUNDS_MS);
        break;
    }
    return row;
  });
}

export type FakeAnalytics = {
  events: Array<Event>;
  queries: Array<string>;
  /** Answers sent before the fake computes one, in order. */
  queued: Array<() => Response>;
};

/** Replaces `fetch` with the fake; any other URL throws. */
/** The top-level arguments of the call that opens at `open` (the index of its `(`). */
function callArguments(query: string, open: number): Array<string> {
  const args: Array<string> = [];
  let depth = 0;
  let start = open + 1;
  for (let at = open; at < query.length; at++) {
    const char = query[at];
    if (char === '(') {
      depth++;
    } else if (char === ')' && --depth === 0) {
      args.push(query.slice(start, at).trim());
      return args;
    } else if (char === ',' && depth === 1) {
      args.push(query.slice(start, at).trim());
      start = at + 1;
    }
  }
  return args;
}

/**
 * Real AE refuses an if() whose branches differ in type: a weighted double
 * (`_sample_interval * double5`) against the integer `0` is "Double and Integer".
 */
function mixedIfBranches(query: string): string | null {
  for (let at = query.indexOf('if('); at >= 0; at = query.indexOf('if(', at + 3)) {
    const [, then, otherwise] = callArguments(query, at + 2);
    const double = (arg: string | undefined) => arg?.includes('* double') === true;
    const integer = (arg: string | undefined) =>
      arg !== undefined && arg.length > 0 && String(Number.parseInt(arg, 10)) === arg;
    if ((double(then) && integer(otherwise)) || (integer(then) && double(otherwise))) {
      return query.slice(at, query.indexOf(')', at) + 1);
    }
  }
  return null;
}

/** `abr`: the `x-abr-multiplier` of every answer, or of each query. */
export function fakeAnalytics(
  options: { abr?: string | ((query: string) => string) } = {},
): FakeAnalytics {
  const fake: FakeAnalytics = { events: [], queries: [], queued: [] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.endsWith('/analytics_engine/sql')) {
      throw new Error(`unexpected fetch ${url}`);
    }
    const query = String(init?.body);
    fake.queries.push(query);
    const queued = fake.queued.shift();
    if (queued) {
      return queued();
    }
    const mixed = mixedIfBranches(query);
    if (mixed) {
      return new Response(
        `Input was invalid: the 2nd and 3rd arguments to IF() function must have the same type but instead had Double and Integer: ${mixed}`,
        { status: 422 },
      );
    }
    return Response.json(
      { data: answer(fake.events, query) },
      {
        headers: {
          ratelimit: '"default";r=1199;t=1',
          'x-abr-multiplier':
            typeof options.abr === 'function' ? options.abr(query) : (options.abr ?? '1'),
        },
      },
    );
  });
  return fake;
}

export const countFamily = (fake: FakeAnalytics, family: Family) =>
  fake.queries.filter((query) => familyOf(query) === family).length;

/** The queries that name `projectId` alone. */
export const queriesFor = (fake: FakeAnalytics, projectId: string) =>
  fake.queries.filter((query) => query.includes(`AND blob1 = '${projectId}'`));

// ---------------------------------------------------------------------------
// The scheduler Durable Object, with in-memory storage and the shared counter double.
// ---------------------------------------------------------------------------

/** A namespace whose one stub answers with `fetch`. */
export function stubNamespace(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
  return { idFromName: (name: string) => name, get: () => ({ fetch }) };
}

/** Shards whose launch backfill is done, so only the regular lanes run. */
export function backfilledState(
  options: { dailyThrough?: number | null; shards?: Array<ShardRange> } = {},
): InsightsState {
  const state = emptyInsightsState();
  state.shards = (options.shards ?? [{ lo: null, hi: null }]).map((range) => ({
    ...newShard(range),
    dailyThrough: options.dailyThrough === undefined ? TODAY : options.dailyThrough,
  }));
  return state;
}

export type Harness = ReturnType<typeof schedulerHarness>;

export function schedulerHarness(
  env: TestEnv,
  options: { state?: InsightsState; capacity?: unknown; bindings?: Record<string, unknown> } = {},
) {
  const { storage, map, alarm } = memoryDurableStorage();
  map.set('insights:state', options.state ?? backfilledState());
  if (options.capacity) {
    map.set('insights:capacity', options.capacity);
  }
  const budget = readBudgetNamespace();
  const bindings: Record<string, unknown> = {
    ...env,
    SANDBOX_CONCURRENCY_COUNTER: budget.namespace,
    ...options.bindings,
  };
  const scheduler = new InsightsScheduler(
    { storage } as unknown as DurableObjectState,
    bindings as never,
  );
  const namespace = stubNamespace(async (url, init) => scheduler.fetch(new Request(url, init)));
  return {
    scheduler,
    storage: map,
    alarm,
    budget,
    bindings,
    /** The bindings with INSIGHTS_SCHEDULER answered by this instance. */
    bound: (extra: Record<string, unknown> = {}) =>
      ({ ...bindings, INSIGHTS_SCHEDULER: namespace, ...extra }) as never,
    state: () => map.get('insights:state') as InsightsState,
    /** Runs the alarm at `at`. `timers` also fakes them, for a budget the test runs out. */
    async tick(at: number, timers = false) {
      vi.useFakeTimers({ toFake: timers ? ['Date', 'setTimeout', 'clearTimeout'] : ['Date'] });
      vi.setSystemTime(at);
      await scheduler.alarm();
    },
  };
}

/** A scheduler double that answers `/freshness` with `freshness`; `calls` lists its URLs. */
export function schedulerAnswering(freshness: Partial<InsightsFreshness>) {
  const calls: Array<string> = [];
  const value: InsightsFreshness = {
    updatedAt: HOUR + 4.5 * MINUTE_MS,
    coreThrough: HOUR + 5 * MINUTE_MS,
    dimsThrough: HOUR,
    dailyThrough: null,
    tiers: { core: '5m', d1d4: '1h', d5: '30m' },
    nextCoreAt: HOUR + 12 * MINUTE_MS,
    nextDimsAt: HOUR + HOUR_MS + 2 * MINUTE_MS,
    heldBack: null,
    gaps: [],
    ...freshness,
  };
  return {
    calls,
    namespace: stubNamespace(async (url) => {
      calls.push(url);
      return Response.json(value);
    }),
  };
}

// ---------------------------------------------------------------------------
// Rollup rows.
// ---------------------------------------------------------------------------

/** A CoreRow with every measure 0 but `requests` (and `views`, which defaults to it). */
export function coreRow(
  projectId: string,
  bucketStart: number,
  requests: number,
  overrides: Partial<Omit<CoreRow, 'measures'>> & { views?: number } = {},
): CoreRow {
  const { views = requests, ...rest } = overrides;
  const measures = Object.fromEntries(CORE_MEASURES.map((name) => [name, 0]));
  const bins = Array.from({ length: INSIGHT_LATENCY_BOUNDS_MS.length + 1 }, () => 0);
  bins[3] = requests;
  return {
    projectId,
    bucketStart,
    type: 'ssr',
    deployId: 'v1',
    measures: { ...measures, requests, views } as CoreRow['measures'],
    p50: 12,
    p95: 40,
    bins,
    ...rest,
  };
}

export type CoreSeed = {
  grain: '5m' | '1h' | '1d';
  at: number;
  type?: string;
  deploy?: string;
  requests?: number;
  bytes?: number;
  views?: number;
  visits?: number;
  bot_requests?: number;
  bot_views?: number;
  s4xx?: number;
  s404?: number;
  bot_s4xx?: number;
  s5xx?: number;
  cache_hit?: number;
  cache_miss?: number;
  p50?: number;
  p95?: number;
  bins?: Array<number>;
};

/** Inserts insight_core rows as given; the deploy defaults to `dpl_new`. */
export async function seedCore(
  db: TestEnv['db'],
  projectId: string,
  rows: ReadonlyArray<CoreSeed>,
) {
  await db.insert(insightCore).values(
    rows.map(({ grain, at, type, deploy, p50, p95, bins, ...measures }) => ({
      project_id: projectId,
      grain,
      bucket_start: new Date(at).toISOString(),
      type: type ?? 'ssr',
      deploy_id: deploy ?? 'dpl_new',
      ...measures,
      p50_ms: p50 ?? null,
      p95_ms: p95 ?? null,
      latency_bins: bins ?? [],
    })),
  );
}

/** Writes hourly (or daily) dims of one family, exact unless `provisional`; the hour defaults to HOUR - 1 h. */
export async function seedDims(
  db: TestEnv['db'],
  projectId: string,
  family: DimsFamily,
  rows: Array<Omit<DimsRow, 'projectId'>>,
  options: {
    bucketStart?: number;
    minimal?: boolean;
    grain?: '1h' | '1d';
    provisional?: boolean;
    /** End of the window the rows cover; the bucket's end by default. */
    through?: number;
  } = {},
) {
  const daily = options.grain === '1d';
  const bucketStart = options.bucketStart ?? HOUR - HOUR_MS;
  const records = buildDims(
    family,
    rows.map((row) => ({ ...row, projectId })),
    { scale: daily ? 'daily' : 'hourly', minimal: options.minimal ?? false },
  );
  await writeDimsRecords(
    db,
    {
      grain: daily ? '1d' : '1h',
      bucketStart,
      through: options.through ?? bucketStart + (daily ? DAY_MS : HOUR_MS),
      provisional: options.provisional ?? false,
      source: daily ? 'daily_pass' : 'hourly',
    },
    records.values(),
  );
}
