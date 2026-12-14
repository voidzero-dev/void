import { and, eq, sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { requestInsightsDeployBoost } from '../../src/analytics/insights/boost.ts';
import { INSIGHT_LATENCY_BOUNDS_MS } from '../../src/analytics/insights/core-query.ts';
import type { CoreRow, ShardRange } from '../../src/analytics/insights/core-query.ts';
import { writeCoreRows } from '../../src/analytics/insights/core-writer.ts';
import { D5_LATENCY_BOUNDS_MS } from '../../src/analytics/insights/dims-query.ts';
import { rebuildProjectLists, writeDimsRecords } from '../../src/analytics/insights/dims-writer.ts';
import { buildDims } from '../../src/analytics/insights/lists.ts';
import type { DimsRecord } from '../../src/analytics/insights/lists.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS, newShard } from '../../src/analytics/insights/plan.ts';
import { clearInsightListCache, readInsightList } from '../../src/analytics/insights/read.ts';
import { InsightsScheduler, emptyInsightsState } from '../../src/analytics/insights/scheduler.ts';
import type { InsightsState } from '../../src/analytics/insights/scheduler.ts';
import { insightCore, insightDims, insightLists } from '../../src/schema.ts';
import {
  captureQueries,
  clearTables,
  createTestProject,
  createTestUser,
  readBudgetNamespace,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  clearInsightListCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 10:00 UTC; the day starts at TODAY. */
const HOUR = Date.UTC(2026, 11, 14, 10);
const TODAY = Date.UTC(2026, 11, 14);

async function project(plan: 'free' | 'pro' = 'free') {
  const owner = await createTestUser(
    env.db,
    `owner-${crypto.randomUUID()}`,
    'github',
    undefined,
    plan,
  );
  const created = await createTestProject(env.db, owner.id);
  return { id: created.id, owner: owner.id };
}

// ---------------------------------------------------------------------------
// A fake Analytics Engine that answers CORE and D1-D5 from request events,
// honouring the window, shard range, IN list, preview filter and each
// family's WHERE.
// ---------------------------------------------------------------------------

type Event = {
  project: string;
  at: number;
  type?: string;
  host?: string;
  path?: string;
  kind?: string;
  ref?: string;
  view?: boolean;
  visit?: boolean;
  country?: string;
  label?: string;
  group?: string;
  cls?: number;
  status?: string;
  latency?: number;
  bytes?: number;
  preview?: boolean;
};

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

function sum(events: ReadonlyArray<Event>, value: (event: Event) => number): number {
  return events.reduce((total, event) => total + value(event), 0);
}

const views = (event: Event) => (event.view ? 1 : 0);
const isBot = (event: Event) => Boolean(event.group);

type Family = 'core' | 'd1' | 'd2' | 'd3' | 'd4' | 'd5';

/** Each family has one column alias no other family has. */
const FAMILY_MARKERS: ReadonlyArray<readonly [string, Family]> = [
  ['AS m_p50', 'core'],
  ['blob7 AS c_kind', 'd1'],
  ['blob10 AS c_ref', 'd2'],
  ['blob11 AS c_country', 'd3'],
  ['blob14 AS c_label', 'd4'],
];

function familyOf(query: string): Family {
  return FAMILY_MARKERS.find(([marker]) => query.includes(marker))?.[1] ?? 'd5';
}

function answer(events: ReadonlyArray<Event>, query: string): Array<Record<string, unknown>> {
  const family = familyOf(query);
  const from = analyticsDate(quotedAfter(query, "timestamp >= toDateTime('"));
  const to = analyticsDate(quotedAfter(query, "timestamp < toDateTime('"));
  const lo = quotedAfter(query, "blob1 >= '");
  const hi = quotedAfter(query, "blob1 < '");
  const only = projectFilter(query);
  const grain = query.includes(', 3600) * 3600') ? 3600 : 300;
  const selected = events.filter(
    (event) =>
      event.at >= from &&
      event.at < to &&
      !event.preview &&
      (lo === null || event.project >= lo) &&
      (hi === null || event.project < hi) &&
      (only === null || only.has(event.project)),
  );
  const where: Record<Family, (event: Event) => boolean> = {
    core: () => true,
    d1: (event) => Boolean(event.view) && !isBot(event),
    d2: (event) => Boolean(event.view) && !isBot(event),
    d3: () => true,
    d4: isBot,
    d5: (event) => {
      const status = event.status ?? '200';
      return (
        status.startsWith('4') ||
        status.startsWith('5') ||
        ['ssr', 'isr', 'api'].includes(event.type ?? 'ssr')
      );
    },
  };
  const key: Record<Family, (event: Event) => Record<string, unknown>> = {
    core: (event) => ({
      c_bucket: String(Math.floor(event.at / 1000 / grain) * grain),
      c_type: event.type ?? 'ssr',
      c_deploy: '',
    }),
    d1: (event) => ({
      c_host: event.host ?? 'example.com',
      c_path: event.path ?? '/',
      c_kind: event.kind ?? 'document',
    }),
    d2: (event) => ({
      c_host: event.host ?? 'example.com',
      c_ref: event.ref ?? '',
      c_path: event.path ?? '/',
    }),
    d3: (event) => ({
      c_host: event.host ?? 'example.com',
      c_country: event.country ?? 'US',
      c_device: 'desktop',
      c_browser: 'Chrome',
      c_bot: isBot(event) ? 1 : 0,
    }),
    d4: (event) => ({
      c_host: event.host ?? 'example.com',
      c_label: event.label ?? '',
      c_group: event.group ?? '',
      c_path: event.path ?? '/',
      c_class: event.cls ?? 1,
      c_sc: (event.status ?? '200').slice(0, 1),
    }),
    d5: (event) => ({
      c_path: event.path ?? '/',
      c_type: event.type ?? 'ssr',
      c_status: event.status ?? '200',
      c_bot: isBot(event) ? 1 : 0,
    }),
  };
  const groups = new Map<string, Array<Event>>();
  for (const event of selected.filter(where[family])) {
    const id = JSON.stringify([event.project, key[family](event)]);
    groups.set(id, [...(groups.get(id) ?? []), event]);
  }
  return [...groups.entries()].map(([id, group]) => {
    const [projectId, cells] = JSON.parse(id) as [string, Record<string, unknown>];
    const latencies = group.map((event) => event.latency ?? 10);
    const last = Math.max(...group.map((event) => Math.floor(event.at / 1000)));
    const row: Record<string, unknown> = { c_project: projectId, ...cells };
    switch (family) {
      case 'core':
        Object.assign(row, {
          m_req: group.length,
          m_views: sum(group, views),
          m_bytes: sum(group, (event) => event.bytes ?? 0),
          m_p50: latencies.sort((a, b) => a - b)[Math.floor((latencies.length - 1) / 2)],
          m_p95: latencies[Math.floor((latencies.length - 1) * 0.95)],
        });
        INSIGHT_LATENCY_BOUNDS_MS.forEach((bound, index) => {
          row[`h${index + 1}`] = latencies.filter((latency) => latency < bound).length;
        });
        break;
      case 'd1':
      case 'd2':
        Object.assign(row, {
          m_views: sum(group, views),
          m_visits: sum(group, (event) => (event.visit ? 1 : 0)),
        });
        break;
      case 'd3':
        Object.assign(row, { m_req: group.length, m_views: sum(group, views) });
        break;
      case 'd4':
        Object.assign(row, {
          m_req: group.length,
          m_views: sum(group, views),
          m_bytes: sum(group, (event) => event.bytes ?? 0),
          m_last: last,
        });
        break;
      case 'd5':
        Object.assign(row, { m_req: group.length, m_last: last });
        D5_LATENCY_BOUNDS_MS.forEach((bound, index) => {
          row[`h${index + 1}`] = latencies.filter((latency) => latency < bound).length;
        });
        break;
    }
    return row;
  });
}

type Fake = { events: Array<Event>; queries: Array<string> };

function fakeAnalytics(options: { abr?: string } = {}): Fake {
  const fake: Fake = { events: [], queries: [] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.endsWith('/analytics_engine/sql')) {
      throw new Error(`unexpected fetch ${url}`);
    }
    const query = String(init?.body);
    fake.queries.push(query);
    return Response.json(
      { data: answer(fake.events, query) },
      {
        headers: { ratelimit: '"default";r=1199;t=1', 'x-abr-multiplier': options.abr ?? '1' },
      },
    );
  });
  return fake;
}

