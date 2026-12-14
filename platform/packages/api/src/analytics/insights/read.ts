/**
 * Read-time lists (design doc 0101 D12): 24h and 7d lists are merged from
 * `insight_dims` when they are read; 30d and 90d come from `insight_lists`,
 * or the same merge over 1d rows until the first daily build. Results are
 * kept for 60 s per isolate. No Cloudflare call, no read budget.
 *
 *   24h  hourly dims of the last 24 hours (the current hour is provisional)
 *   7d   6 closed days (1d dims) + today's hourly dims; a closed day without its 1d
 *        row yet (before its daily pass) is read from its hourly dims, provisional
 *   30d  insight_lists(30d), else 30 closed days of 1d dims
 *   90d  insight_lists(90d), else 90 closed days of 1d dims
 */
import type { VisitRangeId } from '@void/edge/visit-analytics';
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import { DIM_OF_LIST } from './dims-writer.ts';
import { emptyListBody, LIST_SPECS, mergeListSources, readStoredSet } from './lists.ts';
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
  const merge = (read: ReadonlyArray<DimsRead>, dataThrough: number, provisional = false) => {
    const sources = read.flatMap((row) => readStoredSet(spec, row.entries, row.other) ?? []);
    return result(
      mergeListSources(spec, sources, options),
      'merged',
      provisional || read.some((row) => row.provisional),
      dataThrough,
    );
  };
  if (input.range === '24h') {
    return merge(await rows('1h', hour - 23 * HOUR_MS, hour + HOUR_MS), input.now);
  }
  if (input.range === '7d') {
    const [days, hours] = await Promise.all([
      rows('1d', today - 6 * DAY_MS, today),
      rows('1h', today - 6 * DAY_MS, hour + HOUR_MS),
    ]);
    // 1d rows win their day; hourly rows count for today and any closed day without one.
    const daily = new Set(days.map((row) => new Date(row.bucket_start).getTime()));
    let fallback = false;
    const kept = hours.filter((row) => {
      const day = Math.floor(new Date(row.bucket_start).getTime() / DAY_MS) * DAY_MS;
      if (day >= today) {
        return true;
      }
      if (daily.has(day)) {
        return false;
      }
      fallback = true;
      return true;
    });
    return merge([...days, ...kept], input.now, fallback);
  }
  const stored = await db.execute<{ body: unknown; data_through: string | Date }>(sql`
    SELECT body, data_through FROM insight_lists
    WHERE project_id = ${input.projectId} AND list = ${input.list} AND range = ${input.range}`);
  const row = stored.rows[0];
  const set = row ? readStoredSet(spec, { [input.list]: row.body }, null) : null;
  if (row && set) {
    // A stored `other` that is not all numbers reads as unknown (`null`).
    const other = (row.body as { other?: unknown }).other;
    const source: ListSource = {
      ...set,
      other: Array.isArray(other) && other.every((cell) => typeof cell === 'number') ? other : null,
    };
    const dataThrough = new Date(row.data_through).getTime();
    return result(mergeListSources(spec, [source], options), 'prebuilt', false, dataThrough);
  }
  // Before the first daily build: merge the 1d rows now.
  return merge(await rows('1d', today - (input.range === '30d' ? 30 : 90) * DAY_MS, today), today);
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
