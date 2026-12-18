/**
 * The People switch (design doc 0108): `PUT /projects/:id/analytics/people {enabled}`.
 *
 *   on : ensurePeopleRoot (KV; a failure changes nothing) ─▶ the erase key shared, lock the
 *        project row, check the caller again ─▶ UPDATE projects (enabled, generation + 1
 *        when it was off, since)
 *   off: the erase key shared, lock the project row, check the caller again ─▶ UPDATE
 *        projects (enabled = false, since = NULL) + DELETE people_stats
 *   then, best effort: read the project row again FOR SHARE ─▶ put project-people:<id> =
 *        generation while it is on, else delete it
 *
 * Postgres decides: the usage consumer and the lane write only while the saved switch is on
 * with the same generation, so a late or failed marker write never stores a person for an
 * "off" project. The hourly prune puts a drifted marker right. Person rows of an "off"
 * project are deleted in the background by that prune.
 */
import { sql } from 'drizzle-orm';
import type { Db } from '../../db.ts';
import type { ApiEnv } from '../../env.ts';
import { ensurePeopleRoot } from '../../people-actor.ts';
import { projectPeopleKey } from '../../routing-records.ts';
import { visitTime } from '../visit-queries.ts';
import { lockPeopleProjects, peopleErrorCode } from './stats.ts';

/**
 * `PUT /projects/:id/analytics/people`. `startedAt` is when People was turned on, `null` while
 * off, as in the report's `people.startedAt`.
 */
export type ProjectPeopleSettingsBody = {
  projectId: string;
  enabled: boolean;
  startedAt: string | null;
};

/** The people root could not be read or written, so "on" changed nothing. */
export class PeopleRootUnavailableError extends Error {}

/**
 * Workers KV takes one write per key per second and answers 429 inside it. An "on" right
 * after an "off" writes the marker again just after the "off" deleted it, so the retry waits
 * out that second.
 */
const MARKER_RETRY_MS = 1000;

/** Puts or deletes the dispatch marker, with one retry. Logs a failure and never throws. */
async function writePeopleMarker(
  routing: KVNamespace,
  projectId: string,
  generation: number | null,
): Promise<void> {
  const key = projectPeopleKey(projectId);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await (generation === null ? routing.delete(key) : routing.put(key, String(generation)));
      return;
    } catch (error) {
      if (attempt === 1) {
        console.error('[people] marker write failed; the hourly prune repairs it', {
          project: projectId,
          code: peopleErrorCode(error),
        });
        return;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, MARKER_RETRY_MS);
      });
    }
  }
}

/**
 * Makes the marker match the project row as it is now, read `FOR SHARE` and held until the
 * KV write is done, as the hourly fix-up does. A switch that commits after the read waits
 * for this write and then makes its own, so when "off" and "on" arrive together the last
 * write matches the last commit. A failure is logged; the hourly fix-up repairs it.
 */
async function syncPeopleMarker(db: Db, routing: KVNamespace, projectId: string): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [row] = (
        await tx.execute<{ generation: number | null }>(sql`
          SELECT CASE WHEN people_enabled AND status = 'active' THEN people_generation END
            AS generation
          FROM projects WHERE id = ${projectId} FOR SHARE`)
      ).rows;
      const generation = row?.generation ?? null;
      await writePeopleMarker(routing, projectId, generation === null ? null : Number(generation));
    });
  } catch (error) {
    console.error('[people] marker write failed; the hourly prune repairs it', {
      project: projectId,
      code: peopleErrorCode(error),
    });
  }
}

/**
 * Saves the switch. "On" twice keeps the generation and start time; "on" after "off" adds 1
 * to the generation, so codes start fresh. `authorize` checks the caller again under the
 * project row lock, which member changes also take, so an admin removed after the route's
 * first check changes nothing; a `Response` from it is returned as is. Returns `null` when
 * the project is gone.
 */
export async function savePeopleSetting(
  db: Db,
  env: Pick<ApiEnv['Bindings'], 'ROUTING' | 'JWT_SECRET'>,
  projectId: string,
  enabled: boolean,
  authorize: (tx: Db) => Promise<Response | null>,
): Promise<ProjectPeopleSettingsBody | Response | null> {
  if (enabled) {
    try {
      await ensurePeopleRoot(env.ROUTING, env.JWT_SECRET);
    } catch (error) {
      throw new PeopleRootUnavailableError('people root unavailable', { cause: error });
    }
  }
  // The Worker clock, as for the lane's `generated_at`, so the two compare.
  const now = new Date().toISOString();
  const on = sql`${enabled}::boolean`;
  const row = await db.transaction(async (tx) => {
    // An erase that runs now finishes first, so the generation it read is still the
    // current one when it commits (stats.ts). Taken before the row lock, which an erase
    // waits for when it stores its cutoffs.
    await lockPeopleProjects(tx, [projectId], 'shared');
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const denied = await authorize(tx);
    if (denied) {
      return denied;
    }
    const [updated] = (
      await tx.execute<{ generation: number; since_ms: number | null }>(sql`
        UPDATE projects SET
          people_enabled = ${on},
          people_generation = people_generation
            + CASE WHEN ${on} AND NOT people_enabled THEN 1 ELSE 0 END,
          people_since = CASE
            WHEN ${on} AND NOT people_enabled THEN ${now}::timestamptz
            WHEN ${on} THEN COALESCE(people_since, ${now}::timestamptz)
          END
        WHERE id = ${projectId}
        RETURNING people_generation AS generation,
          (extract(epoch from people_since) * 1000)::float8 AS since_ms`)
    ).rows;
    if (updated && !enabled) {
      await tx.execute(sql`DELETE FROM people_stats WHERE project_id = ${projectId}`);
    }
    return updated;
  });
  if (!row || row instanceof Response) {
    return row ?? null;
  }
  await syncPeopleMarker(db, env.ROUTING, projectId);
  return {
    projectId,
    enabled,
    startedAt: row.since_ms === null ? null : visitTime(new Date(Number(row.since_ms))),
  };
}