const countFamily = (fake: Fake, family: Family) =>
  fake.queries.filter((query) => familyOf(query) === family).length;

// ---------------------------------------------------------------------------
// The Durable Object with in-memory storage.
// ---------------------------------------------------------------------------

type Harness = {
  scheduler: InsightsScheduler;
  storage: Map<string, unknown>;
  bindings: Record<string, unknown>;
  state: () => InsightsState;
};

/** One shard whose launch backfill is done unless `backfill` is set. */
function stateFor(options: { dailyThrough?: number | null; shards?: Array<ShardRange> } = {}) {
  const state = emptyInsightsState();
  state.shards = (options.shards ?? [{ lo: null, hi: null }]).map((range) => ({
    ...newShard(range),
    dailyThrough: options.dailyThrough === undefined ? TODAY : options.dailyThrough,
  }));
  return state;
}

function harness(
  options: { state?: InsightsState; capacity?: unknown; bindings?: Record<string, unknown> } = {},
): Harness {
  const storage = new Map<string, unknown>();
  storage.set('insights:state', options.state ?? stateFor());
  if (options.capacity) {
    storage.set('insights:capacity', options.capacity);
  }
  let alarm: number | null = null;
  const budget = readBudgetNamespace();
  const bindings: Record<string, unknown> = {
    ...env,
    SANDBOX_CONCURRENCY_COUNTER: budget.namespace,
    ...options.bindings,
  };
  const ctx = {
    storage: {
      get: async <T>(key: string) => structuredClone(storage.get(key)) as T | undefined,
      put: async (key: string, value: unknown) => {
        storage.set(key, structuredClone(value));
      },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        alarm = at;
      },
    },
  };
  return {
    scheduler: new InsightsScheduler(ctx as unknown as DurableObjectState, bindings as never),
    storage,
    bindings,
    state: () => storage.get('insights:state') as InsightsState,
  };
}

async function tickAt(h: Harness, at: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
  await h.scheduler.alarm();
}

function namespaceOf(h: Harness) {
  return {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => h.scheduler.fetch(new Request(url, init)),
    }),
  };
}

async function dimsRow(projectId: string, grain: '1h' | '1d', bucket: number, dim: string) {
  const [row] = await env.db
    .select()
    .from(insightDims)
    .where(
      and(
        eq(insightDims.project_id, projectId),
        eq(insightDims.grain, grain),
        sql`${insightDims.bucket_start} = ${new Date(bucket).toISOString()}::timestamptz`,
        eq(insightDims.dim, dim as 'pages'),
      ),
    );
  return row;
}

