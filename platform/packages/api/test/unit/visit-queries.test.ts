import { VISIT_RANGES } from '@void/edge/visit-analytics';
import { describe, expect, it } from 'vite-plus/test';
import {
  EMPTY_VISIT_ROWS,
  buildVisitBody,
  buildVisitBreakdownBody,
  buildVisitBreakdownQuery,
  buildVisitQueries,
  foldBotLabels,
  isVisitTraffic,
  parseVisitBreakdownBy,
  visitWindow,
} from '../../src/analytics/visit-queries.ts';
import type { VisitQueryInput, VisitRows } from '../../src/analytics/visit-queries.ts';
import { storedSize } from '../../src/cloudflare-read-budget-store.ts';

const NOW = new Date('2026-12-06T12:34:56.789Z');

function input(overrides: Partial<VisitQueryInput> = {}): VisitQueryInput {
  return {
    dataset: 'void_requests',
    projectId: 'proj_1',
    window: visitWindow(VISIT_RANGES['7d'], NOW),
    host: null,
    path: null,
    traffic: 'human',
    pathsHidden: false,
    referrerLimit: 12,
    ...overrides,
  };
}

function sqlOf(queries: ReturnType<typeof buildVisitQueries>, name: string): string {
  const query = queries.find((entry) => entry.name === name);
  if (!query) {
    throw new Error(`missing ${name} query`);
  }
  return query.sql;
}

describe('visitWindow', () => {
  it.each([
    ['24h', 3600, 24, '2026-12-05T13:00:00.000Z'],
    ['7d', 21_600, 28, '2026-11-29T18:00:00.000Z'],
    ['30d', 86_400, 30, '2026-11-07T00:00:00.000Z'],
    ['90d', 86_400, 90, '2026-09-08T00:00:00.000Z'],
  ] as const)('aligns %s to UTC buckets ending at now', (range, size, count, from) => {
    const window = visitWindow(VISIT_RANGES[range], NOW);
    expect(window.bucketSeconds).toBe(size);
    expect(window.buckets).toHaveLength(count);
    expect(window.from.toISOString()).toBe(from);
    expect(window.buckets.at(-1)! * 1000).toBeLessThanOrEqual(NOW.getTime());
    expect((window.buckets.at(-1)! + size) * 1000).toBeGreaterThan(NOW.getTime());
  });
});

