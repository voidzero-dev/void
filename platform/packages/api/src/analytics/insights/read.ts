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
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import { DIM_OF_LIST } from './dims-writer.ts';
import type { ListRange } from './dims-writer.ts';
import { emptyListBody, LIST_SPECS, mergeListSources, readStoredSet } from './lists.ts';
import type { InsightListBody, InsightListName, ListLimit, ListSource } from './lists.ts';
import { DAY_MS, HOUR_MS } from './plan.ts';

export type InsightRange = '24h' | '7d' | ListRange;

export type InsightListRead = Readonly<{
  projectId: string;
  list: InsightListName;
  range: InsightRange;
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
export const LIST_CACHE_TTL_MS = 60_000;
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

function sourcesOf(name: InsightListName, rows: ReadonlyArray<DimsRead>): Array<ListSource> {
  const spec = LIST_SPECS[name];
  return rows.flatMap((row) => {
    const source = readStoredSet(spec, row.entries, row.other);
    return source ? [source] : [];
  });
}

async function readUncached(db: DbOrTx, input: InsightListRead): Promise<InsightListResult> {
  const spec = LIST_SPECS[input.list];
  const hostFiltered = Boolean(input.host) && spec.hostColumn !== null;
  const limit = input.limit ?? spec.daily;
  const hour = Math.floor(input.now / HOUR_MS) * HOUR_MS;
  const today = Math.floor(input.now / DAY_MS) * DAY_MS;
  if (input.minimal && spec.minimalHidden) {
    return {
      body: emptyListBody(spec),
      hidden: true,
      source: 'merged',
      hostFiltered,
      provisional: false,
      dataThrough: input.now,
    };
  }
  const dim = DIM_OF_LIST[input.list];
  const merge = (rows: ReadonlyArray<DimsRead>, dataThrough: number): InsightListResult => ({
    body: mergeListSources(spec, sourcesOf(input.list, rows), { limit, host: input.host }),
    hidden: false,
    source: 'merged',
    hostFiltered,
    provisional: rows.some((row) => row.provisional),
    dataThrough,
  });
  if (input.range === '24h') {
    const rows = await dimsRows(
      db,
      input.projectId,
      dim,
      '1h',
      hour - 23 * HOUR_MS,
      hour + HOUR_MS,
    );
    return merge(rows, input.now);
  }
  if (input.range === '7d') {
    const [days, hours] = await Promise.all([
      dimsRows(db, input.projectId, dim, '1d', today - 6 * DAY_MS, today),
      dimsRows(db, input.projectId, dim, '1h', today - 6 * DAY_MS, hour + HOUR_MS),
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
    const result = merge([...days, ...kept], input.now);
    return fallback ? { ...result, provisional: true } : result;
  }
  const range = input.range;
  const stored = await db.execute<{ body: unknown; data_through: string | Date }>(sql`
    SELECT body, data_through FROM insight_lists
    WHERE project_id = ${input.projectId} AND list = ${input.list} AND range = ${range}`);
  const row = stored.rows[0];
  const body = row ? readStoredBody(input.list, row.body) : null;
  if (row && body) {
    return {
      body: mergeListSources(
        spec,
        [{ rows: body.rows, floor: body.floor, complete: body.complete, other: body.other }],
        { limit, host: input.host },
      ),
      hidden: false,
      source: 'prebuilt',
      hostFiltered,
      provisional: false,
      dataThrough: new Date(row.data_through).getTime(),
    };
  }
  // Before the first daily build: merge the 1d rows now.
  const days = range === '30d' ? 30 : 90;
  return merge(await dimsRows(db, input.projectId, dim, '1d', today - days * DAY_MS, today), today);
}

/** A stored 30d/90d body, or `null` when it does not have the list's shape. */
function readStoredBody(name: InsightListName, value: unknown): InsightListBody | null {
  const source = readStoredSet(LIST_SPECS[name], { [name]: value }, null);
  if (!source || typeof value !== 'object' || value === null) {
    return null;
  }
  const other = (value as Record<string, unknown>).other;
  return {
    ...emptyListBody(LIST_SPECS[name]),
    rows: source.rows.map((entry) => [...entry]),
    floor: source.floor,
    complete: source.complete,
    other:
      Array.isArray(other) && other.every((cell) => typeof cell === 'number') ? [...other] : null,
  };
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
  while (cache.size > LIST_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
  return value;
}