type StoredSetShape = { rows: Array<Array<string | number>>; floor: number; complete: boolean };
const setOf = (row: { entries: unknown } | undefined, name: string) =>
  (row?.entries as Record<string, StoredSetShape> | undefined)?.[name];

/** The exact per-path view counts of a project from the events, highest first. */
function topPages(events: ReadonlyArray<Event>, projectId: string, from: number, to: number) {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (
      event.project === projectId &&
      event.at >= from &&
      event.at < to &&
      event.view &&
      !event.group &&
      !event.preview
    ) {
      counts.set(event.path ?? '/', (counts.get(event.path ?? '/') ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort(
    (left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1),
  );
}

function coreRow(projectId: string, bucketStart: number, requests: number): CoreRow {
  const measures = Object.fromEntries(
    [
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
    ].map((name) => [name, 0]),
  ) as CoreRow['measures'];
  const bins = Array.from({ length: INSIGHT_LATENCY_BOUNDS_MS.length + 1 }, () => 0);
  bins[3] = requests;
  return {
    projectId,
    bucketStart,
    type: 'ssr',
    deployId: 'v1',
    measures: { ...measures, requests, views: requests },
    p50: 12,
    p95: 40,
    bins,
  };
}

// ---------------------------------------------------------------------------

describe('hourly bundle', () => {
  it('writes exact 1h lists that match a per-project top-N of the same hour', async () => {
    const big = await project();
    const small = await project();
    const fake = fakeAnalytics();
    const start = HOUR - HOUR_MS;
    // 120 pages with distinct counts (1..120 views) on the closed hour 09:00-10:00.
    for (let page = 1; page <= 120; page++) {
      for (let view = 0; view < page; view++) {
        fake.events.push({
          project: big.id,
          at: start + ((page * 7 + view) % 3600) * 1000,
          path: `/p${page}`,
          type: 'static',
          view: true,
          visit: view === 0,
        });
      }
    }
    fake.events.push(
      {
        project: big.id,
        at: start + 60_000,
        path: '/p1',
        view: true,
        ref: 'chatgpt.com',
        visit: true,
      },
      {
        project: big.id,
        at: start + 61_000,
        path: '/llms.txt',
        label: 'GPTBot',
        group: 'ai',
        cls: 3,
        bytes: 900,
      },
      { project: big.id, at: start + 62_000, path: '/missing', status: '404', type: 'ssr' },
      {
        project: big.id,
        at: start + 63_000,
        path: '/boom',
        status: '500',
        type: 'api',
        latency: 700,
      },
      { project: big.id, at: start + 64_000, path: '/preview-only', view: true, preview: true },
      { project: small.id, at: start + 65_000, path: '/', view: true, visit: true, country: 'DE' },
    );
    const h = harness();
    await tickAt(h, HOUR + 2 * MINUTE_MS);

    expect(h.state().lastTick).toMatchObject({
      dims: { ok: 5, failed: 0 },
      settle: { ok: 1, failed: 0 },
    });
    expect(h.state().shards[0].dimsThrough).toBe(HOUR);
    for (const family of ['d1', 'd2', 'd3', 'd4', 'd5'] as const) {
      expect(countFamily(fake, family)).toBeGreaterThanOrEqual(1);
    }

    const pagesRow = await dimsRow(big.id, '1h', start, 'pages');
    expect(pagesRow).toMatchObject({ source: 'hourly', provisional: false, complete: false });
    const pages = setOf(pagesRow, 'pages')!;
    const expected = topPages(fake.events, big.id, start, HOUR);
    expect(pages.rows.map((row) => [row[1], row[3]])).toEqual(expected.slice(0, 100));
    // 20 pages left out, ranked 21..1 (/p1 has one extra view from chatgpt.com).
    const dropped = expected.slice(100);
    expect(pages.floor).toBe(dropped[0][1]);
    expect((pagesRow.other as Record<string, Array<number>>).pages[0]).toBe(
      dropped.reduce((total, [, count]) => total + count, 0),
    );
    expect(pages.rows.some((row) => row[1] === '/preview-only')).toBe(false);
    expect((pagesRow.host_totals as Record<string, Array<number>>)['example.com'][0]).toBe(
      expected.reduce((total, [, count]) => total + count, 0),
    );

    const sources = await dimsRow(big.id, '1h', start, 'sources');
    expect(setOf(sources, 'referrers')!.rows).toContainEqual(['example.com', 'chatgpt.com', 1, 1]);
    const bots = await dimsRow(big.id, '1h', start, 'bots');
    expect(setOf(bots, 'crawlers')!.rows).toEqual([
      ['example.com', 'GPTBot', 'ai', 3, '2', 1, 0, 900, Math.floor((start + 61_000) / 1000)],
    ]);
    expect(setOf(bots, 'agent_files')!.rows[0].slice(0, 5)).toEqual([
      'example.com',
      'GPTBot',
      '/llms.txt',
      3,
      '2',
    ]);
    const paths = await dimsRow(big.id, '1h', start, 'paths');
    expect(setOf(paths, 'failing_paths')!.rows.map((row) => [row[0], row[2]])).toEqual([
      ['/boom', '500'],
      ['/missing', '404'],
    ]);
    const slow = setOf(paths, 'slow_paths')!.rows.find((row) => row[0] === '/boom')!;
    // 700 ms lands in the [500, 1000) bin: the 5th of 8.
    expect(slow.slice(2, 11)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0]);

    const smallPages = await dimsRow(small.id, '1h', start, 'pages');
    expect(setOf(smallPages, 'pages')).toEqual({
      rows: [['example.com', '/', 'document', 1, 1]],
      floor: 0,
      complete: true,
    });
    const audience = await dimsRow(small.id, '1h', start, 'audience');
    expect(setOf(audience, 'audience')!.rows).toEqual([
      ['example.com', 'DE', 'desktop', 'Chrome', 0, 1, 1],
    ]);
  });

  it('re-sending an unchanged hour writes no tuple, and a provisional row never replaces an exact one', async () => {
    const { id } = await project();
    const rows = [{ projectId: id, key: ['example.com', '/a', 'document'], measures: [3, 1] }];
    const exact = buildDims('d1', rows, { scale: 'hourly', minimal: false });
    const write = {
      grain: '1h' as const,
      bucketStart: HOUR,
      provisional: false,
      source: 'hourly' as const,
    };
    expect(await writeDimsRecords(env.db, write, exact.values())).toBe(1);
    const xmin = async () =>
      (await env.db.execute<{ xmin: string }>(sql`SELECT xmin::text AS xmin FROM insight_dims`))
        .rows[0]?.xmin;
    const before = await xmin();
    expect(await writeDimsRecords(env.db, write, exact.values())).toBe(0);
    expect(await xmin()).toBe(before);
    const partial = buildDims('d1', [{ ...rows[0], measures: [1, 1] }], {
      scale: 'hourly',
      minimal: false,
    });
    expect(await writeDimsRecords(env.db, { ...write, provisional: true }, partial.values())).toBe(
      0,
    );
    expect(setOf(await dimsRow(id, '1h', HOUR, 'pages'), 'pages')!.rows[0][3]).toBe(3);
    // No records: no query.
    const { queries } = await captureQueries(env.db, () =>
      writeDimsRecords(env.db, write, new Map<string, DimsRecord>().values()),
    );
    expect(queries).toEqual([]);
  });
});

describe('daily job', () => {
  it('compacts 1h core into 1d, writes exact 1d lists, builds 30d/90d lists and prunes', async () => {
    const { id } = await project();
    const other = await project();
    const fake = fakeAnalytics();
    const yesterday = TODAY - DAY_MS;
    await writeCoreRows(env.db, '1h', [
      coreRow(id, yesterday + 3 * HOUR_MS, 5),
      coreRow(id, yesterday + 20 * HOUR_MS, 7),
    ]);
    // Expired rows of every grain, and rows just inside retention.
    const midnight = TODAY + 12 * MINUTE_MS;
    await writeCoreRows(env.db, '5m', [
      coreRow(other.id, midnight - 27 * HOUR_MS, 1),
      coreRow(other.id, midnight - 25 * HOUR_MS, 1),
    ]);
    await writeCoreRows(env.db, '1h', [coreRow(other.id, midnight - 9 * DAY_MS, 1)]);
    await writeCoreRows(env.db, '1d', [
      coreRow(other.id, TODAY - 92 * DAY_MS, 1),
      coreRow(other.id, TODAY - 90 * DAY_MS, 1),
    ]);
    const oldHour = buildDims(
      'd1',
      [{ projectId: other.id, key: ['h', '/', 'document'], measures: [1, 0] }],
      { scale: 'hourly', minimal: false },
    );
    await writeDimsRecords(
      env.db,
      {
        grain: '1h',
        bucketStart: midnight - 26 * HOUR_MS - (midnight % HOUR_MS),
        provisional: false,
        source: 'hourly',
      },
      oldHour.values(),
    );
    // Yesterday's long tail: 600 pages with one view each, and one busy page.
    for (let page = 0; page < 600; page++) {
      fake.events.push({
        project: id,
        at: yesterday + page * 60_000,
        path: `/tail/${page}`,
        view: true,
      });
    }
    for (let view = 0; view < 50; view++) {
      fake.events.push({
        project: id,
        at: yesterday + view * 1000,
        path: '/',
        view: true,
        visit: true,
      });
    }
    const h = harness({ state: stateFor({ dailyThrough: yesterday }) });
    await tickAt(h, midnight);

    expect(h.state().lastTick).toMatchObject({ daily: { ok: 5, failed: 0 } });
    expect(h.state().shards[0].dailyThrough).toBe(TODAY);
    // Postgres: 24 × 1h → 1d (quantiles cannot be added; bins can).
    const [daily] = await env.db
      .select()
      .from(insightCore)
      .where(and(eq(insightCore.project_id, id), eq(insightCore.grain, '1d')));
    expect(daily).toMatchObject({
      requests: 12,
      views: 12,
      p50_ms: null,
      p95_ms: null,
      deploy_id: 'v1',
    });
    expect(daily.latency_bins[3]).toBe(12);
    expect(daily.latency_bins.reduce((total, count) => total + count, 0)).toBe(12);

    // 1d pages: daily K is 500, so the exact top 500 of the day, with the rest in other.
    const pagesRow = await dimsRow(id, '1d', yesterday, 'pages');
    expect(pagesRow).toMatchObject({ source: 'daily_pass', provisional: false, complete: false });
    const pages = setOf(pagesRow, 'pages')!;
    const expected = topPages(fake.events, id, yesterday, TODAY);
    expect(pages.rows.map((row) => [row[1], row[3]])).toEqual(expected.slice(0, 500));
    expect(pages.floor).toBe(1);
    expect((pagesRow.other as Record<string, Array<number>>).pages[0]).toBe(101);

    // 30d and 90d lists from the 1d rows.
    const lists = await env.db.select().from(insightLists).where(eq(insightLists.project_id, id));
    expect(lists).toHaveLength(18);
    const pages30 = lists.find((row) => row.list === 'pages' && row.range === '30d')!;
    expect(pages30).toMatchObject({ tier: '1d', estimated: true });
    expect(new Date(pages30.data_through).getTime()).toBe(TODAY);
    expect((pages30.body as { rows: Array<unknown> }).rows).toHaveLength(500);
    expect(h.state().lists).toEqual([]);
    // Unchanged bodies are not written again.
    const again = await rebuildProjectLists(env.db, {
      range: { lo: null, hi: null },
      dayEnd: TODAY,
      after: null,
      limit: 25,
      minimal: false,
      tier: '1d',
    });
    expect(again).toMatchObject({ projects: 1, written: 0 });

    // Prune: each grain keeps its retention.
    expect(h.state().pruneDay).toBe(TODAY);
    const left = await env.db
      .select({ grain: insightCore.grain, bucket: insightCore.bucket_start })
      .from(insightCore)
      .where(eq(insightCore.project_id, other.id))
      .orderBy(insightCore.grain, insightCore.bucket_start);
    expect(left.map((row) => row.grain)).toEqual(['1d', '5m']);
    expect(
      await dimsRow(other.id, '1h', midnight - 26 * HOUR_MS - (midnight % HOUR_MS), 'pages'),
    ).toBeUndefined();
  });

  it('strips stored path lists in minimal mode and the read path hides them', async () => {
    const { id } = await project();
    fakeAnalytics();
    const yesterday = TODAY - DAY_MS;
    const write = {
      grain: '1d' as const,
      bucketStart: yesterday - DAY_MS,
      provisional: false,
      source: 'daily_pass' as const,
    };
    await writeDimsRecords(
      env.db,
      write,
      buildDims('d1', [{ projectId: id, key: ['h', '/secret', 'document'], measures: [2, 1] }], {
        scale: 'daily',
        minimal: false,
      }).values(),
    );
    await writeDimsRecords(
      env.db,
      write,
      buildDims(
        'd4',
        [
          {
            projectId: id,
            key: ['h', 'GPTBot', 'ai', '/secret.md', 2, '2'],
            measures: [1, 0, 5, 9],
          },
        ],
        { scale: 'daily', minimal: false },
      ).values(),
    );
    await rebuildProjectLists(env.db, {
      range: { lo: null, hi: null },
      dayEnd: TODAY - DAY_MS,
      after: null,
      limit: 25,
      minimal: false,
      tier: '1d',
    });
    expect(
      (await env.db.select().from(insightLists)).some((row) => row.list === 'agent_files'),
    ).toBe(true);

    const h = harness({
      state: stateFor({ dailyThrough: yesterday }),
      bindings: { PLATFORM_RUNTIME_LOGS: 'minimal' },
    });
    await tickAt(h, TODAY + 12 * MINUTE_MS);

    expect(setOf(await dimsRow(id, '1d', yesterday - DAY_MS, 'pages'), 'pages')).toBeUndefined();
    const bots = await dimsRow(id, '1d', yesterday - DAY_MS, 'bots');
    expect(Object.keys(bots.entries as object)).toEqual(['crawlers']);
    const listNames = (await env.db.select().from(insightLists)).map((row) => row.list);
    expect(listNames).not.toContain('agent_files');
    expect(listNames).not.toContain('pages');
    expect(listNames).toContain('crawlers');
    const read = await readInsightList(env.db, {
      projectId: id,
      list: 'pages',
      range: '7d',
      now: HOUR,
      minimal: true,
    });
    expect(read).toMatchObject({ hidden: true, body: { rows: [] } });
  });
});

describe('launch backfill and the 7d long tail', () => {
  it("backfills 90 days in the catch-up lane, and a docs site's single-hit crawler reads reach the 7d list", async () => {
    const { id } = await project();
    const fake = fakeAnalytics();
    // 6 closed days with 500 different .md files read once by a crawler each day.
    for (let day = 1; day <= 6; day++) {
      for (let file = 0; file < 500; file++) {
        fake.events.push({
          project: id,
          at: TODAY - day * DAY_MS + file * 100_000,
          host: 'docs.example.com',
          path: `/d${day}/f${file}.md`,
          label: 'GPTBot',
          group: 'ai',
          cls: 2,
        });
      }
    }
    // Today: two more reads in the closed hour.
    fake.events.push(
      {
        project: id,
        at: HOUR - 30 * MINUTE_MS,
        host: 'docs.example.com',
        path: '/today/a.md',
        label: 'ClaudeBot',
        group: 'ai',
        cls: 2,
      },
      {
        project: id,
        at: HOUR - 20 * MINUTE_MS,
        host: 'docs.example.com',
        path: '/today/b.md',
        label: 'ClaudeBot',
        group: 'ai',
        cls: 2,
      },
    );
    const h = harness({ state: stateFor({ dailyThrough: null }) });
    let at = HOUR + 2 * MINUTE_MS;
    await tickAt(h, at);
    let shard = h.state().shards[0];
    expect(shard.dailyThrough).toBe(TODAY);
    // Today's hours before the first bundle go first: they leave the 24 h horizon soonest.
    expect(shard.missingSettle).toEqual([]);
    expect(shard.missingDays).toEqual([[TODAY - 90 * DAY_MS, TODAY]]);
    while (h.state().shards[0].missingDims.length > 0) {
      at += 5 * MINUTE_MS;
      await tickAt(h, at);
    }
    // Then three backfilled days of 6 calls per tick inside the 20-call lane.
    const before = h.state().shards[0].missingDays[0][1];
    at += 5 * MINUTE_MS;
    await tickAt(h, at);
    expect(h.state().lastTick?.catchUp).toEqual({ ok: 18, failed: 0 });
    expect(h.state().shards[0].missingDays[0][1]).toBe(before - 3 * DAY_MS);
    while (h.state().shards[0].missingDays[0][1] > TODAY - 6 * DAY_MS) {
      at += 5 * MINUTE_MS;
      await tickAt(h, at);
    }
    shard = h.state().shards[0];
    expect(shard.missingDays[0][0]).toBe(TODAY - 90 * DAY_MS);
    // The backfill's CORE wrote 1d rows (and 1h rows inside the 8-day retention).
    const days = await env.db
      .select({ bucket: insightCore.bucket_start, requests: insightCore.requests })
      .from(insightCore)
      .where(and(eq(insightCore.project_id, id), eq(insightCore.grain, '1d')));
    expect(days).toHaveLength(6);
    expect(days.every((row) => row.requests === 500)).toBe(true);

    const result = await readInsightList(env.db, {
      projectId: id,
      list: 'agent_files',
      range: '7d',
      now: at,
      host: 'docs.example.com',
      minimal: false,
      limit: { kind: 'all' },
    });
    expect(result.body.rows).toHaveLength(3002);
    expect(result.body.complete).toBe(true);
    expect(result.body.rows.some((row) => row[2] === '/d6/f499.md')).toBe(true);
    expect(result.body.rows.some((row) => row[2] === '/today/b.md')).toBe(true);
    expect(result).toMatchObject({ source: 'merged', hostFiltered: true, hidden: false });

    // 30d before the first daily build: the same merge over 1d rows.
    const month = await readInsightList(env.db, {
      projectId: id,
      list: 'crawlers',
      range: '30d',
      now: HOUR,
      minimal: false,
    });
    expect(month.source).toBe('merged');
    expect(month.body.rows).toEqual([
      ['docs.example.com', 'GPTBot', 'ai', 2, '2', 3000, 0, 0, expect.any(Number)],
    ]);
  });
});

describe('new projects and deploy boosts', () => {
  it('a new project gets provisional lists on the next 15-minute boundary', async () => {
    const { id } = await project();
    const fake = fakeAnalytics();
    for (let minute = 1; minute < 13; minute++) {
      fake.events.push({
        project: id,
        at: HOUR + minute * MINUTE_MS,
        path: `/m${minute % 3}`,
        view: true,
        visit: minute === 1,
        ref: minute === 1 ? 'news.example.com' : '',
      });
    }
    const h = harness();
    await tickAt(h, HOUR + 17 * MINUTE_MS);
    expect(h.state().newProjects).toEqual([{ id, firstSeen: HOUR }]);
    expect(h.state().lastTick?.newProjects).toEqual({ ok: 4, failed: 0 });
    const inList = fake.queries.filter((query) => query.includes(`AND blob1 = '${id}'`));
    expect(inList.map(familyOf).sort()).toEqual(['d1', 'd2', 'd3', 'd4']);
    const pages = await dimsRow(id, '1h', HOUR, 'pages');
    expect(pages).toMatchObject({ provisional: true });
    expect(setOf(pages, 'pages')!.rows.map((row) => [row[1], row[3]])).toEqual([
      // Equal views; /m1 has the visit.
      ['/m1', 4],
      ['/m0', 4],
      ['/m2', 4],
    ]);
    expect(setOf(await dimsRow(id, '1h', HOUR, 'sources'), 'referrers')!.rows).toContainEqual([
      'example.com',
      'news.example.com',
      1,
      1,
    ]);
    // Two hours later the project is no longer new.
    await tickAt(h, HOUR + 2 * HOUR_MS + 17 * MINUTE_MS);
    expect(h.state().newProjects).toEqual([]);
  });

  it('boosts a paid project after a deploy: D5 for that project every 15 minutes, 2 per owner per hour', async () => {
    const paid = await project('pro');
    const free = await project('free');
    const fake = fakeAnalytics();
    const h = harness();
    // Older history, so the new-project pass stays out of this test.
    await writeCoreRows(env.db, '1d', [
      coreRow(paid.id, TODAY - 3 * DAY_MS, 1),
      coreRow(free.id, TODAY - 3 * DAY_MS, 1),
    ]);
    const bindings = { ...h.bindings, INSIGHTS_SCHEDULER: namespaceOf(h) } as never;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HOUR + 11 * MINUTE_MS);
    expect(await requestInsightsDeployBoost(bindings, env.db, free.id)).toBeNull();
    expect(await requestInsightsDeployBoost(bindings, env.db, paid.id)).toEqual({ ok: true });
    expect(await requestInsightsDeployBoost(bindings, env.db, paid.id)).toEqual({ ok: true });
    expect(await requestInsightsDeployBoost(bindings, env.db, paid.id)).toEqual({
      ok: false,
      reason: 'owner_limit',
    });
    // Admitted boosts wait in their own queue until the next tick takes them.
    const status = await h.scheduler.fetch(new Request('https://insights-scheduler/status'));
    expect(await status.json()).toMatchObject({ boosts: 1 });
    // Self-hosted installs boost every plan.
    expect(
      await requestInsightsDeployBoost(
        {
          ...h.bindings,
          INSIGHTS_SCHEDULER: namespaceOf(h),
          PLATFORM_INSTALLATION_ID: 'i',
        } as never,
        env.db,
        free.id,
      ),
    ).toEqual({ ok: true });

    fake.events.push({
      project: paid.id,
      at: HOUR + 5 * MINUTE_MS,
      path: '/api/x',
      type: 'api',
      status: '500',
      latency: 80,
    });
    await tickAt(h, HOUR + 12 * MINUTE_MS);
    const boosted = fake.queries.filter((query) => query.includes(`AND blob1 = '${paid.id}'`));
    expect(boosted.map(familyOf)).toEqual(['d5']);
    expect(h.state().lastTick?.boost).toEqual({ ok: 2, failed: 0 });
    const paths = await dimsRow(paid.id, '1h', HOUR, 'paths');
    expect(paths).toMatchObject({ provisional: true });
    expect(setOf(paths, 'failing_paths')!.rows.map((row) => [row[0], row[2]])).toEqual([
      ['/api/x', '500'],
    ]);
    // The next tick is within 15 minutes of the last boost run: no call.
    fake.queries.length = 0;
    await tickAt(h, HOUR + 17 * MINUTE_MS);
    expect(fake.queries.filter((query) => query.includes(`AND blob1 = '${paid.id}'`))).toEqual([]);
    await tickAt(h, HOUR + 27 * MINUTE_MS);
    expect(fake.queries.filter((query) => query.includes(`AND blob1 = '${paid.id}'`))).toHaveLength(
      1,
    );
  });
});

describe('launch day, boosts during a tick, sampling splits', () => {
  it('a mid-day launch reads the hours of today before its first bundle, so the day row adds up', async () => {
    const { id } = await project();
    const fake = fakeAnalytics();
    for (const at of [
      TODAY + 3 * HOUR_MS + 10 * MINUTE_MS,
      TODAY + 9 * HOUR_MS + 20 * MINUTE_MS,
      // The closed hour at launch: the first bundle settles it.
      TODAY + 13 * HOUR_MS + 30 * MINUTE_MS,
    ]) {
      fake.events.push({ project: id, at, path: '/', view: true });
    }
    const h = harness({ state: stateFor({ dailyThrough: null }) });
    let at = TODAY + 14 * HOUR_MS + 17 * MINUTE_MS;
    await tickAt(h, at);
    for (let tick = 0; tick < 10; tick++) {
      const shard = h.state().shards[0];
      if (shard.missingSettle.length === 0 && shard.missingDims.length === 0) {
        break;
      }
      at += 5 * MINUTE_MS;
      await tickAt(h, at);
    }
    expect(h.state().shards[0]).toMatchObject({ missingSettle: [], missingDims: [] });
    // Hourly lists of the early hours exist too (the 24h and 7d lists read them).
    expect(setOf(await dimsRow(id, '1h', TODAY + 3 * HOUR_MS, 'pages'), 'pages')?.rows).toEqual([
      ['example.com', '/', 'document', 1, 0],
    ]);

    // The daily pass in hour 0 compacts the day's 1h rows into its 1d row.
    await tickAt(h, TODAY + DAY_MS + 12 * MINUTE_MS);
    const day = await env.db
      .select({ requests: insightCore.requests })
      .from(insightCore)
      .where(
        and(
          eq(insightCore.project_id, id),
          eq(insightCore.grain, '1d'),
          sql`${insightCore.bucket_start} = ${new Date(TODAY).toISOString()}::timestamptz`,
        ),
      );
    expect(day.reduce((total, row) => total + row.requests, 0)).toBe(3);
  });

  it('keeps a deploy boost admitted while a tick waits on Analytics Engine', async () => {
    const paid = await project('pro');
    // Older history, so the new-project pass stays out of this test.
    await writeCoreRows(env.db, '1d', [coreRow(paid.id, TODAY - 3 * DAY_MS, 1)]);
    const fake = fakeAnalytics();
    const spy = vi.mocked(globalThis.fetch);
    const answer = spy.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    spy.mockImplementation(async (input, init) => {
      reached();
      await gate;
      return answer(input, init);
    });
    const h = harness();
    const bindings = { ...h.bindings, INSIGHTS_SCHEDULER: namespaceOf(h) } as never;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HOUR + 12 * MINUTE_MS);

    const tick = h.scheduler.alarm();
    await waiting;
    expect(await requestInsightsDeployBoost(bindings, env.db, paid.id)).toEqual({ ok: true });
    release();
    await tick;

    fake.queries.length = 0;
    await tickAt(h, HOUR + 17 * MINUTE_MS);
    expect(h.state().boosts.map((boost) => boost.projectId)).toEqual([paid.id]);
    expect(h.state().boostLog.map(([owner]) => owner)).toEqual([paid.owner]);
    expect(h.state().lastTick?.boost).toEqual({ ok: 1, failed: 0 });
    expect(fake.queries.filter((query) => query.includes(`AND blob1 = '${paid.id}'`))).toHaveLength(
      1,
    );
    expect(h.storage.get('insights:boost-queue')).toEqual([]);
  });

  it('splits a shard on read-time sampling only when its answer holds more than one project', async () => {
    const one = await project();
    const fake = fakeAnalytics({ abr: '4' });
    fake.events.push({ project: one.id, at: HOUR + 3 * MINUTE_MS });
    const h = harness();
    // One busy project is sampled however small its shard: no split.
    await tickAt(h, HOUR + 7 * MINUTE_MS);
    expect(h.state().lastTick?.core).toEqual({ ok: 1, failed: 0 });
    expect(h.state().shards).toHaveLength(1);

    const two = await project();
    fake.events.push({ project: two.id, at: HOUR + 8 * MINUTE_MS });
    await tickAt(h, HOUR + 12 * MINUTE_MS);
    expect(h.state().lastTick?.splits).toBeGreaterThan(0);
    expect(h.state().shards.length).toBeGreaterThan(1);
  });
});

