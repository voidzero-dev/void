/**
 * Read-time lists (design doc 0101 D12): 24h and 7d lists are merged from
 * `insight_dims` when they are read; 30d and 90d take their closed days from
 * `insight_lists`, or the same merge over 1d rows when no list was built for
 * today. Results are kept for 60 s per isolate. No Cloudflare call, no read budget.
 *
 * Each list covers the window the series use (`rangeStart`):
 *
 *   24h  hourly dims of the last 24 hours (the current hour is provisional)
 *   7d   6 closed days (1d dims) + today's hourly dims; a closed day without its 1d
 *        row yet (before its daily pass) is read from its hourly dims, provisional
 *   30d  insight_lists(30d) built for today (29 closed days) + today's hourly dims,
 *        else the 7d merge over 29 closed days
 *   90d  the same with 89 closed days
 *
 * The merge reads 1d rows in parts (`dimsParts`) and folds each into the list so far.
 */
import { VISIT_RANGES } from '@void/edge/visit-analytics';
import type { VisitRangeId } from '@void/edge/visit-analytics';
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import { DIM_OF_LIST, dimsParts } from './dims-writer.ts';
import {
  emptyListBody,
  foldListSources,
  LIST_SPECS,
  mergeListSources,
  readStoredSet,
} from './lists.ts';
import type { InsightListBody, InsightListName, ListLimit, ListSource } from './lists.ts';
import { DAY_MS, HOUR_MS } from './plan.ts';

type InsightListRead = Readonly<{
  projectId: string;
  list: InsightListName;
  range: VisitRangeId;
  now: number;
  /** Keep only this host's entries (lists with a host column). */
  host?: string | null;
  /** `PLATFORM_RUNTIME_LOGS=minimal`: lists with paths or referrers are hidden, even stored ones. */
  minimal: boolean;
  /** Entries to keep; the list's daily K by default. */
  limit?: ListLimit;
}>;

export type InsightListResult = Readonly<{
  body: InsightListBody;
  /** Hidden in minimal mode. */
  hidden: boolean;
  /** `merged` at read time, or `prebuilt` from `insight_lists`. */
  source: 'merged' | 'prebuilt';
  /** The host filter applied (D5 lists have no host). */
  hostFiltered: boolean;
  /** Some merged bucket is provisional (a partial hour). */
  provisional: boolean;
  /** End of the data the list covers (epoch ms). */
  dataThrough: number;
}>;

/** 60 s per isolate, at most this many results. */
const LIST_CACHE_TTL_MS = 60_000;
const LIST_CACHE_MAX = 500;
const cache = new Map<string, { at: number; value: InsightListResult }>();

/** Empties the read cache (tests). */
export function clearInsightListCache(): void {
  cache.clear();
}

/**
 * Where a range starts: 24h at the hour 23 hours before the current one, a longer
 * range at the UTC day N - 1 days before today. Hourly dims are kept 25 h, so a
 * longer range holds whole days; the series and the lists both start here.
 */
export function rangeStart(range: VisitRangeId, now: number): number {
  const span = VISIT_RANGES[range].buckets * VISIT_RANGES[range].bucketSeconds * 1000;
  const unit = span > DAY_MS ? DAY_MS : HOUR_MS;
  return Math.floor(now / unit) * unit - span + unit;
}

type DimsRead = {
  bucket_start: string | Date;
  entries: unknown;
  other: unknown;
  provisional: boolean;
};

async function dimsRows(
  db: DbOrTx,
  projectId: string,
  dim: string,
  grain: '1h' | '1d',
  from: number,
  to: number,
): Promise<Array<DimsRead>> {
  const result = await db.execute<DimsRead>(sql`
    SELECT bucket_start, entries, other, provisional FROM insight_dims
    WHERE project_id = ${projectId} AND dim = ${dim} AND grain = ${grain}
      AND bucket_start >= ${new Date(from).toISOString()}::timestamptz
      AND bucket_start < ${new Date(to).toISOString()}::timestamptz`);
  return result.rows;
}

