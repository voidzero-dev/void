import { describe, expect, it } from 'vite-plus/test';
import {
  defaultInsightsCapacity,
  parseInsightsCapacity,
  ratelimitRemaining,
  tickCallCap,
} from '../../src/analytics/insights/capacity.ts';
import {
  INSIGHT_LATENCY_BIN_COUNT,
  INSIGHT_LATENCY_BOUNDS_MS,
  buildCoreQuery,
  parseCoreRows,
} from '../../src/analytics/insights/core-query.ts';
import {
  BUNDLE_CALLS,
  HOUR_MS,
  TICK_MS,
  DAY_MS,
  addSpan,
  bundleSlot,
  degradeLadder,
  insightsDayPlan,
  maxShards,
  mergeShards,
  newShard,
  newestChunk,
  nextTickAt,
  plannedCalls,
  plannedPeak,
  removeSpan,
  splitShard,
  tickBoundary,
  trimSpans,
} from '../../src/analytics/insights/plan.ts';

const HOUR = Date.UTC(2026, 11, 14, 10);

describe('insights capacity', () => {
  it('defaults hosted to 5m CORE and self-hosted to 15m', () => {
    expect(defaultInsightsCapacity(false)).toMatchObject({
      scheduledWindow: 150,
      insightsSoftCap: 80,
      catchupPer5Min: 20,
      coreTier: '5m',
      dimsTier: { d1d4: '1h', d5: '30m' },
      bundleSlots: 10,
      autoApprove: true,
      coreDailyRetentionDays: 91,
    });
    expect(defaultInsightsCapacity(true)).toMatchObject({
      coreTier: '15m',
      dimsTier: { d1d4: '1h', d5: '1h' },
      autoApprove: false,
    });
  });

  it('keeps valid fields and replaces each invalid one with its default', () => {
    const capacity = parseInsightsCapacity(
      {
        scheduledWindow: 100,
        insightsSoftCap: 500,
        coreTier: '1d',
        dimsTier: { d1d4: '30m', d5: '5m' },
        bundleSlots: 11,
        paused: 'yes',
        coreDailyRetentionDays: 181,
      },
      false,
    );
    expect(capacity).toMatchObject({
      scheduledWindow: 100,
      // Over the window: the default, capped at the window.
      insightsSoftCap: 80,
      // CORE cannot run daily; DIMS never faster than 15m.
      coreTier: '5m',
      dimsTier: { d1d4: '30m', d5: '30m' },
      bundleSlots: 11,
      paused: false,
      coreDailyRetentionDays: 181,
    });
    expect(parseInsightsCapacity({ scheduledWindow: 1000 }, true).scheduledWindow).toBe(150);
    expect(parseInsightsCapacity('nonsense', true)).toEqual(defaultInsightsCapacity(true));
  });

  it('reads the Ratelimit remaining count by hand and caps a tick at half the window', () => {
    expect(ratelimitRemaining('"default";r=1199;t=1')).toBe(1199);
    expect(ratelimitRemaining('"default"; r = 12 ;t=1')).toBe(12);
    expect(ratelimitRemaining('"default";t=1')).toBeNull();
    expect(ratelimitRemaining('"default";r=-1')).toBeNull();
    expect(ratelimitRemaining(null)).toBeNull();
    expect(tickCallCap({ scheduledWindow: 150 }, 1199)).toEqual({
      cap: 75,
      skipLowLanes: false,
      mode: 'fixed',
    });
    expect(tickCallCap({ scheduledWindow: 150 }, 199).skipLowLanes).toBe(true);
    expect(tickCallCap({ scheduledWindow: 51 }, null).cap).toBe(25);
  });
});