describe('degrade ladder', () => {
  it('walks the ladder on the planned peak and stops the provisional pass', async () => {
    const fake = fakeAnalytics();
    // One shard: peak 8 (CORE 2 + bundle 6). Dropping the D5 pass (step 1) does
    // not lower it; CORE at 15m (step 2) does.
    const h = harness({ capacity: { insightsSoftCap: 7 } });
    await tickAt(h, HOUR + 37 * MINUTE_MS);
    expect(h.state().lastTick).toMatchObject({
      degradeStep: 2,
      plannedPeak: 7,
      tiers: { core: '15m', d1d4: '1h', d5: '1h', bundleSlots: 10 },
      core: { ok: 0, failed: 0 },
      provisional: { ok: 0, failed: 0 },
    });
    expect(h.state().degradeStep).toBe(2);
    // :35 is not a 15-minute boundary, and D5 is hourly now: nothing to read.
    expect(fake.queries).toEqual([]);
    // With room, the same tick runs the provisional D5 pass for :00-:30.
    const roomy = harness();
    fake.queries.length = 0;
    await tickAt(roomy, HOUR + 37 * MINUTE_MS);
    expect(roomy.state().lastTick).toMatchObject({
      degradeStep: 0,
      provisional: { ok: 1, failed: 0 },
    });
    expect(fake.queries.find((query) => familyOf(query) === 'd5')).toContain(
      "timestamp >= toDateTime('2026-12-14 10:00:00') AND timestamp < toDateTime('2026-12-14 10:30:00')",
    );
  });
});

