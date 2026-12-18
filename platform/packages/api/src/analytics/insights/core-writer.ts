/**
 * Writes CORE/SETTLE rows to `insight_core` (design doc 0107 D12), and adds
 * hourly rows into 1d rows.
 *
 * - JOIN projects: rows for unknown, deleted or deleting projects are dropped.
 * - The upsert updates a row only when a measure changed
 *   (`WHERE (…) IS DISTINCT FROM (…)`), so re-sending an unchanged overlap
 *   bucket writes no tuple.
 * - Every batch of one shard goes in one transaction; the caller advances its
 *   watermark only after it commits.
 */
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Db, DbOrTx } from '../../db.ts';
import type { InsightCoreGrain } from '../schema.ts';
import { CORE_MEASURES } from './core-query.ts';
import type { CoreRow, ShardRange } from './core-query.ts';
import { DAY_MS } from './plan.ts';

/** Rows per INSERT statement; one JSON parameter each. */
const ROWS_PER_STATEMENT = 500;

const KEY_COLUMNS = ['project_id', 'grain', 'bucket_start', 'type', 'deploy_id'];
const COMPARED_COLUMNS = [...CORE_MEASURES, 'p50_ms', 'p95_ms', 'latency_bins'];
const CORE_COLUMNS = [...KEY_COLUMNS, ...COMPARED_COLUMNS];
const RECORD_TYPE = sql.raw(
  [
    ...KEY_COLUMNS.map((name) => `${name} ${name === 'bucket_start' ? 'timestamptz' : 'text'}`),
    ...COMPARED_COLUMNS.map((name) => `${name} ${name === 'latency_bins' ? 'float8[]' : 'float8'}`),
  ].join(', '),
);

function toRecord(row: CoreRow, grain: InsightCoreGrain) {
  return {
    project_id: row.projectId,
    grain,
    bucket_start: new Date(row.bucketStart).toISOString(),
    type: row.type,
    deploy_id: row.deployId,
    ...row.measures,
    p50_ms: row.p50,
    p95_ms: row.p95,
    latency_bins: row.bins,
  };
}

/** One row per key. Analytics Engine groups by the key, so a repeat is not expected. */
function uniqueByKey(rows: ReadonlyArray<CoreRow>): Array<CoreRow> {
  const byKey = new Map<string, CoreRow>();
  for (const row of rows) {
    byKey.set(JSON.stringify([row.projectId, row.bucketStart, row.type, row.deployId]), row);
  }
  return [...byKey.values()];
}

/** `"a", "b"`, or `t."a", t."b"` with a table. */
export function identifiers(names: ReadonlyArray<string>, table?: string): SQL {
  return sql.raw(names.map((name) => (table ? `${table}."${name}"` : `"${name}"`)).join(', '));
}

/** `AND column >= lo AND column < hi`; open bounds are left out. */
export function shardBounds(range: ShardRange, column: SQL): SQL {
  return sql`${range.lo === null ? sql`` : sql`AND ${column} COLLATE "C" >= ${range.lo}`}
    ${range.hi === null ? sql`` : sql`AND ${column} COLLATE "C" < ${range.hi}`}`;
}

/** Whether 2 or more projects have IDs inside `range`; splitting a shard of one helps nothing. */
export async function shardHoldsSeveralProjects(db: DbOrTx, range: ShardRange): Promise<boolean> {
  const result = await db.execute<{ id: string }>(
    sql`SELECT id FROM projects WHERE true ${shardBounds(range, sql`id`)} LIMIT 2`,
  );
  return result.rows.length >= 2;
}

function coreUpsertTail(): SQL {
  const updates = [...COMPARED_COLUMNS, 'updated_at'].map(
    (name) => `"${name}" = excluded."${name}"`,
  );
  return sql`ON CONFLICT (${identifiers(KEY_COLUMNS)}) DO UPDATE SET ${sql.raw(updates.join(', '))}
    WHERE (${identifiers(COMPARED_COLUMNS, 'insight_core')})
      IS DISTINCT FROM (${identifiers(COMPARED_COLUMNS, 'excluded')})`;
}

async function upsertChunk(
  tx: DbOrTx,
  records: ReadonlyArray<ReturnType<typeof toRecord>>,
): Promise<number> {
  const result = await tx.execute<{ project_id: string }>(sql`
    INSERT INTO insight_core (${identifiers(CORE_COLUMNS)}, "updated_at")
    SELECT ${identifiers(CORE_COLUMNS, 'v')}, now()
    FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS v(${RECORD_TYPE})
    JOIN projects p ON p.id = v.project_id AND p.status = 'active'
    ${coreUpsertTail()}
    RETURNING insight_core.project_id`);
  return result.rows.length;
}

