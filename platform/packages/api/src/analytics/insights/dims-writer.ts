/**
 * Postgres side of DIMS and the daily job (design doc 0107 "storage").
 *
 * - `writeDimsRecords`: upsert per (project, grain, bucket, dim), JOIN projects
 *   (only active projects), `IS DISTINCT FROM` guard, and a provisional row
 *   never replaces an exact one, nor a provisional one that covers more.
 * - `rebuildProjectLists`: 30d/90d `insight_lists` from 1d dims, with a hash skip.
 * - `pruneInsights` and `stripMinimalInsights`: retention and minimal mode.
 * - `findNewProjects`: projects whose first core row is recent.
 */
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { CACHE_MAX_BODY_BYTES } from '../../cloudflare-read-budget-store.ts';
import type { Db, DbOrTx } from '../../db.ts';
import type { ShardRange } from './core-query.ts';
import { identifiers, shardBounds } from './core-writer.ts';
import { FAMILY_DIM } from './dims-query.ts';
import {
  emptyListBody,
  fitListBody,
  LIST_NAMES,
  LIST_SPECS,
  finishFold,
  foldListSources,
  readStoredSet,
} from './lists.ts';
import type { DimsRecord, InsightListBody, InsightListName } from './lists.ts';
import { DAY_MS, HOUR_MS } from './plan.ts';

/** Records per INSERT statement, and the JSON size a statement may carry. */
const RECORDS_PER_STATEMENT = 200;
const BYTES_PER_STATEMENT = 2 * 1024 * 1024;

type DimsWrite = Readonly<{
  grain: '1h' | '1d';
  bucketStart: number;
  /** End of the window the records cover (epoch ms). */
  through: number;
  provisional: boolean;
  source: 'hourly' | 'daily_pass' | 'merged';
}>;

/**
 * The `host_totals` key that holds the end of the window a row covers. A host never starts
 * with `$`, and host total readers take arrays only, so the number is never read as a host.
 */
export const DIMS_THROUGH_KEY = '$through';

/** A row's covered-through time in SQL; 0 when it has none. */
function throughOf(table: string): string {
  const cell = `${table}.host_totals -> '${DIMS_THROUGH_KEY}'`;
  return `(CASE WHEN jsonb_typeof(${cell}) = 'number' THEN (${cell})::text::float8 ELSE 0 END)`;
}

const DIMS_COMPARED = [
  'entries',
  'host_totals',
  'other',
  'floor',
  'complete',
  'provisional',
  'source',
];
const DIMS_COLUMNS = ['project_id', 'grain', 'bucket_start', 'dim', ...DIMS_COMPARED];

async function upsertDimsChunk(tx: DbOrTx, json: string): Promise<number> {
  const result = await tx.execute<{ project_id: string }>(sql`
    INSERT INTO insight_dims (${identifiers(DIMS_COLUMNS)}, "updated_at")
    SELECT ${identifiers(DIMS_COLUMNS, 'v')}, now()
    FROM jsonb_to_recordset(${json}::jsonb) AS v(project_id text, grain text,
      bucket_start timestamptz, dim text, entries jsonb, host_totals jsonb, other jsonb,
      floor float8, complete boolean, provisional boolean, source text)
    JOIN projects p ON p.id = v.project_id AND p.status = 'active'
    ON CONFLICT ("project_id", "grain", "bucket_start", "dim") DO UPDATE SET
      ${sql.raw(DIMS_COMPARED.map((name) => `"${name}" = excluded."${name}"`).join(', '))},
      "updated_at" = now()
    WHERE (NOT excluded.provisional OR (insight_dims.provisional
        AND ${sql.raw(throughOf('excluded'))} >= ${sql.raw(throughOf('insight_dims'))}))
      AND (${identifiers(DIMS_COMPARED, 'insight_dims')})
        IS DISTINCT FROM (${identifiers(DIMS_COMPARED, 'excluded')})
    RETURNING insight_dims.project_id`);
  return result.rows.length;
}

/**
 * Upserts one dims record per project in one transaction; returns how many
 * rows were inserted or changed. No records: no query. A provisional pass
 * replaces a provisional row only when it covers at least as much: a deploy
 * boost reads up to the current boundary, an ordinary D5 pass of a later
 * shard slot only up to its checkpoint.
 */
