import { describe, expect, it } from 'vite-plus/test';
import { defaultInsightsCapacity } from '../../src/analytics/insights/capacity.ts';
import {
  D5_LATENCY_BOUNDS_MS,
  buildDimsQuery,
  parseDimsRows,
} from '../../src/analytics/insights/dims-query.ts';
import type { DimsRow } from '../../src/analytics/insights/dims-query.ts';
import {
  LIST_SPECS,
  buildDims,
  finishFold,
  fitListBody,
  foldListSources,
  histogramQuantile,
  mergeBins,
  mergeListSources,
  readStoredSet,
} from '../../src/analytics/insights/lists.ts';
import {
  DAILY_CALLS,
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  TICK_MS,
  dailySlot,
  degradeLadder,
  plannedCalls,
  plannedPeak,
  provisionalCheckpoint,
} from '../../src/analytics/insights/plan.ts';
import {
  admitBoost,
  boostSlots,
  emptyInsightsState,
} from '../../src/analytics/insights/scheduler.ts';

const HOUR = Date.UTC(2026, 11, 14, 10);
const P1 = 'proj_aaaaaaaaaaaa';
const P2 = 'proj_bbbbbbbbbbbb';
const P3 = 'proj_cccccccccccc';
const P4 = 'proj_dddddddddddd';

function dims(family: 'd1' | 'd2', rows: Array<DimsRow>) {
  return buildDims(family, rows, { scale: 'hourly', minimal: false });
}

describe('D1-D5 queries', () => {
  const window = { from: new Date(HOUR - HOUR_MS), to: new Date(HOUR) };
  const query = (family: 'd1' | 'd2' | 'd3' | 'd4' | 'd5', lo: string | null = null) =>
    buildDimsQuery({
      dataset: 'void_requests',
      family,
      ...window,
      target: { shard: { lo, hi: null } },
    });

  it('reads all projects with the forced filters, aliases that are not columns and no LIMIT', () => {
    for (const family of ['d1', 'd2', 'd3', 'd4', 'd5'] as const) {
      const sql = query(family);
      expect(sql).toContain(
        "WHERE blob2 != 'browser' AND double10 = 0 AND timestamp >= toDateTime('2026-12-14 09:00:00') AND timestamp < toDateTime('2026-12-14 10:00:00')",
      );
      expect(sql.startsWith('SELECT blob1 AS c_project, ')).toBe(true);
      expect(sql).toContain('GROUP BY c_project, ');
      expect(sql).not.toContain('LIMIT');
      expect(sql.endsWith('FORMAT JSON')).toBe(true);
      for (const alias of sql.split(' AS ').slice(1)) {
        const name = alias.split(' ')[0].split(',')[0];
        expect(name.startsWith('c_') || name.startsWith('m_') || name.startsWith('h')).toBe(true);
        expect(name.startsWith('blob') || name.startsWith('double')).toBe(false);
      }
    }
    expect(query('d1')).toContain("AND double5 > 0 AND blob15 = ''");
    const d4 = query('d4', 'proj_c000');
    expect(d4).toContain("AND blob1 >= 'proj_c000' AND blob15 != ''");
    expect(d4).toContain('substring(blob4, 1, 1) AS c_sc');
    expect(query('d5')).toContain(
      "(blob4 LIKE '4%' OR blob4 LIKE '5%' OR blob2 IN ('ssr', 'isr', 'api'))",
    );
  });

  it('takes an IN list, one project, or a HAVING floor, and refuses bad input', () => {
    const base = { dataset: 'void_requests', family: 'd2' as const, ...window };
    expect(buildDimsQuery({ ...base, target: { projects: [P1, P2] } })).toContain(
      `AND blob1 IN ('${P1}', '${P2}')`,
    );
    expect(buildDimsQuery({ ...base, target: { projects: [P1] } })).toContain(
      `AND blob1 = '${P1}'`,
    );
    expect(buildDimsQuery({ ...base, target: { projects: [P1] }, minCount: 8 })).toContain(
      'HAVING SUM(_sample_interval * double5) >= 8 FORMAT JSON',
    );
    expect(() => buildDimsQuery({ ...base, target: { projects: ["proj_x' OR 1=1"] } })).toThrow(
      TypeError,
    );
    expect(() => buildDimsQuery({ ...base, target: { projects: [] } })).toThrow(RangeError);
    expect(() =>
      buildDimsQuery({ ...base, target: { projects: Array.from({ length: 401 }, () => P1) } }),
    ).toThrow(RangeError);
    expect(() =>
      buildDimsQuery({ ...base, from: new Date(HOUR + 1000), target: { projects: [P1] } }),
    ).toThrow(RangeError);
    expect(() => buildDimsQuery({ ...base, dataset: 'x; y', target: { projects: [P1] } })).toThrow(
      TypeError,
    );
  });

  it('parses rows, turns D5 cumulative bins into 8 per-bin counts and drops non-project rows', () => {
    const rows = parseDimsRows('d5', [
      {
        c_project: P1,
        c_path: '/a',
        c_type: 'ssr',
        c_status: '200',
        c_bot: '0',
        m_req: '10',
        h1: 2,
        h2: 5,
        h3: 5,
        h4: 6,
        h5: 8,
        h6: 9,
        h7: 9,
        m_last: 1_797_000_000,
      },
      { c_project: 'nope', c_path: '/b', m_req: 1 },
    ]);
    expect(rows).toEqual([
      {
        projectId: P1,
        key: ['/a', 'ssr', '200', 0],
        measures: [10, 2, 3, 0, 1, 2, 1, 0, 1, 1_797_000_000],
      },
    ]);
    expect(D5_LATENCY_BOUNDS_MS).toHaveLength(7);
  });
});