describe('read path', () => {
  it('merges hourly rows for 24h, serves a prebuilt 30d list, and caches for 60 s', async () => {
    const { id } = await project();
    const hourly = (path: string, count: number, provisional = false, bucket = HOUR - HOUR_MS) =>
      writeDimsRecords(
        env.db,
        { grain: '1h', bucketStart: bucket, provisional, source: 'hourly' },
        buildDims(
          'd1',
          [{ projectId: id, key: ['example.com', path, 'document'], measures: [count, 0] }],
          { scale: 'hourly', minimal: false },
        ).values(),
      );
    await hourly('/a', 3, false, HOUR - 2 * HOUR_MS);
    await hourly('/a', 2, false, HOUR - HOUR_MS);
    await hourly('/b', 4, true, HOUR);
    // Older than 24 h: not part of the 24h list.
    await hourly('/old', 9, false, HOUR - 30 * HOUR_MS);
    const now = HOUR + 10 * MINUTE_MS;
    const day = await readInsightList(env.db, {
      projectId: id,
      list: 'pages',
      range: '24h',
      now,
      minimal: false,
    });
    expect(day.body.rows.map((row) => [row[1], row[3]])).toEqual([
      ['/a', 5],
      ['/b', 4],
    ]);
    expect(day).toMatchObject({
      provisional: true,
      source: 'merged',
      body: { complete: true, buckets: 3 },
    });

    // Cached: a new row within 60 s is not seen, after 60 s it is.
    await hourly('/c', 50, false, HOUR - 3 * HOUR_MS);
    expect(
      (
        await readInsightList(env.db, {
          projectId: id,
          list: 'pages',
          range: '24h',
          now: now + 30_000,
          minimal: false,
        })
      ).body.rows,
    ).toHaveLength(2);
    expect(
      (
        await readInsightList(env.db, {
          projectId: id,
          list: 'pages',
          range: '24h',
          now: now + 61_000,
          minimal: false,
        })
      ).body.rows,
    ).toHaveLength(3);

    await writeDimsRecords(
      env.db,
      { grain: '1d', bucketStart: TODAY - 2 * DAY_MS, provisional: false, source: 'daily_pass' },
      buildDims(
        'd1',
        [{ projectId: id, key: ['docs.example.com', '/guide', 'document'], measures: [7, 2] }],
        { scale: 'daily', minimal: false },
      ).values(),
    );
    await rebuildProjectLists(env.db, {
      range: { lo: null, hi: null },
      dayEnd: TODAY,
      after: null,
      limit: 25,
      minimal: false,
      tier: '1d',
    });
    const month = await readInsightList(env.db, {
      projectId: id,
      list: 'pages',
      range: '30d',
      now,
      minimal: false,
      host: 'docs.example.com',
    });
    expect(month).toMatchObject({ source: 'prebuilt', hostFiltered: true, dataThrough: TODAY });
    expect(month.body.rows).toEqual([['docs.example.com', '/guide', 'document', 7, 2]]);
    expect(month.body.other).toBeNull();
  });
});