describe('insights job plan', () => {
  it('ticks 2 minutes after each 5-minute boundary', () => {
    expect(tickBoundary(HOUR + 2 * 60_000)).toBe(HOUR);
    expect(tickBoundary(HOUR + 6 * 60_000)).toBe(HOUR);
    expect(tickBoundary(HOUR + 7 * 60_000)).toBe(HOUR + TICK_MS);
    expect(nextTickAt(HOUR + 2 * 60_000)).toBe(HOUR + 7 * 60_000);
    expect(nextTickAt(HOUR + 6 * 60_000 + 59_000)).toBe(HOUR + 7 * 60_000);
  });

  it('spreads bundles over 10 slots and plans the peak of two neighbouring ticks', () => {
    const hosted = defaultInsightsCapacity(false);
    expect([0, 1, 2, 3].map((index) => bundleSlot(index, 4, 10))).toEqual([0, 2, 5, 7]);
    // s = 1: one tick holds CORE + the bundle, its neighbour CORE alone.
    expect(plannedCalls(HOUR, 1, hosted)).toBe(1 + BUNDLE_CALLS);
    expect(plannedCalls(HOUR + TICK_MS, 1, hosted)).toBe(1);
    expect(plannedPeak(HOUR, 1, hosted)).toBe(2 + BUNDLE_CALLS);
    // s = 20: two bundles in each of two neighbouring ticks, plus the 30m D5
    // provisional pass of 4 shards in each of :35 … :55.
    expect(plannedPeak(HOUR, 20, hosted)).toBe(40 + 4 * BUNDLE_CALLS + 8);
    // Self-hosted CORE every 15 minutes: at most one CORE tick per window.
    const selfHosted = defaultInsightsCapacity(true);
    expect(plannedCalls(HOUR + TICK_MS, 1, selfHosted)).toBe(0);
    expect(plannedPeak(HOUR, 1, selfHosted)).toBe(1 + BUNDLE_CALLS);
  });

  it('halves a shard range on the project ID suffix and keeps its watermarks', () => {
    const shard = { ...newShard({ lo: null, hi: null }), coreThrough: HOUR };
    const halves = splitShard(shard);
    expect(halves?.map(({ lo, hi }) => ({ lo, hi }))).toEqual([
      { lo: null, hi: 'proj_i000' },
      { lo: 'proj_i000', hi: null },
    ]);
    expect(halves?.every((half) => half.coreThrough === HOUR)).toBe(true);
    const quarter = splitShard(halves![1]);
    expect(quarter?.map(({ lo, hi }) => ({ lo, hi }))).toEqual([
      { lo: 'proj_i000', hi: 'proj_r000' },
      { lo: 'proj_r000', hi: null },
    ]);
    expect(splitShard({ ...shard, lo: 'proj_0000', hi: 'proj_0001' })).toBeNull();
  });

  it('caps shards where every count up to the cap fits the soft cap and the tick cap', () => {
    const hosted = defaultInsightsCapacity(false);
    /** The busiest tick and window of the day with the ladder a tick runs at `count`. */
    const busiest = (capacity: typeof hosted, count: number) => {
      const plan = insightsDayPlan(capacity, count);
      return {
        peak: degradeLadder(capacity, count).peak,
        tick: Math.max(...plan),
        window: Math.max(...plan.map((calls, tick) => calls + plan.at(tick - 1)!)),
      };
    };
    for (const softCap of [80, 120, 150]) {
      const capacity = { ...hosted, insightsSoftCap: softCap };
      const cap = maxShards(capacity);
      for (let count = 1; count <= cap; count++) {
        const load = busiest(capacity, count);
        expect(load.peak).toBeLessThanOrEqual(softCap);
        expect(load.tick).toBeLessThanOrEqual(75);
        expect(load.window).toBeLessThanOrEqual(150);
      }
    }
    // At the hosted defaults 34 shards stop at ladder step 2 (CORE 15m), whose hour 0 plans
    // 76 calls in one tick; the slowest step would fit.
    expect(maxShards(hosted)).toBe(33);
    expect(busiest(hosted, 34)).toMatchObject({ tick: 76 });
    expect(maxShards({ ...hosted, insightsSoftCap: 10 })).toBe(4);
    expect(maxShards({ ...hosted, insightsSoftCap: 1 })).toBe(1);
  });

  it('joins two shards with the older watermark of each lane and the missed spans of both', () => {
    const left = {
      ...newShard({ lo: null, hi: 'proj_i000' }),
      coreThrough: HOUR,
      coreDone: HOUR,
      settleThrough: HOUR,
      dimsThrough: HOUR,
      dailyThrough: HOUR - 10 * HOUR_MS,
      missingCore: [[HOUR - 2 * HOUR_MS, HOUR - HOUR_MS]] as Array<[number, number]>,
      provisional: { d1d4: 0, d5: HOUR - 30 * 60_000 },
      floors: { 'd1:hourly': 2 },
      quietSince: HOUR - 9 * DAY_MS,
    };
    const right = {
      ...newShard({ lo: 'proj_i000', hi: null }),
      coreThrough: HOUR - TICK_MS,
      coreDone: HOUR - 2 * TICK_MS,
      settleThrough: HOUR - HOUR_MS,
      dimsThrough: HOUR,
      dailyThrough: HOUR - 10 * HOUR_MS,
      missingSettle: [[HOUR - 3 * HOUR_MS, HOUR - 2 * HOUR_MS]] as Array<[number, number]>,
      provisional: { d1d4: 0, d5: HOUR - 90 * 60_000 },
      quietSince: HOUR - 8 * DAY_MS,
    };
    expect(mergeShards(left, right)).toMatchObject({
      lo: null,
      hi: null,
      coreThrough: HOUR - TICK_MS,
      coreDone: HOUR - 2 * TICK_MS,
      settleThrough: HOUR - HOUR_MS,
      dimsThrough: HOUR,
      dailyThrough: HOUR - 10 * HOUR_MS,
      missingCore: [[HOUR - 2 * HOUR_MS, HOUR - HOUR_MS]],
      missingSettle: [[HOUR - 3 * HOUR_MS, HOUR - 2 * HOUR_MS]],
      provisional: { d1d4: 0, d5: HOUR - 90 * 60_000 },
      floors: {},
      quietSince: HOUR - 8 * DAY_MS,
    });
    // A half that never ran makes the joined shard start over.
    expect(mergeShards(left, newShard({ lo: 'proj_i000', hi: null })).coreThrough).toBeNull();
  });

  it('merges, removes, trims and chunks missed spans', () => {
    let spans = addSpan([], [0, 10]);
    spans = addSpan(spans, [20, 30]);
    spans = addSpan(spans, [10, 20]);
    expect(spans).toEqual([[0, 30]]);
    expect(removeSpan(spans, [5, 25])).toEqual([
      [0, 5],
      [25, 30],
    ]);
    expect(trimSpans([[0, 30]], 10)).toEqual({ kept: [[10, 30]], dropped: [[0, 10]] });
    expect(newestChunk([[0, 10 * HOUR_MS]])).toEqual([4 * HOUR_MS, 10 * HOUR_MS]);
    expect(newestChunk([])).toBeNull();
  });
});