describe('list builder', () => {
  function page(
    projectId: string,
    path: string,
    views: number,
    visits = 0,
    host = 'example.com',
  ): DimsRow {
    return { projectId, key: [host, path, 'document'], measures: [views, visits] };
  }

  it('keeps the top K with an exact other row, a floor and host totals', () => {
    const rows = [
      ...Array.from({ length: 105 }, (_, index) => page(P1, `/p${index}`, 200 - index, index % 2)),
      page(P1, '/docs', 3, 1, 'docs.example.com'),
      page(P2, '/', 1, 1),
    ];
    const records = dims('d1', rows);
    const first = records.get(P1)!;
    const pages = first.entries.pages;
    expect(pages.rows).toHaveLength(100);
    expect(pages.rows[0]).toEqual(['example.com', '/p0', 200, 0, 0]);
    expect(pages.complete).toBe(false);
    // Dropped: /p100../p104 (views 100..96) and /docs (3).
    const dropped = [100, 99, 98, 97, 96, 3];
    expect(first.other.pages).toEqual([dropped.reduce((a, b) => a + b, 0), 3, 0]);
    expect(pages.floor).toBe(100);
    expect(first.hostTotals).toEqual({
      'example.com': [
        Array.from({ length: 105 }, (_, i) => 200 - i).reduce((a, b) => a + b, 0),
        52,
      ],
      'docs.example.com': [3, 1],
    });
    // Landing pages rank by visits and keep only rows with a visit.
    expect(first.entries.landing.rows.every((row) => (row[2] as number) > 0)).toBe(true);
    expect(first.entries.landing.rows[0]).toEqual(['example.com', '/p1', 1, 199]);
    const second = records.get(P2)!;
    expect(second.complete).toBe(true);
    expect(second.entries.pages).toEqual({
      rows: [['example.com', '/', 1, 1, 0]],
      floor: 0,
      complete: true,
    });
  });

  it('drops the own host from referrers and keeps referrer x page apart', () => {
    const records = dims('d2', [
      { projectId: P1, key: ['example.com', 'www.example.com', '/a'], measures: [5, 0] },
      { projectId: P1, key: ['example.com', '', '/a'], measures: [4, 4] },
      { projectId: P1, key: ['example.com', 'chatgpt.com', '/a'], measures: [2, 2] },
      { projectId: P1, key: ['example.com', 'chatgpt.com', '/b'], measures: [1, 1] },
    ]);
    const record = records.get(P1)!;
    expect(record.entries.referrers.rows).toEqual([
      ['example.com', '', 4, 4],
      ['example.com', 'chatgpt.com', 3, 3],
    ]);
    expect(record.entries.ref_pages.rows).toEqual([
      ['example.com', 'chatgpt.com', '/a', 2, 2],
      ['example.com', 'chatgpt.com', '/b', 1, 1],
    ]);
    expect(record.hostTotals).toEqual({ 'example.com': [12, 7] });
  });

  it('keeps crawlers whole and caps agent files per host and asset class at daily K', () => {
    const rows: Array<DimsRow> = [];
    for (let index = 0; index < 2100; index++) {
      rows.push({
        projectId: P1,
        key: ['docs.example.com', 'GPTBot', 'ai', `/d${index}.md`, 2, '2'],
        measures: [1, 0, 10, 100 + index],
      });
    }
    for (let index = 0; index < 250; index++) {
      rows.push({
        projectId: P1,
        key: ['docs.example.com', 'GPTBot', 'ai', `/a${index}.png`, 7, '2'],
        measures: [1, 0, 5, 100],
      });
    }
    rows.push({
      projectId: P1,
      key: ['example.com', 'ClaudeBot', 'ai', '/llms.txt', 3, '2'],
      measures: [1, 0, 1, 50],
    });
    const record = buildDims('d4', rows, { scale: 'daily', minimal: false }).get(P1)!;
    const files = record.entries.agent_files;
    const count = (host: string, asset: boolean) =>
      files.rows.filter((row) => row[0] === host && (row[3] === 7) === asset).length;
    expect(count('docs.example.com', false)).toBe(2000);
    expect(count('docs.example.com', true)).toBe(200);
    expect(count('example.com', false)).toBe(1);
    expect(files.complete).toBe(false);
    expect(files.floor).toBe(1);
    // 100 non-asset and 50 asset entries dropped; last seen of the rest is a max, not a sum.
    expect(record.other.agent_files.slice(0, 3)).toEqual([150, 0, 100 * 10 + 50 * 5]);
    expect(record.other.agent_files[3]).toBeLessThan(2199);
    // Crawlers: one row per host, label, group, class and status class; last seen is a max.
    expect(record.entries.crawlers).toEqual({
      rows: [
        ['docs.example.com', 'GPTBot', 'ai', 2, '2', 2100, 0, 21_000, 2199],
        ['docs.example.com', 'GPTBot', 'ai', 7, '2', 250, 0, 1250, 100],
        ['example.com', 'ClaudeBot', 'ai', 3, '2', 1, 0, 1, 50],
      ],
      floor: 0,
      complete: true,
    });
  });

  it('stores no path or referrer set in minimal mode', () => {
    const minimal = { scale: 'hourly' as const, minimal: true };
    const crawler: DimsRow = {
      projectId: P1,
      key: ['h', 'GPTBot', 'ai', '', 1, '2'],
      measures: [1, 0, 0, 1],
    };
    expect(Object.keys(buildDims('d4', [crawler], minimal).get(P1)!.entries)).toEqual(['crawlers']);
    expect(buildDims('d1', [page(P1, '', 1)], minimal).get(P1)?.entries).toEqual({});
  });

  it('a HAVING floor marks the set incomplete', () => {
    const record = buildDims('d1', [page(P1, '/', 9)], {
      scale: 'hourly',
      minimal: false,
      minCount: 4,
    }).get(P1)!;
    expect(record.entries.pages).toMatchObject({ complete: false, floor: 4 });
  });

  it('ranks a page by its views over page loads and in-app navigations', () => {
    const rows = [
      ...Array.from({ length: 100 }, (_, index) => page(P1, `/p${index}`, 10)),
      page(P1, '/a', 8),
      { projectId: P1, key: ['example.com', '/a', 'nav'], measures: [8, 0] },
    ];
    const pages = dims('d1', rows).get(P1)!.entries.pages;
    // /a has 16 views in all, more than any other page; a dropped page has 10.
    expect(pages.rows[0]).toEqual(['example.com', '/a', 16, 0, 8]);
    expect(pages).toMatchObject({ complete: false, floor: 10 });
  });

  it('keeps 5xx, 404 and other 4xx paths of humans and bots apart in failing paths', () => {
    const failing = (path: string, status: string, bot: number, requests: number): DimsRow => ({
      projectId: P1,
      key: [path, 'ssr', status, bot],
      measures: [requests, 0, 0, 0, 0, 0, 0, 0, requests, 100],
    });
    const rows = [
      // A scanner: 150 paths with 3 bot 404s each.
      ...Array.from({ length: 150 }, (_, index) => failing(`/wp-${index}.php`, '404', 1, 3)),
      failing('/checkout', '500', 0, 2),
      failing('/old-link', '404', 0, 1),
      ...Array.from({ length: 60 }, (_, index) => failing(`/admin-${index}`, '403', 0, 5)),
    ];
    const set = buildDims('d5', rows, { scale: 'hourly', minimal: false }).get(P1)!.entries
      .failing_paths;
    const kept = (status: string, bot: number) =>
      set.rows.filter((row) => row[2] === status && row[3] === bot).map((row) => row[0]);
    expect(kept('500', 0)).toEqual(['/checkout']);
    expect(kept('404', 0)).toEqual(['/old-link']);
    // Each group keeps its own top 50.
    expect(kept('404', 1)).toHaveLength(50);
    expect(kept('403', 0)).toHaveLength(50);
    expect(set).toMatchObject({ complete: false, floor: 5 });
    // Rows are ordered by their place in the group, so a byte cap trims each group evenly.
    expect(set.rows.slice(0, 4).map((row) => row[2])).toEqual(['403', '404', '500', '404']);
  });
});

