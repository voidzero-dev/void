import { describe, expect, it } from 'vite-plus/test';
import {
  DEFAULT_TIER2_CAPS,
  formatWindow,
  parseWindowText,
  tier2CapsFor,
  tier2Share,
  tier2TickShares,
  withinLimit,
} from '../../src/analytics/custom-reports/caps.ts';
import {
  buildSnapshot,
  exportFileName,
  nextRunAt,
  runOffsetMs,
  runsPerTick,
  snapshotCsv,
} from '../../src/analytics/custom-reports/result.ts';
import { HOUR_MS } from '../../src/analytics/insights/plan.ts';
import { compileReport } from '../../src/analytics/report-sql/index.ts';
import type { CompiledReport } from '../../src/analytics/report-sql/index.ts';

describe('Tier 2 caps', () => {
  it('sets no limit on any plan until an administrator saves one', () => {
    const none = {
      reports: 0,
      tiers: ['5m', '15m', '30m', '1h', '1d'],
      runsPerDay: 0,
      previewsPerHour: 0,
      submitsPerHour: 0,
      boost: true,
    };
    expect(DEFAULT_TIER2_CAPS).toEqual(none);
    for (const plan of ['free', 'solo', 'pro', 'team']) {
      expect(tier2CapsFor({}, plan), plan).toEqual(none);
    }
    expect(tier2CapsFor('not an object', 'free')).toEqual(none);
  });

  it('reads stored entries field by field and ignores bad fields', () => {
    const stored = {
      free: {
        reports: 3,
        tiers: ['1d', 'weekly'],
        runsPerDay: -1,
        previewsPerHour: 4,
        boost: 'yes',
      },
      constructor: { reports: 9 },
    };
    expect(tier2CapsFor(stored, 'free')).toEqual({
      reports: 3,
      tiers: ['1d'],
      runsPerDay: 0,
      previewsPerHour: 4,
      submitsPerHour: 0,
      boost: true,
    });
    expect(tier2CapsFor(stored, 'pro')).toEqual(DEFAULT_TIER2_CAPS);
  });

  it('treats a limit of 0 as no limit', () => {
    expect(withinLimit(0, 1_000_000)).toBe(true);
    expect(withinLimit(0, 0, 288)).toBe(true);
    expect(withinLimit(2, 1)).toBe(true);
    expect(withinLimit(2, 2)).toBe(false);
    expect(withinLimit(48, 24, 24)).toBe(true);
    expect(withinLimit(48, 24, 25)).toBe(false);
  });

  it('gives Tier 2 only what the Insights peak, the boost and the headroom leave', () => {
    const capacity = { scheduledWindow: 150, boostCap: 30, tier2Per5Min: 60 };
    expect(tier2Share(capacity, 20)).toBe(60);
    expect(tier2Share(capacity, 70)).toBe(40);
    expect(tier2Share(capacity, 110)).toBe(0);
    expect(tier2Share(capacity, 400)).toBe(0);
  });

  it('gives each tick half of what its busier window leaves, within the per-tick cap', () => {
    const capacity = { scheduledWindow: 150, boostCap: 10, tier2Per5Min: 60 };
    // Two ticks in a window: 60 per window is 30 per tick.
    expect(tier2TickShares(capacity, [7, 1, 1, 1])).toEqual([30, 30, 30, 30]);
    expect(tier2TickShares({ ...capacity, tier2Per5Min: 7 }, [7, 1, 1, 1])).toEqual([3, 3, 3, 3]);
    // Day ticks wrap: 40 sits between 70 and 30, so its busier window leaves
    // 150 - 110 - 10 - 10 = 20, 10 per tick. The 30 tick: window 70 leaves 60, but the
    // 75-call tick cap leaves 75 - 30 - 10 - 10 = 25. The 5 tick: (150 - 75 - 20) / 2 = 27.
    expect(tier2TickShares(capacity, [40, 30, 5, 70])).toEqual([10, 25, 27, 0]);
    // Any two neighbouring ticks stay within the share of their window.
    const insights = [40, 30, 5, 70, 12, 3];
    const shares = tier2TickShares(capacity, insights);
    insights.forEach((calls, tick) => {
      const next = (tick + 1) % insights.length;
      expect(shares[tick] + shares[next]).toBeLessThanOrEqual(
        tier2Share(capacity, calls + insights[next]),
      );
    });
  });

  it('parses windows by hand', () => {
    expect(parseWindowText('30m')).toBe(1800);
    expect(parseWindowText('24h')).toBe(86_400);
    expect(parseWindowText('90d')).toBe(90 * 86_400);
    for (const bad of ['', 'h', '0h', '07d', '1w', '1.5h', '-1h', ' 1h', '1H', '1234567d', 7]) {
      expect(parseWindowText(bad), String(bad)).toBeNull();
    }
    expect(formatWindow(7 * 86_400)).toBe('7d');
    expect(formatWindow(3600)).toBe('1h');
    expect(formatWindow(1800)).toBe('30m');
  });
});

function compiled(sql: string): CompiledReport {
  const result = compileReport(sql, {
    dataset: 'void_requests',
    projectId: 'proj_abcdefghijkl',
    from: new Date('2026-12-07T00:00:00.000Z'),
    to: new Date('2026-12-14T00:00:00.000Z'),
    minimal: false,
  });
  if (!result.ok) {
    throw new Error(result.errors[0]?.message);
  }
  return result;
}

