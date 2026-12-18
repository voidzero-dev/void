import { deadline } from '@void/deploy-core/async';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import type { ApiEnv } from '../../env.ts';
import { ensurePeopleRoot } from '../../people-actor.ts';
import { projectPeopleKey } from '../../routing-records.ts';
import { PEOPLE_DAYS_KEPT, PEOPLE_ERASED_KEPT, PEOPLE_FIRST_SEEN_KEPT } from './schema.ts';

/**
 * Hourly People upkeep (design doc 0108), in this order:
 *
 * 1. Minimal runtime logs: turn People off everywhere.
 * 2. Marker fix-up: make each `project-people:<id>` ROUTING marker match
 *    Postgres, both ways, and keep the root in ROUTING while any project is on.
 * 3. Clean-up: all rows of a project that is off, and rows of older generations.
 * 4. Retention: day rows after 120 days, first-seen rows 396 days after the
 *    last day, erase cutoffs after 15 days, `incomplete_days` after 120 days.
 *
 * Deletes run in batches of 5,000 until the time budget is used; what is left
 * waits for the next hour. Logs carry counts only.
 */

const PEOPLE_PRUNE_BUDGET_MS = 60_000;
const BATCH = 5000;
/** ROUTING reads and writes the marker fix-up may use in one run. */
export const PEOPLE_MARKER_KV_BUDGET = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_GENERATION = 2_147_483_647;
const MARKER_PREFIX = projectPeopleKey('');

type PruneEnv = Pick<ApiEnv['Bindings'], 'ROUTING' | 'JWT_SECRET' | 'PLATFORM_RUNTIME_LOGS'>;

export type PeoplePruneResult = {
  turnedOff: number;
  markersPut: number;
  markersDeleted: number;
  deleted: number;
  /** Work is left for the next run. */
  more: boolean;
};

function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

type ProjectState = {
  id: string;
  people_enabled: boolean;
  people_generation: number;
  status: string;
};

/** What the marker should hold: the generation while on and active, else none. */
function expectedMarker(project: ProjectState | undefined, minimal: boolean): string | null {
  return project && project.people_enabled && project.status === 'active' && !minimal
    ? String(project.people_generation)
    : null;
}

/**
 * Whether a marker needs a write. `current` is `null` when there is no marker
 * and `undefined` when it is listed but its value was not read this run: then
 * only a delete can be decided.
 */
function needsWrite(current: string | null | undefined, expected: string | null): boolean {
  return current === undefined ? expected === null : current !== expected;
}

/**
 * Step 2. Every write is decided on a fresh read of the project row, taken
 * `FOR SHARE` and held until the write is done. A switch that commits before
 * the read agrees with it; one that commits after waits for the write, and its
 * own marker write comes later and wins. A listed marker's value is read only
 * for projects that are on, a different window each hour when they do not all
 * fit the budget.
 */