/**
 * Upserts `rows` at `grain` in one transaction and returns how many rows were
 * inserted or changed. No rows: no query at all.
 */
export async function writeCoreRows(
  db: Db,
  grain: InsightCoreGrain,
  rows: ReadonlyArray<CoreRow>,
): Promise<number> {
  const records = uniqueByKey(rows).map((row) => toRecord(row, grain));
  if (records.length === 0) {
    return 0;
  }
  return db.transaction(async (tx) => {
    let written = 0;
    for (let start = 0; start < records.length; start += ROWS_PER_STATEMENT) {
      written += await upsertChunk(tx, records.slice(start, start + ROWS_PER_STATEMENT));
    }
    return written;
  });
}

/**
 * Total `requests` of the `grain` rows in [from, to) for projects in the shard
 * range. SETTLE compares its exact hour with the sum of the hour's 5m rows
 * (drift). `COLLATE "C"` compares bytes, as Analytics Engine does.
 */
export async function sumCoreRequests(
  db: DbOrTx,
  grain: InsightCoreGrain,
  from: number,
  to: number,
  shard: ShardRange,
): Promise<number> {
  const result = await db.execute<{ total: number | string | null }>(sql`
    SELECT COALESCE(SUM(requests), 0) AS total FROM insight_core
    WHERE grain = ${grain}
      AND bucket_start >= ${new Date(from).toISOString()}::timestamptz
      AND bucket_start < ${new Date(to).toISOString()}::timestamptz
      ${shardBounds(shard, sql.raw('project_id'))}`);
  return Number(result.rows[0]?.total ?? 0);
}

/**
 * Adds the 24 hourly core rows of the UTC day at `dayStart` into 1d rows for
 * the projects in `range`. Quantiles are NULL on the 1d grain (they cannot be
 * added); the latency bins are added bin by bin. Idempotent.
 */
export async function compactCoreDay(
  db: DbOrTx,
  dayStart: number,
  range: ShardRange,
): Promise<number> {
  const from = new Date(dayStart).toISOString();
  const to = new Date(dayStart + DAY_MS).toISOString();
  const sums = CORE_MEASURES.map((name) => `SUM(s."${name}") AS "${name}"`).join(', ');
  const result = await db.execute<{ project_id: string }>(sql`
    WITH src AS (
      SELECT * FROM insight_core
      WHERE grain = '1h' AND bucket_start >= ${from}::timestamptz AND bucket_start < ${to}::timestamptz
        ${shardBounds(range, sql.raw('project_id'))}
    ),
    totals AS (
      SELECT s.project_id, s.type, s.deploy_id, ${sql.raw(sums)} FROM src s
      GROUP BY s.project_id, s.type, s.deploy_id
    ),
    bins AS (
      SELECT project_id, type, deploy_id, array_agg(total ORDER BY ord) AS latency_bins FROM (
        SELECT s.project_id, s.type, s.deploy_id, b.ord, SUM(b.value) AS total
        FROM src s CROSS JOIN LATERAL unnest(s.latency_bins) WITH ORDINALITY AS b(value, ord)
        GROUP BY s.project_id, s.type, s.deploy_id, b.ord
      ) per_bin GROUP BY project_id, type, deploy_id
    )
    INSERT INTO insight_core (${identifiers(CORE_COLUMNS)}, "updated_at")
    SELECT t.project_id, '1d', ${from}::timestamptz, t.type, t.deploy_id,
      ${identifiers(CORE_MEASURES, 't')}, NULL, NULL,
      COALESCE(b.latency_bins, ARRAY[]::float8[]), now()
    FROM totals t
    LEFT JOIN bins b ON b.project_id = t.project_id AND b.type = t.type AND b.deploy_id = t.deploy_id
    JOIN projects p ON p.id = t.project_id AND p.status = 'active'
    ${coreUpsertTail()}
    RETURNING insight_core.project_id`);
  return result.rows.length;
}

/**
 * Hour rows of one day (the backfill's CORE query) added into 1d rows in JS,
 * the same way `compactCoreDay` adds them in Postgres.
 */
export function compactCoreRows(rows: ReadonlyArray<CoreRow>, dayStart: number): Array<CoreRow> {
  const byKey = new Map<string, CoreRow>();
  for (const row of rows) {
    const key = JSON.stringify([row.projectId, row.type, row.deployId]);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...row,
        bucketStart: dayStart,
        measures: { ...row.measures },
        p50: null,
        p95: null,
        bins: [...row.bins],
      });
      continue;
    }
    for (const measure of CORE_MEASURES) {
      existing.measures[measure] += row.measures[measure];
    }
    existing.bins = existing.bins.map((count, index) => count + (row.bins[index] ?? 0));
  }
  return [...byKey.values()];
}