export async function writeDimsRecords(
  db: Db,
  write: DimsWrite,
  records: Iterable<DimsRecord>,
): Promise<number> {
  const bucket = new Date(write.bucketStart).toISOString();
  const chunks: Array<string> = [];
  let current: Array<string> = [];
  let bytes = 0;
  for (const record of records) {
    const json = JSON.stringify({
      project_id: record.projectId,
      grain: write.grain,
      bucket_start: bucket,
      dim: record.dim,
      entries: record.entries,
      host_totals: { ...record.hostTotals, [DIMS_THROUGH_KEY]: write.through },
      other: record.other,
      floor: record.floor,
      complete: record.complete,
      provisional: write.provisional,
      source: write.source,
    });
    if (
      current.length > 0 &&
      (current.length >= RECORDS_PER_STATEMENT || bytes + json.length > BYTES_PER_STATEMENT)
    ) {
      chunks.push(`[${current.join(',')}]`);
      current = [];
      bytes = 0;
    }
    current.push(json);
    bytes += json.length;
  }
  if (current.length > 0) {
    chunks.push(`[${current.join(',')}]`);
  }
  if (chunks.length === 0) {
    return 0;
  }
  return db.transaction(async (tx) => {
    let written = 0;
    for (const chunk of chunks) {
      written += await upsertDimsChunk(tx, chunk);
    }
    return written;
  });
}

// ---------------------------------------------------------------------------
// New projects.
// ---------------------------------------------------------------------------

/**
 * Of `ids`, the projects whose earliest `insight_core` row starts at or after
 * `since`, with that start. Older projects have history and need no
 * new-project pass.
 */