describe('snapshots and CSV', () => {
  it('maps coded columns to names and numbers to numbers', () => {
    const report = compiled(
      'SELECT content, cache, is_visit, count() AS hits FROM requests GROUP BY content, cache, is_visit',
    );
    const { snapshot } = buildSnapshot(report.columns, [
      { c1: 7, c2: '2', c3: 1, c4: '42' },
      { c1: 99, c2: null, c3: 0, c4: 'x' },
    ]);
    expect(snapshot.columns).toEqual([
      { name: 'content', type: 'string' },
      { name: 'cache', type: 'string' },
      { name: 'is_visit', type: 'bool' },
      { name: 'hits', type: 'number' },
    ]);
    expect(snapshot.rows).toEqual([
      ['asset', 'hit', true, 42],
      ['99', null, false, null],
    ]);
  });

  it('drops whole rows from the end to stay within the byte limit', () => {
    const report = compiled('SELECT path, count() AS hits FROM requests GROUP BY path');
    const data = Array.from({ length: 100 }, (_, index) => ({ c1: `/p/${index}`, c2: index }));
    const full = buildSnapshot(report.columns, data);
    expect(full.truncated).toBe(false);
    expect(JSON.stringify(full.snapshot).length).toBe(full.bytes);
    const small = buildSnapshot(report.columns, data, 400);
    expect(small.truncated).toBe(true);
    expect(small.bytes).toBeLessThanOrEqual(400);
    expect(JSON.stringify(small.snapshot).length).toBe(small.bytes);
    expect(small.snapshot.rows.at(-1)?.[0]).toBe(`/p/${small.snapshot.rows.length - 1}`);
  });

  it('guards only string cells that start like a formula', () => {
    const csv = snapshotCsv({
      columns: [
        { name: 'text', type: 'string' },
        { name: 'n', type: 'number' },
      ],
      rows: [
        ['=1+1', -3],
        ['+cmd', 4],
        ['-x', 0],
        ['@sum', null],
        ['\tlead', 1],
        ['\rlead', 1],
        ['plain, "quoted"\nline', 2],
        [null, -0.5],
      ],
    });
    expect(csv.split('\r\n')).toEqual([
      'text,n',
      `'=1+1,-3`,
      `'+cmd,4`,
      `'-x,0`,
      `'@sum,`,
      `'\tlead,1`,
      `"'\rlead",1`,
      `"plain, ""quoted""\nline",2`,
      ',-0.5',
      '',
    ]);
  });

  it('builds safe file names', () => {
    expect(exportFileName('agent-files', 'csv')).toBe('agent-files.csv');
    expect(exportFileName('a"b\r\nc.d', 'json')).toBe('a-b--c-d.json');
    expect(exportFileName('', 'csv')).toBe('report.csv');
  });
});

describe('schedule', () => {
  it('spreads reports over the period on 5-minute slots and returns a later time', () => {
    const offsets = new Set<number>();
    for (let index = 0; index < 200; index++) {
      const offset = runOffsetMs(`crp_${index}`, '1h');
      expect(offset % 300_000).toBe(0);
      expect(offset).toBeLessThan(HOUR_MS);
      offsets.add(offset);
    }
    expect(offsets.size).toBeGreaterThan(6);
    expect(runOffsetMs('crp_any', '5m')).toBe(0);
    const after = Date.UTC(2026, 11, 14, 10, 7);
    const next = nextRunAt('crp_1', '1h', after);
    expect(next).toBeGreaterThan(after);
    expect(next - after).toBeLessThanOrEqual(HOUR_MS);
    expect((next - runOffsetMs('crp_1', '1h')) % HOUR_MS).toBe(0);
    expect(nextRunAt('crp_1', '1h', next)).toBe(next + HOUR_MS);
  });

  it('counts the runs each tick of a day plans, at each report offset', () => {
    const ticks = runsPerTick([
      { id: 'crp_a', tier: '5m' },
      { id: 'crp_b', tier: '1h' },
      { id: 'crp_c', tier: '1d' },
    ]);
    expect(ticks).toHaveLength(288);
    expect(ticks.reduce((sum, count) => sum + count, 0)).toBe(288 + 24 + 1);
    const hourly = runOffsetMs('crp_b', '1h') / 300_000;
    expect(ticks[hourly]).toBeGreaterThanOrEqual(2);
    expect(ticks[hourly + 12]).toBeGreaterThanOrEqual(2);
    expect(ticks[runOffsetMs('crp_c', '1d') / 300_000]).toBeGreaterThanOrEqual(2);
  });
});

describe('estimate shape', () => {
  it('counts stored and represented rows under the same forced predicates', () => {
    const result = compileReport(
      "SELECT path, count() AS hits FROM requests WHERE host = 'docs.example.com' GROUP BY path ORDER BY hits DESC",
      {
        dataset: 'void_requests',
        projectId: 'proj_abcdefghijkl',
        from: new Date('2026-12-07T00:00:00.000Z'),
        to: new Date('2026-12-14T00:00:00.000Z'),
        minimal: false,
        shape: 'estimate',
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.sql).toBe(
      "SELECT count ( ) AS c1 , SUM ( _sample_interval ) AS c2 FROM void_requests WHERE blob1 = 'proj_abcdefghijkl' AND blob2 != 'browser' AND timestamp >= toDateTime ( '2026-12-07 00:00:00' ) AND timestamp < toDateTime ( '2026-12-14 00:00:00' ) AND double10 = 0 AND ( ( blob18 = 'docs.example.com' ) ) LIMIT 1 FORMAT JSON",
    );
    expect(result.columns.map((column) => column.name)).toEqual(['stored_rows', 'represented']);
  });
});