describe('merging stored sets', () => {
  const spec = LIST_SPECS.pages;
  const row = (path: string, views: number, host = 'example.com') => [host, path, views, 0, 0];

  it('is exact when every bucket is complete', () => {
    const merged = mergeListSources(
      spec,
      [
        { rows: [row('/a', 3), row('/b', 1)], floor: 0, complete: true, other: [0, 0, 0] },
        { rows: [row('/b', 4)], floor: 0, complete: true, other: [0, 0, 0] },
      ],
      { limit: { kind: 'top', n: 10 } },
    );
    expect(merged).toEqual({
      columns: ['host', 'path', 'views', 'visits', 'nav_views'],
      rows: [row('/b', 5), row('/a', 3)],
      other: [0, 0, 0],
      floor: 0,
      bound: 0,
      complete: true,
      buckets: 2,
    });
  });

  it('adds the floors of incomplete buckets to the bound and the trim floor', () => {
    const merged = mergeListSources(
      spec,
      [
        { rows: [row('/a', 10), row('/b', 9)], floor: 2, complete: false, other: [5, 0, 0] },
        { rows: [row('/c', 8), row('/a', 1)], floor: 1, complete: false, other: [3, 0, 0] },
      ],
      { limit: { kind: 'top', n: 2 } },
    );
    expect(merged.rows).toEqual([row('/a', 11), row('/b', 9)]);
    expect(merged.bound).toBe(3);
    // /c (8) was trimmed; it could hide up to 3 more in the buckets it was missing from.
    expect(merged.floor).toBe(11);
    expect(merged.other).toEqual([16, 0, 0]);
    expect(merged.complete).toBe(false);
  });

  it('folds parts to what one merge gives, and cuts only a fold past 10,000 entries', () => {
    const limit = { kind: 'top', n: 2 } as const;
    const parts = [
      [
        {
          rows: [row('/c', 8), row('/d', 8), row('/a', 7)],
          floor: 2,
          complete: false,
          other: [5, 0, 0],
        },
      ],
      [{ rows: [row('/a', 7), row('/b', 9)], floor: 0, complete: true, other: [3, 0, 0] }],
    ];
    const first = foldListSources(spec, null, parts[0], { limit });
    const fold = foldListSources(spec, first, parts[1], { limit });
    // /a wins only once both parts are added; a fold that kept 2 entries would have lost it.
    expect(finishFold(spec, fold, { limit })).toEqual(
      mergeListSources(spec, parts.flat(), { limit }),
    );
    expect(finishFold(spec, fold, { limit }).rows[0]).toEqual(row('/a', 14));

    // 12,000 one-off paths: the fold keeps the top 5,000 and says it is an estimate.
    const many = Array.from({ length: 12_000 }, (_, index) => row(`/p` + index, 12_000 - index));
    const cut = foldListSources(
      spec,
      null,
      [{ rows: many, floor: 0, complete: true, other: [0, 0, 0] }],
      {
        limit,
      },
    );
    expect(cut.rows).toHaveLength(5000);
    expect(cut).toMatchObject({ complete: false, floor: 7000, buckets: 1 });
    expect(cut.other?.[0]).toBe((7000 * 7001) / 2);

    // Agent files: 12,000 busy assets keep their own 200 slots and leave the pages in.
    const set = (rows: Array<Array<string | number>>, others: number) => [
      { rows, floor: 0, complete: true, other: Array.from({ length: others }, () => 0) },
    ];
    const file = (path: string, kind: number, requests: number) => [
      'a.example.com',
      'GPTBot',
      path,
      kind,
      '2',
      requests,
      0,
      0,
      0,
    ];
    const files = foldListSources(
      LIST_SPECS.agent_files,
      null,
      set(
        [
          ...Array.from({ length: 12_000 }, (_, index) => file(`/a` + index, 7, 100)),
          ...Array.from({ length: 10 }, (_, index) => file(`/p` + index, 1, 1)),
        ],
        4,
      ),
      { limit: { kind: 'perHost', n: 2000, asset: 200 } },
    );
    expect(files.rows).toHaveLength(210);
    expect(files.rows.filter((entry) => entry[3] === 1)).toHaveLength(10);

    // Crawlers are never cut: the Bots report totals every row.
    const crawlers = foldListSources(
      LIST_SPECS.crawlers,
      null,
      set(
        Array.from({ length: 12_000 }, (_, index) => [
          `h` + index + '.example.com',
          'GPTBot',
          'ai',
          1,
          '2',
          1,
          1,
          10,
          0,
        ]),
        4,
      ),
      { limit: { kind: 'all' } },
    );
    expect(crawlers).toMatchObject({ complete: true, floor: 0 });
    expect(crawlers.rows).toHaveLength(12_000);
  });

  it('filters by host and then cannot know the other row', () => {
    const merged = mergeListSources(
      spec,
      [
        {
          rows: [row('/a', 3), row('/x', 2, 'docs.example.com')],
          floor: 0,
          complete: true,
          other: [0, 0, 0],
        },
      ],
      { limit: { kind: 'all' }, host: 'docs.example.com' },
    );
    expect(merged.rows).toEqual([row('/x', 2, 'docs.example.com')]);
    expect(merged.other).toBeNull();
  });

  it('reads a malformed stored set as incomplete and fits a body to a byte cap', () => {
    const source = readStoredSet(
      spec,
      { pages: { rows: [row('/a', 1), ['bad']], floor: 0, complete: true } },
      {},
    );
    expect(source).toMatchObject({ rows: [row('/a', 1)], complete: false });
    expect(readStoredSet(spec, null, null)).toBeNull();
    const big = mergeListSources(
      spec,
      [
        {
          rows: Array.from({ length: 3000 }, (_, index) => row(`/page-${index}`, 3000 - index)),
          floor: 0,
          complete: true,
          other: [0, 0, 0],
        },
      ],
      { limit: { kind: 'all' } },
    );
    const fitted = fitListBody(spec, big, 96 * 1024);
    expect(new TextEncoder().encode(JSON.stringify(fitted)).length).toBeLessThanOrEqual(96 * 1024);
    expect(fitted.rows.length).toBeLessThan(3000);
    expect(fitted.complete).toBe(false);
    const kept = fitted.rows.length;
    expect(fitted.floor).toBe(3000 - kept);
    expect(fitted.other?.[0]).toBe(
      Array.from({ length: 3000 - kept }, (_, i) => 3000 - kept - i).reduce((a, b) => a + b, 0),
    );
  });
});