describe('buildVisitQueries', () => {
  it('counts sampled page views only', () => {
    const queries = buildVisitQueries(input());
    expect(queries.map((query) => query.name)).toEqual([
      'series',
      'pages',
      'referrers',
      'countries',
      'devices',
      'browsers',
    ]);
    for (const { sql } of queries) {
      expect(sql).toContain('SUM(_sample_interval * double5)');
      expect(sql).toContain('double5 > 0');
      expect(sql).toContain("blob1 = 'proj_1'");
      expect(sql).toContain("timestamp >= toDateTime('2026-11-29 18:00:00')");
      expect(sql).toContain('FROM void_requests');
    }
    expect(sqlOf(queries, 'series')).toContain(
      'intDiv(toUnixTimestamp(timestamp), 21600) * 21600 AS bucket',
    );
    expect(sqlOf(queries, 'series')).toContain('GROUP BY bucket, kind, bot_label, bot_group');
  });

  it.each([
    ['pages', 'blob8 AS value', 'LIMIT 10'],
    ['referrers', 'blob10 AS value', 'LIMIT 12'],
    ['countries', 'blob11 AS value', 'LIMIT 10'],
    ['devices', 'blob12 AS value', 'LIMIT 10'],
    ['browsers', 'blob13 AS value', 'LIMIT 10'],
  ])('reads the %s list from a fixed column', (name, column, limit) => {
    const sql = sqlOf(buildVisitQueries(input()), name);
    expect(sql).toContain(column);
    expect(sql).toContain(limit);
    expect(sql).toContain('ORDER BY views DESC');
  });

  it.each([
    ['human', "AND blob15 = ''"],
    ['bots', "AND blob15 != ''"],
  ] as const)('filters the top lists for %s traffic, never the series', (traffic, fragment) => {
    const queries = buildVisitQueries(input({ traffic }));
    expect(sqlOf(queries, 'series')).not.toContain('blob15 =');
    expect(sqlOf(queries, 'series')).not.toContain('blob15 !=');
    expect(sqlOf(queries, 'countries')).toContain(fragment);
  });

  it('adds no traffic filter for all traffic', () => {
    for (const { sql } of buildVisitQueries(input({ traffic: 'all' }))) {
      expect(sql).not.toContain('AND blob15');
    }
  });

  it('escapes the host and path filters', () => {
    const queries = buildVisitQueries(
      input({ host: 'shop.example.com', path: String.raw`/it's\here` }),
    );
    for (const { sql } of queries) {
      expect(sql).toContain("AND blob9 = 'shop.example.com'");
      expect(sql).toContain(String.raw`AND blob8 = '/it\'s\\here'`);
    }
  });

  it('skips the path and referrer lists when paths are hidden', () => {
    const queries = buildVisitQueries(input({ pathsHidden: true }));
    expect(queries.map((query) => query.name)).toEqual([
      'series',
      'countries',
      'devices',
      'browsers',
    ]);
    for (const { sql } of queries) {
      expect(sql).not.toContain('blob8');
      expect(sql).not.toContain('blob10');
    }
  });

  it('accepts only the known traffic values', () => {
    expect(['human', 'bots', 'all'].every(isVisitTraffic)).toBe(true);
    expect(isVisitTraffic('humans')).toBe(false);
    expect(isVisitTraffic('toString')).toBe(false);
  });
});

describe('foldBotLabels', () => {
  it('keeps the top six labels and folds the rest into other', () => {
    const totals = new Map(
      ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((label, index) => [
        label,
        new Map([['ai', 100 - index * 10]]),
      ]),
    );
    const labels = foldBotLabels(totals);
    expect(labels.map((label) => label.key)).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'other']);
    expect(labels.at(-1)).toEqual({
      key: 'other',
      name: 'Other bots',
      category: 'other',
      views: 30 + 40,
    });
  });

  it('adds no other entry at or below six labels and breaks ties by name', () => {
    const labels = foldBotLabels(
      new Map([
        ['Zeta', new Map([['search', 5]])],
        ['Alpha', new Map([['search', 5]])],
      ]),
    );
    expect(labels).toEqual([
      { key: 'Alpha', name: 'Alpha', category: 'search', views: 5 },
      { key: 'Zeta', name: 'Zeta', category: 'search', views: 5 },
    ]);
  });

  it('uses the group a label was seen with most', () => {
    const [label] = foldBotLabels(
      new Map([
        [
          'Mixed',
          new Map([
            ['tool', 2],
            ['ai', 7],
          ]),
        ],
      ]),
    );
    expect(label).toMatchObject({ category: 'ai', views: 9 });
  });
});