export async function findNewProjects(
  db: DbOrTx,
  ids: ReadonlyArray<string>,
  since: number,
): Promise<Array<{ id: string; firstSeen: number }>> {
  const found: Array<{ id: string; firstSeen: number }> = [];
  for (let start = 0; start < ids.length; start += 1000) {
    const chunk = ids.slice(start, start + 1000);
    const result = await db.execute<{ project_id: string; first: string | Date }>(sql`
      SELECT project_id, min(bucket_start) AS first FROM insight_core
      WHERE project_id IN (${sql.join(
        chunk.map((id) => sql`${id}`),
        sql`, `,
      )})
      GROUP BY project_id
      HAVING min(bucket_start) >= ${new Date(since).toISOString()}::timestamptz`);
    for (const row of result.rows) {
      found.push({ id: row.project_id, firstSeen: new Date(row.first).getTime() });
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// 30d / 90d lists.
// ---------------------------------------------------------------------------

/** Closed days a stored list holds: the range but today, which the read adds from 1h rows. */
const LIST_RANGES = { '30d': 29, '90d': 89 } as const;
export type ListRange = keyof typeof LIST_RANGES;

/** One `insight_dims` row as the list reads see it. */
export type DimsPartRow = {
  bucket_start: string | Date;
  dim: string;
  entries: unknown;
  other: unknown;
  provisional: boolean;
};

/**
 * Stored JSON one part of a long dims read may carry (`pg_column_size`, so
 * compressed bytes). A 90-day read of a busy project is many MB of JSON; read whole,
 * its parsed rows can outgrow a Worker's memory.
 */
const DIMS_PART_BYTES = 1024 * 1024;

/**
 * Reads the dims rows of one project in key order, in parts of about
 * `DIMS_PART_BYTES` (at least one row each). The caller folds a part before the
 * next is read, so it holds one part at a time.
 */
export async function* dimsParts(
  db: DbOrTx,
  where: Readonly<{
    projectId: string;
    grain: '1h' | '1d';
    from: number;
    to: number;
    dim?: string;
  }>,
): AsyncGenerator<ReadonlyArray<DimsPartRow>> {
  let after: DimsPartRow | undefined;
  for (;;) {
    const result = await db.execute<DimsPartRow>(sql`
      SELECT bucket_start, dim, entries, other, provisional FROM (
        SELECT bucket_start, dim, entries, other, provisional,
          pg_column_size(entries) + pg_column_size(other) AS size,
          sum(pg_column_size(entries) + pg_column_size(other))
            OVER (ORDER BY bucket_start, dim) AS upto
        FROM insight_dims
        WHERE project_id = ${where.projectId} AND grain = ${where.grain}
          AND bucket_start >= ${new Date(where.from).toISOString()}::timestamptz
          AND bucket_start < ${new Date(where.to).toISOString()}::timestamptz
          ${where.dim === undefined ? sql`` : sql`AND dim = ${where.dim}`}
          ${
            after === undefined
              ? sql``
              : sql`AND (bucket_start, dim) > (${new Date(after.bucket_start).toISOString()}::timestamptz, ${after.dim})`
          }
      ) part
      WHERE upto - size < ${DIMS_PART_BYTES}
      ORDER BY bucket_start, dim`);
    if (result.rows.length === 0) {
      return;
    }
    yield result.rows;
    after = result.rows.at(-1);
  }
}

/** SHA-256 of a body, as hex. */
async function hashListBody(body: InsightListBody): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(body)),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The `insight_dims.dim` each list is stored in. */
export const DIM_OF_LIST = Object.fromEntries(
  LIST_NAMES.map((name) => [name, FAMILY_DIM[LIST_SPECS[name].family]]),
) as Readonly<Record<InsightListName, string>>;

/**
 * Rebuilds the 30d and 90d lists of up to `limit` projects in `range` whose
 * id sorts after `after`, from 1d dims rows of the 29 or 89 days before `dayEnd`.
 * Each project is read in parts (`dimsParts`) and written before the next, so a
 * round holds one project's lists at a time. A list whose hash and day are
 * unchanged is not written. `minimal` leaves out lists with paths or referrers.
 */
export async function rebuildProjectLists(
  db: Db,
  input: Readonly<{
    range: ShardRange;
    dayEnd: number;
    after: string | null;
    limit: number;
    minimal: boolean;
    tier: string;
  }>,
): Promise<{ projects: number; written: number; last: string | null }> {
  const since = new Date(input.dayEnd - LIST_RANGES['90d'] * DAY_MS).toISOString();
  const until = new Date(input.dayEnd).toISOString();
  const projectRows = await db.execute<{ project_id: string }>(sql`
    SELECT d.project_id FROM insight_dims d
    JOIN projects p ON p.id = d.project_id AND p.status = 'active'
    WHERE d.grain = '1d' AND d.bucket_start >= ${since}::timestamptz AND d.bucket_start < ${until}::timestamptz
      ${shardBounds(input.range, sql.raw('d.project_id'))}
      ${input.after === null ? sql`` : sql`AND d.project_id COLLATE "C" > ${input.after}`}
    GROUP BY d.project_id
    ORDER BY d.project_id COLLATE "C"
    LIMIT ${input.limit}`);
  const ids = projectRows.rows.map((row) => row.project_id);
  if (ids.length === 0) {
    return { projects: 0, written: 0, last: null };
  }
  const names = LIST_NAMES.filter((name) => !(input.minimal && LIST_SPECS[name].minimalHidden));
  const generatedAt = new Date().toISOString();
  let written = 0;
  for (const id of ids) {
    const bodies = new Map<string, InsightListBody>();
    // One dim at a time, so at most its lists (2 per range) are being folded.
    for (const dim of new Set(names.map((name) => DIM_OF_LIST[name]))) {
      const lists = names.filter((name) => DIM_OF_LIST[name] === dim);
      const folds = new Map<string, InsightListBody>();
      const parts = dimsParts(db, {
        projectId: id,
        grain: '1d',
        from: input.dayEnd - LIST_RANGES['90d'] * DAY_MS,
        to: input.dayEnd,
        dim,
      });
      for await (const part of parts) {
        for (const [range, days] of Object.entries(LIST_RANGES)) {
          const from = input.dayEnd - days * DAY_MS;
          const rows = part.filter((row) => new Date(row.bucket_start).getTime() >= from);
          for (const name of lists) {
            const spec = LIST_SPECS[name];
            const sources = rows.flatMap(
              (row) => readStoredSet(spec, row.entries, row.other) ?? [],
            );
            const key = `${range}:${name}`;
            folds.set(
              key,
              foldListSources(spec, folds.get(key) ?? null, sources, { limit: spec.daily }),
            );
          }
        }
      }
      for (const range of Object.keys(LIST_RANGES)) {
        for (const name of lists) {
          const spec = LIST_SPECS[name];
          const fold = folds.get(`${range}:${name}`);
          if (fold) {
            const body = finishFold(spec, fold, { limit: spec.daily });
            // A list kept whole (crawlers) is never cut, as in a fold: the Bots report
            // totals every row, and its keys (labels, groups, classes, statuses) are bounded.
            bodies.set(
              `${range}:${name}`,
              spec.daily.kind === 'all' ? body : fitListBody(spec, body, CACHE_MAX_BODY_BYTES),
            );
          }
        }
      }
    }
    const records = await Promise.all(
      Object.keys(LIST_RANGES).flatMap((range) =>
        names.map(async (name) => {
          const body = bodies.get(`${range}:${name}`) ?? emptyListBody(LIST_SPECS[name]);
          return {
            project_id: id,
            list: name,
            range,
            body,
            generated_at: generatedAt,
            data_through: until,
            tier: input.tier,
            estimated: !body.complete,
            body_hash: await hashListBody(body),
          };
        }),
      ),
    );
    const result = await db.execute<{ project_id: string }>(sql`
      INSERT INTO insight_lists ("project_id", "list", "range", "body", "generated_at",
        "data_through", "tier", "estimated", "body_hash")
      SELECT v.project_id, v.list, v.range, v.body, v.generated_at, v.data_through, v.tier,
        v.estimated, v.body_hash
      FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS v(project_id text, list text,
        range text, body jsonb, generated_at timestamptz, data_through timestamptz, tier text,
        estimated boolean, body_hash text)
      JOIN projects p ON p.id = v.project_id AND p.status = 'active'
      ON CONFLICT ("project_id", "list", "range") DO UPDATE SET
        "body" = excluded."body", "generated_at" = excluded."generated_at",
        "data_through" = excluded."data_through", "tier" = excluded."tier",
        "estimated" = excluded."estimated", "body_hash" = excluded."body_hash"
      WHERE insight_lists.body_hash IS DISTINCT FROM excluded.body_hash
        -- A new day moves data_through even when the body is the same, so reads keep using it.
        OR insight_lists.data_through IS DISTINCT FROM excluded.data_through
      RETURNING insight_lists.project_id`);
    written += result.rows.length;
  }
  return { projects: ids.length, written, last: ids.at(-1) ?? null };
}

// ---------------------------------------------------------------------------
// Retention and minimal mode.
// ---------------------------------------------------------------------------

/** Rows one DELETE removes (security/maintenance.ts pattern). */
export const PRUNE_BATCH = 5000;

export const CORE_RETENTION_MS = { '5m': 26 * HOUR_MS, '1h': 8 * DAY_MS } as const;
const DIMS_RETENTION_MS = { '1h': 25 * HOUR_MS, '1d': 91 * DAY_MS } as const;

/**
 * One batch of each expired grain. Returns the rows removed; a result of
 * `PRUNE_BATCH` or more for any step means there may be more.
 */
export async function pruneInsights(
  db: DbOrTx,
  now: number,
  coreDailyRetentionDays: number,
): Promise<{ deleted: number; more: boolean }> {
  const steps: Array<SQL> = [];
  const coreCutoffs: Array<[string, number]> = [
    ['5m', now - CORE_RETENTION_MS['5m']],
    ['1h', now - CORE_RETENTION_MS['1h']],
    ['1d', now - coreDailyRetentionDays * DAY_MS],
  ];
  for (const [grain, cutoff] of coreCutoffs) {
    steps.push(sql`DELETE FROM insight_core WHERE (project_id, grain, bucket_start, type, deploy_id) IN (
      SELECT project_id, grain, bucket_start, type, deploy_id FROM insight_core
      WHERE grain = ${grain} AND bucket_start < ${new Date(cutoff).toISOString()}::timestamptz
      LIMIT ${PRUNE_BATCH}) RETURNING project_id`);
  }
  for (const [grain, age] of Object.entries(DIMS_RETENTION_MS)) {
    steps.push(sql`DELETE FROM insight_dims WHERE (project_id, grain, bucket_start, dim) IN (
      SELECT project_id, grain, bucket_start, dim FROM insight_dims
      WHERE grain = ${grain} AND bucket_start < ${new Date(now - age).toISOString()}::timestamptz
      LIMIT ${PRUNE_BATCH}) RETURNING project_id`);
  }
  // Lists of a project with no 1d row in the rebuild's range: the rebuild no longer
  // reaches them, and the read skips a list not built for today.
  const listsFrom = Math.floor(now / DAY_MS) * DAY_MS - LIST_RANGES['90d'] * DAY_MS;
  steps.push(sql`DELETE FROM insight_lists WHERE (project_id, list, range) IN (
    SELECT l.project_id, l.list, l.range FROM insight_lists l
    WHERE NOT EXISTS (
      SELECT 1 FROM insight_dims d
      WHERE d.project_id = l.project_id AND d.grain = '1d'
        AND d.bucket_start >= ${new Date(listsFrom).toISOString()}::timestamptz)
    LIMIT ${PRUNE_BATCH}) RETURNING project_id`);
  let deleted = 0;
  let more = false;
  for (const step of steps) {
    const result = await db.execute<{ project_id: string }>(step);
    deleted += result.rows.length;
    more ||= result.rows.length >= PRUNE_BATCH;
  }
  return { deleted, more };
}

const HIDDEN_LISTS = LIST_NAMES.filter((name) => LIST_SPECS[name].minimalHidden);

/** Rows one minimal-mode strip statement changes, and statements one call runs. */
const STRIP_BATCH = 1000;
const STRIP_ROUNDS = 10;

/**
 * Minimal mode was seen: strips stored sets with paths or referrers from dims
 * rows (pages, sources and paths whole; the bots label × path set) and
 * deletes those lists. Each statement changes at most `batch` rows and one call
 * runs at most `rounds` statements (10,000 rows by default), so a large backlog
 * never holds one alarm in a single long UPDATE. `more` says a backlog is left.
 */
export async function stripMinimalInsights(
  db: DbOrTx,
  options: { batch?: number; rounds?: number } = {},
): Promise<{ changed: number; more: boolean }> {
  const batch = options.batch ?? STRIP_BATCH;
  let rounds = options.rounds ?? STRIP_ROUNDS;
  const bots = sql.raw(
    HIDDEN_LISTS.filter((name) => DIM_OF_LIST[name] === 'bots')
      .map((name) => `'${name}'`)
      .join(', '),
  );
  const steps = [
    sql`UPDATE insight_dims SET entries = '{}'::jsonb, other = '{}'::jsonb, floor = 0, complete = true,
      updated_at = now()
    WHERE (project_id, grain, bucket_start, dim) IN (
      SELECT project_id, grain, bucket_start, dim FROM insight_dims
      WHERE dim IN ('pages', 'sources', 'paths') AND (entries <> '{}'::jsonb OR other <> '{}'::jsonb)
      LIMIT ${batch})
    RETURNING project_id`,
    sql`UPDATE insight_dims SET entries = entries - ARRAY[${bots}]::text[],
      other = other - ARRAY[${bots}]::text[], updated_at = now()
    WHERE (project_id, grain, bucket_start, dim) IN (
      SELECT project_id, grain, bucket_start, dim FROM insight_dims
      WHERE dim = 'bots' AND (entries ?| ARRAY[${bots}]::text[] OR other ?| ARRAY[${bots}]::text[])
      LIMIT ${batch})
    RETURNING project_id`,
    sql`DELETE FROM insight_lists WHERE (project_id, list, range) IN (
      SELECT project_id, list, range FROM insight_lists
      WHERE list IN (${sql.raw(HIDDEN_LISTS.map((name) => `'${name}'`).join(', '))})
      LIMIT ${batch})
    RETURNING project_id`,
  ];
  let changed = 0;
  for (const step of steps) {
    // A changed row no longer matches its statement, so each round moves on.
    let rows = batch;
    while (rows >= batch) {
      if (rounds === 0) {
        return { changed, more: true };
      }
      rounds--;
      rows = (await db.execute<{ project_id: string }>(step)).rows.length;
      changed += rows;
    }
  }
  return { changed, more: false };
}