describe('latency histograms', () => {
  it('interpolates inside the bin that holds the quantile', () => {
    // Bounds 10, 20, 40: bins [0,10) [10,20) [20,40) [40,∞).
    const bounds = [10, 20, 40];
    expect(histogramQuantile([0, 10, 0, 0], 0.5, bounds)).toBe(15);
    expect(histogramQuantile([5, 5, 0, 0], 0.75, bounds)).toBe(15);
    expect(histogramQuantile([0, 0, 4, 0], 0.25, bounds)).toBe(25);
    expect(histogramQuantile([0, 0, 0, 3], 0.95, bounds)).toBe(40);
    expect(histogramQuantile([0, 0, 0, 0], 0.5, bounds)).toBeNull();
    expect(histogramQuantile([2, 0, 2, 0], 0, bounds)).toBe(0);
    expect(() => histogramQuantile([1], 2)).toThrow(RangeError);
    expect(mergeBins([1, 2], [3, 4, 5])).toEqual([4, 6, 5]);
  });
});

describe('job plan for DIMS', () => {
  const hosted = defaultInsightsCapacity(false);

  it('runs the 30m D5 pass at :35 … :55 per shard, and D1-D4 fast passes when set faster', () => {
    expect(provisionalCheckpoint('d5', HOUR + 6 * TICK_MS, 0, 1, hosted)).toBeNull();
    expect(provisionalCheckpoint('d5', HOUR + 7 * TICK_MS, 0, 1, hosted)).toBe(
      HOUR + 30 * MINUTE_MS,
    );
    expect(provisionalCheckpoint('d5', HOUR + 7 * TICK_MS, 4, 5, hosted)).toBeNull();
    expect(provisionalCheckpoint('d5', HOUR + 11 * TICK_MS, 4, 5, hosted)).toBe(
      HOUR + 30 * MINUTE_MS,
    );
    expect(provisionalCheckpoint('d1d4', HOUR + 11 * TICK_MS, 0, 1, hosted)).toBeNull();
    const fast = { ...hosted, dimsTier: { d1d4: '15m' as const, d5: '30m' as const } };
    expect(provisionalCheckpoint('d1d4', HOUR + 4 * TICK_MS, 0, 1, fast)).toBe(
      HOUR + 15 * MINUTE_MS,
    );
    expect(provisionalCheckpoint('d1d4', HOUR + 10 * TICK_MS, 0, 1, fast)).toBe(
      HOUR + 45 * MINUTE_MS,
    );
    // Self-hosted D5 is hourly: no provisional pass.
    expect(
      provisionalCheckpoint('d5', HOUR + 11 * TICK_MS, 0, 1, defaultInsightsCapacity(true)),
    ).toBeNull();
  });

  it('plans the daily pass in hour 0, 10 minutes after each bundle', () => {
    const midnight = Math.floor(HOUR / DAY_MS) * DAY_MS;
    expect([0, 1].map((index) => dailySlot(index, 2, 10))).toEqual([2, 7]);
    expect(plannedCalls(midnight + 2 * TICK_MS, 1, hosted)).toBe(1 + DAILY_CALLS);
    expect(plannedCalls(midnight + 2 * TICK_MS, 1, hosted, { daily: false })).toBe(1);
    expect(plannedCalls(HOUR + 2 * TICK_MS, 1, hosted)).toBe(1);
  });

  it('walks the degrade ladder until the peak fits the soft cap', () => {
    // 20 shards: peak 72 (CORE 40 + 4 bundles + 8 D5 passes).
    expect(degradeLadder(hosted, 20)).toMatchObject({ step: 0, peak: 72 });
    const step1 = degradeLadder({ ...hosted, insightsSoftCap: 70 }, 20);
    expect(step1.step).toBe(1);
    expect(step1.capacity.dimsTier).toEqual({ d1d4: '1h', d5: '1h' });
    expect(step1.peak).toBe(64);
    const step2 = degradeLadder({ ...hosted, insightsSoftCap: 60 }, 20);
    expect(step2).toMatchObject({ step: 2, capacity: { coreTier: '15m' } });
    expect(step2.peak).toBeLessThanOrEqual(60);
    const step4 = degradeLadder({ ...hosted, insightsSoftCap: 10 }, 20);
    expect(step4).toMatchObject({ step: 4, capacity: { coreTier: '30m', bundleSlots: 11 } });
    // The ladder never touches the daily pass or slows DIMS past 1h.
    expect(step4.capacity.dimsTier).toEqual({ d1d4: '1h', d5: '1h' });
    expect(plannedPeak(HOUR, 20, step4.capacity)).toBe(step4.peak);
  });
});