describe('buildVisitBody', () => {
  const window = visitWindow(VISIT_RANGES['24h'], NOW);
  const last = window.buckets.at(-1)!;
  const base = {
    projectId: 'proj_1',
    range: '24h' as const,
    window,
    enabled: true,
    pathsHidden: false,
    hosts: ['shop.void.app', 'www.shop.example.com'],
  };
  const rows: VisitRows = {
    ...EMPTY_VISIT_ROWS,
    series: [
      { bucket: String(last), kind: 'document', bot_label: '', bot_group: '', views: 4 },
      { bucket: last, kind: 'nav', bot_label: '', bot_group: '', views: '2' },
      { bucket: last, kind: 'document', bot_label: 'GPTBot', bot_group: 'ai', views: 3 },
      { bucket: last - 999_999, kind: 'document', bot_label: '', bot_group: '', views: 50 },
    ],
    referrers: [
      { value: '', views: 9 },
      { value: 'shop.example.com', views: 8 },
      { value: 'shop.void.app', views: 7 },
      { value: 'news.ycombinator.com', views: 6 },
    ],
  };

  it('zero-fills every bucket and splits humans from bots', () => {
    const body = buildVisitBody({
      ...base,
      filter: { host: null, path: null, traffic: 'human' },
      rows,
    });
    expect(body.series).toHaveLength(24);
    expect(body.series.slice(0, -1).every((point) => point.views === 0)).toBe(true);
    expect(body.series.at(-1)).toEqual({ t: '2026-12-06T12:00:00Z', views: 9, botViews: 3 });
    expect(body.totals).toEqual({
      views: 9,
      humanViews: 6,
      botViews: 3,
      documentViews: 7,
      navViews: 2,
    });
    expect(body.bots.labels).toEqual([{ key: 'GPTBot', name: 'GPTBot', category: 'ai', views: 3 }]);
    expect(body.bots.series[0]).toEqual({
      t: '2026-12-05T13:00:00Z',
      human: 0,
      byLabel: { GPTBot: 0 },
    });
    expect(body.bots.series.at(-1)).toEqual({
      t: '2026-12-06T12:00:00Z',
      human: 6,
      byLabel: { GPTBot: 3 },
    });
    expect(body.from).toBe('2026-12-05T13:00:00Z');
    expect(body.to).toBe('2026-12-06T12:34:56Z');
  });

  it.each(['human', 'bots', 'all'] as const)(
    'counts humans and bots in the totals and series for %s traffic',
    (traffic) => {
      const body = buildVisitBody({ ...base, filter: { host: null, path: null, traffic }, rows });
      expect(body.totals).toEqual({
        views: 9,
        humanViews: 6,
        botViews: 3,
        documentViews: 7,
        navViews: 2,
      });
      expect(body.series.at(-1)).toMatchObject({ views: 9, botViews: 3 });
    },
  );

  it("drops the project's own hosts from referrers but keeps direct visits", () => {
    const body = buildVisitBody({
      ...base,
      filter: { host: null, path: null, traffic: 'all' },
      rows,
    });
    expect(body.referrers).toEqual([
      { host: '', views: 9 },
      { host: 'news.ycombinator.com', views: 6 },
    ]);
  });

  it('returns no page or referrer list when paths are hidden', () => {
    const body = buildVisitBody({
      ...base,
      pathsHidden: true,
      filter: { host: null, path: null, traffic: 'human' },
      rows: { ...rows, pages: null },
    });
    expect(body.topPages).toBeNull();
    expect(body.referrers).toBeNull();
    expect(body.pathsHidden).toBe(true);
  });
});

describe('parseVisitBreakdownBy', () => {
  it.each([
    ['path', ['path']],
    ['userAgent', ['userAgent']],
    ['path,userAgent', ['path', 'userAgent']],
  ])('reads %s', (value, columns) => {
    expect(parseVisitBreakdownBy(value)).toEqual(columns);
  });

  it.each(['', 'ua', 'userAgent,path', 'path,path', 'path, userAgent', 'toString', '__proto__'])(
    'refuses %j',
    (value) => {
      expect(parseVisitBreakdownBy(value)).toBeNull();
    },
  );
});

describe('buildVisitBreakdownQuery', () => {
  it('groups sampled page views by fixed columns, most viewed first', () => {
    const { name, sql } = buildVisitBreakdownQuery({
      ...input({ host: "a'b.example.com", path: '/x' }),
      by: ['path', 'userAgent'],
      limit: 50,
    });
    expect(name).toBe('breakdown');
    expect(sql).toContain('blob8 AS path,\n      blob16 AS userAgent,');
    expect(sql).toContain('SUM(_sample_interval * double5) AS views');
    expect(sql).toContain("blob1 = 'proj_1'");
    expect(sql).toContain('double5 > 0');
    expect(sql).toContain("timestamp >= toDateTime('2026-11-29 18:00:00')");
    expect(sql).toContain(String.raw`AND blob9 = 'a\'b.example.com'`);
    expect(sql).toContain("AND blob8 = '/x'");
    expect(sql).toContain("AND blob15 = ''");
    expect(sql).toContain('GROUP BY path, userAgent');
    expect(sql).toContain('ORDER BY views DESC, path ASC, userAgent ASC');
    expect(sql).toContain('LIMIT 50');
  });
});

