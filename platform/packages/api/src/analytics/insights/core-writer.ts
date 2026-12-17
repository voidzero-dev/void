/**
 * Writes CORE/SETTLE rows to `insight_core` (design doc 0101 D12).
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
import type { CoreRow } from './core-query.ts';

/** Rows per INSERT statement; one JSON parameter each. */
const ROWS_PER_STATEMENT = 500;

const COMPARED_COLUMNS = [...CORE_MEASURES, 'p50_ms', 'p95_ms', 'latency_bins'] as const;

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

function identifiers(names: ReadonlyArray<string>, table?: string): SQL {
  return sql.raw(names.map((name) => (table ? `${table}."${name}"` : `"${name}"`)).join(', '));
}

async function upsertChunk(
  tx: DbOrTx,
  records: ReadonlyArray<ReturnType<typeof toRecord>>,
): Promise<number> {
  const recordType = sql.raw(
    [
      'project_id text',
      'grain text',
      'bucket_start timestamptz',
      'type text',
      'deploy_id text',
      ...CORE_MEASURES.map((measure) => `${measure} float8`),
      'p50_ms float8',
      'p95_ms float8',
      'latency_bins float8[]',
    ].join(', '),
  );
  const keyColumns = ['project_id', 'grain', 'bucket_start', 'type', 'deploy_id'];
  const valueColumns = [...COMPARED_COLUMNS];
  const updates = sql.raw(
    [...valueColumns, 'updated_at'].map((name) => `"${name}" = excluded."${name}"`).join(', '),
  );
  const result = await tx.execute<{ project_id: string }>(sql`
    INSERT INTO insight_core (${identifiers([...keyColumns, ...valueColumns])}, "updated_at")
    SELECT ${identifiers([...keyColumns, ...valueColumns], 'v')}, now()
    FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS v(${recordType})
    JOIN projects p ON p.id = v.project_id AND p.status = 'active'
    ON CONFLICT ("project_id", "grain", "bucket_start", "type", "deploy_id") DO UPDATE SET ${updates}
    WHERE (${identifiers(valueColumns, 'insight_core')})
      IS DISTINCT FROM (${identifiers(valueColumns, 'excluded')})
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
  shard: Readonly<{ lo: string | null; hi: string | null }>,
): Promise<number> {
  const result = await db.execute<{ total: number | string | null }>(sql`
    SELECT COALESCE(SUM(requests), 0) AS total FROM insight_core
    WHERE grain = ${grain}
      AND bucket_start >= ${new Date(from).toISOString()}::timestamptz
      AND bucket_start < ${new Date(to).toISOString()}::timestamptz
      ${shard.lo === null ? sql`` : sql`AND project_id COLLATE "C" >= ${shard.lo}`}
      ${shard.hi === null ? sql`` : sql`AND project_id COLLATE "C" < ${shard.hi}`}`);
  return Number(result.rows[0]?.total ?? 0);
}
