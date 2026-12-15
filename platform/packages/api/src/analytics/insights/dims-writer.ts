/**
 * Postgres side of DIMS and the daily job (design doc 0101 "storage").
 *
 * - `writeDimsRecords`: upsert per (project, grain, bucket, dim), JOIN projects
 *   (only active projects), `IS DISTINCT FROM` guard, and a provisional row
 *   never replaces an exact one.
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
  mergeListSources,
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
  provisional: boolean;
  source: 'hourly' | 'daily_pass' | 'merged';
}>;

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
    WHERE (insight_dims.provisional OR NOT excluded.provisional)
      AND (${identifiers(DIMS_COMPARED, 'insight_dims')})
        IS DISTINCT FROM (${identifiers(DIMS_COMPARED, 'excluded')})
    RETURNING insight_dims.project_id`);
  return result.rows.length;
}

/**
 * Upserts one dims record per project in one transaction; returns how many
 * rows were inserted or changed. No records: no query.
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
      host_totals: record.hostTotals,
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

type DimsRowRead = {
  project_id: string;
  bucket_start: string | Date;
  dim: string;
  entries: unknown;
  other: unknown;
};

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

/** A 30d or 90d list from stored 1d dims rows of one project. */
function buildRangeList(
  name: InsightListName,
  rows: ReadonlyArray<Pick<DimsRowRead, 'dim' | 'entries' | 'other'>>,
): InsightListBody {
  const spec = LIST_SPECS[name];
  const dim = DIM_OF_LIST[name];
  const sources = rows.flatMap((row) => {
    const source = row.dim === dim ? readStoredSet(spec, row.entries, row.other) : null;
    return source ? [source] : [];
  });
  if (sources.length === 0) {
    return emptyListBody(spec);
  }
  return fitListBody(
    spec,
    mergeListSources(spec, sources, { limit: spec.daily }),
    CACHE_MAX_BODY_BYTES,
  );
}

/**
 * Rebuilds the 30d and 90d lists of up to `limit` projects in `range` whose
 * id sorts after `after`, from 1d dims rows of the 29 or 89 days before `dayEnd`.
 * A list whose hash is unchanged is not written. `minimal` leaves out lists
 * with paths or referrers.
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
  const dimsRows = await db.execute<DimsRowRead>(sql`
    SELECT project_id, bucket_start, dim, entries, other FROM insight_dims
    WHERE grain = '1d' AND bucket_start >= ${since}::timestamptz AND bucket_start < ${until}::timestamptz
      AND project_id IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})`);
  const byProject = new Map<string, Array<DimsRowRead>>();
  for (const row of dimsRows.rows) {
    const list = byProject.get(row.project_id) ?? [];
    list.push(row);
    byProject.set(row.project_id, list);
  }
  const records: Array<Promise<Record<string, unknown>>> = [];
  const generatedAt = new Date().toISOString();
  for (const id of ids) {
    const rows = byProject.get(id) ?? [];
    for (const [range, days] of Object.entries(LIST_RANGES)) {
      const from = input.dayEnd - days * DAY_MS;
      const inRange = rows.filter((row) => new Date(row.bucket_start).getTime() >= from);
      for (const name of LIST_NAMES) {
        if (input.minimal && LIST_SPECS[name].minimalHidden) {
          continue;
        }
        const body = buildRangeList(name, inRange);
        records.push(
          hashListBody(body).then((hash) => ({
            project_id: id,
            list: name,
            range,
            body,
            generated_at: generatedAt,
            data_through: until,
            tier: input.tier,
            estimated: !body.complete,
            body_hash: hash,
          })),
        );
      }
    }
  }
  const rows = await Promise.all(records);
  let written = 0;
  await db.transaction(async (tx) => {
    for (let start = 0; start < rows.length; start += RECORDS_PER_STATEMENT) {
      const chunk = JSON.stringify(rows.slice(start, start + RECORDS_PER_STATEMENT));
      const result = await tx.execute<{ project_id: string }>(sql`
        INSERT INTO insight_lists ("project_id", "list", "range", "body", "generated_at",
          "data_through", "tier", "estimated", "body_hash")
        SELECT v.project_id, v.list, v.range, v.body, v.generated_at, v.data_through, v.tier,
          v.estimated, v.body_hash
        FROM jsonb_to_recordset(${chunk}::jsonb) AS v(project_id text, list text, range text,
          body jsonb, generated_at timestamptz, data_through timestamptz, tier text,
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
  });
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

/**
 * Minimal mode was seen: strips stored sets with paths or referrers from dims
 * rows (pages, sources and paths whole; the bots label × path set) and
 * deletes those lists. Returns the rows changed.
 */
export async function stripMinimalInsights(db: DbOrTx): Promise<number> {
  const bots = sql.raw(
    HIDDEN_LISTS.filter((name) => DIM_OF_LIST[name] === 'bots')
      .map((name) => `'${name}'`)
      .join(', '),
  );
  const whole = await db.execute<{ project_id: string }>(sql`
    UPDATE insight_dims SET entries = '{}'::jsonb, other = '{}'::jsonb, floor = 0, complete = true,
      updated_at = now()
    WHERE dim IN ('pages', 'sources', 'paths') AND (entries <> '{}'::jsonb OR other <> '{}'::jsonb)
    RETURNING project_id`);
  const partial = await db.execute<{ project_id: string }>(sql`
    UPDATE insight_dims SET entries = entries - ARRAY[${bots}]::text[],
      other = other - ARRAY[${bots}]::text[], updated_at = now()
    WHERE dim = 'bots' AND (entries ?| ARRAY[${bots}]::text[] OR other ?| ARRAY[${bots}]::text[])
    RETURNING project_id`);
  const lists = await db.execute<{ project_id: string }>(sql`
    DELETE FROM insight_lists WHERE list IN (${sql.raw(HIDDEN_LISTS.map((name) => `'${name}'`).join(', '))})
    RETURNING project_id`);
  return whole.rows.length + partial.rows.length + lists.rows.length;
}