async function fixMarkers(
  db: DbOrTx,
  env: PruneEnv,
  now: number,
  minimal: boolean,
  result: PeoplePruneResult,
): Promise<void> {
  const routing = env.ROUTING;
  let budget = PEOPLE_MARKER_KV_BUDGET;
  const listed = new Set<string>();
  let cursor: string | undefined;
  do {
    if (budget <= 0) {
      result.more = true;
      return;
    }
    budget--;
    const page = await routing.list({ prefix: MARKER_PREFIX, ...(cursor && { cursor }) });
    for (const key of page.keys) {
      listed.add(key.name.slice(MARKER_PREFIX.length));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const onRows = await db.execute<ProjectState>(sql`
    SELECT id, people_enabled, people_generation, status FROM projects
    WHERE people_enabled AND status = 'active' ORDER BY id`);
  const on = new Map(onRows.rows.map((row) => [row.id, row]));
  if (on.size > 0 && !minimal) {
    // Dispatch needs the root; a wiped one comes back the same.
    budget -= 2;
    await ensurePeopleRoot(routing, env.JWT_SECRET);
  }

  // Read the values of listed markers of projects that are on, keeping half
  // the budget for writes.
  const toRead = [...on.keys()].filter((id) => listed.has(id));
  const reads = Math.max(0, Math.min(toRead.length, Math.floor(budget / 2)));
  const first = reads > 0 ? (Math.floor(now / HOUR_MS) * reads) % toRead.length : 0;
  const values = new Map<string, string | null>();
  for (let index = 0; index < reads; index++) {
    const id = toRead[(first + index) % toRead.length];
    values.set(id, await routing.get(projectPeopleKey(id)));
    budget--;
  }
  if (reads < toRead.length) {
    result.more = true;
  }

  const markerOf = (id: string) => (listed.has(id) ? values.get(id) : null);
  const suspects = [...new Set([...listed, ...on.keys()])]
    .filter((id) => needsWrite(markerOf(id), expectedMarker(on.get(id), minimal)))
    .sort();
  if (suspects.length === 0) {
    return;
  }
  for (const id of suspects) {
    if (budget <= 0) {
      result.more = true;
      return;
    }
    const wrote = await db.transaction(async (tx) => {
      const [state] = (
        await tx.execute<ProjectState>(sql`
          SELECT id, people_enabled, people_generation, status FROM projects
          WHERE id = ${id} FOR SHARE`)
      ).rows;
      const expected = expectedMarker(state, minimal);
      if (!needsWrite(markerOf(id), expected)) {
        return false;
      }
      try {
        if (expected === null) {
          await routing.delete(projectPeopleKey(id));
          result.markersDeleted++;
        } else {
          await routing.put(projectPeopleKey(id), expected);
          result.markersPut++;
        }
      } catch {
        console.error('[people] marker fix failed', { project: id });
      }
      return true;
    });
    if (wrote) {
      budget--;
    }
  }
}

/** Prunes People rows and fixes markers; run by the hourly cron. */
export async function prunePeople(
  db: DbOrTx,
  env: PruneEnv,
  now: number,
): Promise<PeoplePruneResult> {
  using time = deadline(PEOPLE_PRUNE_BUDGET_MS);
  const minimal = env.PLATFORM_RUNTIME_LOGS === 'minimal';
  const result: PeoplePruneResult = {
    turnedOff: 0,
    markersPut: 0,
    markersDeleted: 0,
    deleted: 0,
    more: false,
  };

  if (minimal) {
    const off = await db.execute(sql`
      UPDATE projects SET people_enabled = false, people_since = NULL
      WHERE people_enabled RETURNING id`);
    result.turnedOff = off.rows.length;
  }

  // A project that never turned People on has no marker and no rows.
  const ever = await db.execute(sql`SELECT 1 FROM projects WHERE people_generation > 0 LIMIT 1`);
  if (ever.rows.length === 0) {
    return result;
  }

  try {
    await fixMarkers(db, env, now, minimal, result);
  } catch (error) {
    // Rows still go below; the next hour tries the markers again.
    console.error('[people] marker fix-up failed', error);
    result.more = true;
  }

  const drain = async (statement: SQL) => {
    for (;;) {
      if (time.aborted) {
        result.more = true;
        return;
      }
      const rows = (await db.execute(statement)).rows.length;
      result.deleted += rows;
      if (rows < BATCH) {
        return;
      }
    }
  };

  // Step 3: a project that is off keeps no rows; one that is on keeps only its
  // current generation. Each project is a range seek on the primary key.
  const keep = sql`CASE WHEN p.people_enabled THEN p.people_generation ELSE ${MAX_GENERATION} END`;
  await drain(sql`
    DELETE FROM people_days WHERE (project_id, generation, actor, day) IN (
      SELECT x.project_id, x.generation, x.actor, x.day FROM projects p
      CROSS JOIN LATERAL (
        SELECT project_id, generation, actor, day FROM people_days
        WHERE project_id = p.id AND generation < ${keep} LIMIT ${BATCH}
      ) x
      WHERE p.people_generation > 0 LIMIT ${BATCH})
    RETURNING 1`);
  await drain(sql`
    DELETE FROM people_first_seen WHERE (project_id, generation, actor) IN (
      SELECT x.project_id, x.generation, x.actor FROM projects p
      CROSS JOIN LATERAL (
        SELECT project_id, generation, actor FROM people_first_seen
        WHERE project_id = p.id AND generation < ${keep} LIMIT ${BATCH}
      ) x
      WHERE p.people_generation > 0 LIMIT ${BATCH})
    RETURNING 1`);
  await drain(sql`
    DELETE FROM people_stats s USING projects p
    WHERE p.id = s.project_id AND (NOT p.people_enabled OR s.generation < p.people_generation)
    RETURNING 1`);

  // Step 4: retention.
  const daysFrom = utcDay(now - PEOPLE_DAYS_KEPT * DAY_MS);
  const firstSeenFrom = utcDay(now - PEOPLE_FIRST_SEEN_KEPT * DAY_MS);
  await drain(sql`
    DELETE FROM people_days WHERE (project_id, generation, actor, day) IN (
      SELECT x.project_id, x.generation, x.actor, x.day FROM projects p
      CROSS JOIN LATERAL (
        SELECT project_id, generation, actor, day FROM people_days
        WHERE project_id = p.id AND day < ${daysFrom}::date LIMIT ${BATCH}
      ) x
      WHERE p.people_enabled LIMIT ${BATCH})
    RETURNING 1`);
  await drain(sql`
    DELETE FROM people_first_seen WHERE (project_id, generation, actor) IN (
      SELECT project_id, generation, actor FROM people_first_seen
      WHERE last_day < ${firstSeenFrom}::date LIMIT ${BATCH})
    RETURNING 1`);
  // Past the queue's retention no message from before the erase can still arrive.
  await drain(sql`
    DELETE FROM people_erased WHERE (project_id, generation, actor) IN (
      SELECT project_id, generation, actor FROM people_erased
      WHERE erased_at < ${new Date(now - PEOPLE_ERASED_KEPT * DAY_MS).toISOString()}::timestamptz
      LIMIT ${BATCH})
    RETURNING 1`);
  if (!time.aborted) {
    await db.execute(sql`
      UPDATE people_stats SET incomplete_days = ARRAY(
        SELECT d FROM unnest(incomplete_days) d WHERE d >= ${daysFrom}::date ORDER BY d)
      WHERE EXISTS (SELECT 1 FROM unnest(incomplete_days) d WHERE d < ${daysFrom}::date)`);
  } else {
    result.more = true;
  }

  if (result.turnedOff + result.markersPut + result.markersDeleted + result.deleted > 0) {
    console.log('[people] prune', result);
  }
  return result;
}