describe('buildVisitBreakdownBody', () => {
  const window = visitWindow(VISIT_RANGES['7d'], NOW);
  const base = {
    projectId: 'proj_1',
    range: '7d' as const,
    window,
    limit: 100,
    enabled: true,
    pathsHidden: false,
    hosts: ['shop.void.app'],
    filter: { host: null, path: null, traffic: 'human' as const },
  };

  it('keeps only the grouped columns and rounds sampled counts', () => {
    const body = buildVisitBreakdownBody({
      ...base,
      by: ['userAgent'],
      rows: [
        { userAgent: 'curl/8.0', path: '/ignored', views: '2.6' },
        { userAgent: null, views: 1 },
      ],
    });
    expect(body).toMatchObject({
      by: ['userAgent'],
      estimated: true,
      settingPending: false,
      from: '2026-11-29T18:00:00Z',
      to: '2026-12-06T12:34:56Z',
    });
    expect(body.rows).toEqual([
      { userAgent: 'curl/8.0', views: 3 },
      { userAgent: '', views: 1 },
    ]);
  });

  it('keeps every row and truncated false when the body fits maxBytes', () => {
    const body = buildVisitBreakdownBody({
      ...base,
      by: ['path'],
      rows: [{ path: '/', views: 1 }],
      maxBytes: 96 * 1024,
    });
    expect(body.rows).toEqual([{ path: '/', views: 1 }]);
    expect(body.truncated).toBe(false);
  });

  it('cuts the least viewed rows until the stored body fits maxBytes', () => {
    const rows = Array.from({ length: 50 }, (_, index) => ({
      path: `/${String(index).padStart(3, '0')}${'p'.repeat(500)}`,
      userAgent: 'u'.repeat(512),
      views: 50 - index,
    }));
    const maxBytes = 10_000;
    const body = buildVisitBreakdownBody({ ...base, by: ['path', 'userAgent'], rows, maxBytes });
    expect(body.truncated).toBe(true);
    expect(body.rows?.length).toBeGreaterThan(0);
    expect(body.rows?.length).toBeLessThan(rows.length);
    expect(body.rows?.[0]?.views).toBe(50);
    expect(storedSize(JSON.stringify(body))).toBeLessThanOrEqual(maxBytes);
    // As many rows as fit: one more would pass the cap.
    const kept = body.rows?.length ?? 0;
    const more = buildVisitBreakdownBody({ ...base, by: ['path', 'userAgent'], rows });
    const next = { ...more, rows: more.rows?.slice(0, kept + 1), truncated: true };
    expect(storedSize(JSON.stringify(next))).toBeGreaterThan(maxBytes);
  });

  it('counts two bytes per character once a row has a character above U+00FF', () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({
      userAgent: `${index}${'\u4e00'.repeat(100)}`,
      views: 20 - index,
    }));
    const maxBytes = 3000;
    const body = buildVisitBreakdownBody({ ...base, by: ['userAgent'], rows, maxBytes });
    expect(body.truncated).toBe(true);
    expect(storedSize(JSON.stringify(body))).toBeLessThanOrEqual(maxBytes);
  });

  it('has no rows when paths are hidden', () => {
    const body = buildVisitBreakdownBody({
      ...base,
      by: ['path'],
      pathsHidden: true,
      rows: [{ path: '/old', views: 1 }],
    });
    expect(body.rows).toBeNull();
  });
});