async function readUncached(db: DbOrTx, input: InsightListRead): Promise<InsightListResult> {
  const spec = LIST_SPECS[input.list];
  const hostFiltered = Boolean(input.host) && spec.hostColumn !== null;
  const options = { limit: input.limit ?? spec.daily, host: input.host };
  const hour = Math.floor(input.now / HOUR_MS) * HOUR_MS;
  const today = Math.floor(input.now / DAY_MS) * DAY_MS;
  const result = (
    body: InsightListBody,
    source: InsightListResult['source'],
    provisional: boolean,
    dataThrough: number,
    hidden = false,
  ): InsightListResult => ({ body, hidden, source, hostFiltered, provisional, dataThrough });
  if (input.minimal && spec.minimalHidden) {
    return result(emptyListBody(spec), 'merged', false, input.now, true);
  }
  const rows = (grain: '1h' | '1d', from: number, to: number) =>
    dimsRows(db, input.projectId, DIM_OF_LIST[input.list], grain, from, to);
  const merge = (
    read: ReadonlyArray<DimsRead>,
    provisional = false,
    base: ListSource | null = null,
    source: InsightListResult['source'] = 'merged',
  ) => {
    const sources = read.flatMap((row) => readStoredSet(spec, row.entries, row.other) ?? []);
    return result(
      mergeListSources(spec, base ? [base, ...sources] : sources, options),
      source,
      provisional || read.some((row) => row.provisional),
      input.now,
    );
  };
  const start = rangeStart(input.range, input.now);
  if (input.range === '24h') {
    return merge(await rows('1h', start, hour + HOUR_MS));
  }
  if (input.range !== '7d') {
    const stored = await db.execute<{ body: unknown; data_through: string | Date }>(sql`
      SELECT body, data_through FROM insight_lists
      WHERE project_id = ${input.projectId} AND list = ${input.list} AND range = ${input.range}`);
    const row = stored.rows[0];
    const set = row ? readStoredSet(spec, { [input.list]: row.body }, null) : null;
    // A stored list holds the closed days before the day it was built for, so only one
    // built for today fits the window. An older one (a project gone quiet, today's
    // rebuild not run yet) is skipped for the merge below.
    if (row && set && new Date(row.data_through).getTime() === today) {
      // A stored `other` that is not all numbers reads as unknown (`null`).
      const other = (row.body as { other?: unknown }).other;
      const source: ListSource = {
        ...set,
        other:
          Array.isArray(other) && other.every((cell) => typeof cell === 'number') ? other : null,
      };
      return merge(await rows('1h', today, hour + HOUR_MS), false, source, 'prebuilt');
    }
  }
  // Closed days are read in parts and folded as they come, so up to 89 days of 1d
  // rows are never held at once.
  const daily = new Set<number>();
  let days: InsightListBody | null = null;
  let provisional = false;
  const parts = dimsParts(db, {
    projectId: input.projectId,
    grain: '1d',
    from: start,
    to: today,
    dim: DIM_OF_LIST[input.list],
  });
  for await (const part of parts) {
    for (const row of part) {
      daily.add(new Date(row.bucket_start).getTime());
      provisional ||= row.provisional;
    }
    const sources = part.flatMap((row) => readStoredSet(spec, row.entries, row.other) ?? []);
    days = foldListSources(spec, days, sources, options);
  }
  const hours = await rows('1h', start, hour + HOUR_MS);
  // 1d rows win their day; hourly rows count for today and any closed day without one.
  const kept = hours.filter((row) => {
    const day = Math.floor(new Date(row.bucket_start).getTime() / DAY_MS) * DAY_MS;
    if (day >= today) {
      return true;
    }
    if (daily.has(day)) {
      return false;
    }
    provisional = true;
    return true;
  });
  return merge(kept, provisional, days, 'merged');
}

/** One list for one range, from Postgres, cached for 60 s. */
export async function readInsightList(
  db: DbOrTx,
  input: InsightListRead,
): Promise<InsightListResult> {
  const key = JSON.stringify([
    input.projectId,
    input.list,
    input.range,
    input.host ?? null,
    input.minimal,
    input.limit ?? null,
  ]);
  const hit = cache.get(key);
  if (hit && input.now - hit.at < LIST_CACHE_TTL_MS && input.now >= hit.at) {
    return hit.value;
  }
  const value = await readUncached(db, input);
  cache.delete(key);
  cache.set(key, { at: input.now, value });
  // One entry is added per call, so dropping the oldest keeps the bound.
  if (cache.size > LIST_CACHE_MAX) {
    cache.delete(cache.keys().next().value as string);
  }
  return value;
}