describe('deploy boost admission', () => {
  it('needs the switch on and lets an owner start 2 boosts per hour', () => {
    const state = emptyInsightsState();
    const admit = (projectId: string, ownerId: string, at: number, deployBoost = true) =>
      admitBoost(state, { deployBoost, boostCap: 10 }, { projectId, ownerId }, at);
    expect(admit(P1, 'u1', HOUR, false)).toEqual({ ok: false, reason: 'off' });
    expect(admit('bad', 'u1', HOUR)).toEqual({ ok: false, reason: 'invalid' });
    expect(admit(P1, 'u1', HOUR)).toEqual({ ok: true });
    expect(admit(P2, 'u1', HOUR + 1)).toEqual({ ok: true });
    expect(admit(P2, 'u1', HOUR + 2)).toEqual({ ok: false, reason: 'owner_limit' });
    expect(admit(P2, 'u2', HOUR + 3)).toEqual({ ok: true });
    expect(state.boosts.map((boost) => boost.projectId)).toEqual([P1, P2]);
    expect(admit(P2, 'u1', HOUR + HOUR_MS + 1)).toEqual({ ok: true });
  });

  it('admits only the boosts the boost cap can run every 15 minutes', () => {
    expect([0, 1, 2, 10, 75].map(boostSlots)).toEqual([0, 1, 3, 15, 100]);
    const state = emptyInsightsState();
    const admit = (projectId: string, ownerId: string, at: number, boostCap = 2) =>
      admitBoost(state, { deployBoost: true, boostCap }, { projectId, ownerId }, at);
    expect(admit(P1, 'u1', HOUR, 0)).toEqual({ ok: false, reason: 'off' });
    expect(admit(P1, 'u1', HOUR)).toEqual({ ok: true });
    expect(admit(P2, 'u2', HOUR)).toEqual({ ok: true });
    expect(admit(P3, 'u3', HOUR)).toEqual({ ok: true });
    expect(admit(P4, 'u4', HOUR)).toEqual({ ok: false, reason: 'full' });
    // A boosted project may restart its boost; a refused boost is not counted for its owner.
    expect(admit(P1, 'u5', HOUR + 1)).toEqual({ ok: true });
    expect(state.boostLog.map(([owner]) => owner)).toEqual(['u1', 'u2', 'u3', 'u5']);
    // 2 hours later the slots are free again.
    expect(admit(P4, 'u4', HOUR + 2 * HOUR_MS)).toEqual({ ok: true });
  });
});