describe('CORE query', () => {
  it('reads all projects with forced filters and no alias that names a column', () => {
    const sql = buildCoreQuery({
      dataset: 'void_requests',
      grainSeconds: 300,
      from: new Date(HOUR - 15 * 60_000),
      to: new Date(HOUR),
      shard: { lo: null, hi: null },
    });
    expect(sql).toContain(
      "WHERE blob2 != 'browser' AND double10 = 0 AND timestamp >= toDateTime('2026-12-14 09:45:00') AND timestamp < toDateTime('2026-12-14 10:00:00') GROUP BY",
    );
    expect(sql).toContain('intDiv(toUnixTimestamp(timestamp), 300) * 300 AS c_bucket');
    expect(sql).toContain('quantileExactWeighted(0.95)(double3, _sample_interval) AS m_p95');
    expect(sql).toContain("SUM(if(blob4 = '404', _sample_interval, 0)) AS m_s404");
    expect(sql.endsWith('FORMAT JSON')).toBe(true);
    expect(sql).not.toContain('blob1 >=');
    const aliases = sql
      .split(' AS ')
      .slice(1)
      .map((alias) => alias.split(' ')[0].split(',')[0]);
    expect(aliases.length).toBeGreaterThan(0);
    expect(
      aliases.filter(
        (name) => name.startsWith('blob') || name.startsWith('double') || name === 'timestamp',
      ),
    ).toEqual([]);
    expect(INSIGHT_LATENCY_BOUNDS_MS).toHaveLength(48);
    expect(sql).toContain('SUM(if(double3 < 30000, _sample_interval, 0)) AS h48');
  });

  it('adds the shard range and refuses a bad bound or window', () => {
    const sql = buildCoreQuery({
      dataset: 'void_requests',
      grainSeconds: 3600,
      from: new Date(HOUR - HOUR_MS),
      to: new Date(HOUR),
      shard: { lo: 'proj_i000', hi: 'proj_r000' },
    });
    expect(sql).toContain("AND blob1 >= 'proj_i000' AND blob1 < 'proj_r000' GROUP BY");
    const tick = {
      dataset: 'void_requests',
      grainSeconds: 300 as const,
      from: new Date(HOUR - TICK_MS),
      to: new Date(HOUR),
    };
    const shard = { lo: null, hi: null };
    expect(() => buildCoreQuery({ ...tick, shard: { lo: "proj_' OR 1=1 --", hi: null } })).toThrow(
      TypeError,
    );
    expect(() => buildCoreQuery({ ...tick, dataset: 'void_requests; DROP', shard })).toThrow(
      TypeError,
    );
    expect(() => buildCoreQuery({ ...tick, grainSeconds: 3600, shard })).toThrow(RangeError);
  });

  it('turns the cumulative histogram into per-bin counts and drops non-project rows', () => {
    const row: Record<string, unknown> = {
      c_project: 'proj_aaaaaaaaaaaa',
      c_bucket: String(HOUR / 1000),
      c_type: 'ssr',
      c_deploy: 'v1',
      m_req: 10,
      m_s404: '2',
      m_p50: 3.5,
      m_p95: 'nan',
    };
    INSIGHT_LATENCY_BOUNDS_MS.forEach((bound, index) => {
      row[`h${index + 1}`] = bound <= 1 ? 1 : bound < 5 ? 4 : 9;
    });
    const [parsed, ...rest] = parseCoreRows([row, { ...row, c_project: 'not-a-project' }, null]);
    expect(rest).toEqual([]);
    expect(parsed).toMatchObject({
      projectId: 'proj_aaaaaaaaaaaa',
      bucketStart: HOUR,
      type: 'ssr',
      deployId: 'v1',
      p50: 3.5,
      p95: null,
    });
    expect(parsed.measures.s404).toBe(2);
    expect(parsed.bins).toHaveLength(INSIGHT_LATENCY_BIN_COUNT);
    expect(parsed.bins.reduce((sum, count) => sum + count, 0)).toBe(10);
    expect(parsed.bins[0]).toBe(1);
    expect(parsed.bins.at(-1)).toBe(1);
  });
});
