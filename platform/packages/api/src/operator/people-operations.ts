/**
 * Erase one person (design doc 0108): `POST /operator/v1/people/erase {sub, project?,
 * dryRun?}`. The actor is a one-way code per project and generation, so the service makes
 * it again for every generation a project has had (no scan for it) and deletes the rows by
 * primary key prefix, in one transaction that holds its projects' erase keys exclusive. The
 * switch, the lane's first-seen merge and the usage consumer's write take them shared, so
 * none can start a generation the erase does not cover or put back a row it removed. It
 * reads the generations only once it holds the keys. The same transaction stores the erase
 * time per actor (`people_erased`, kept 15 days), so a usage message queued before the erase
 * adds nothing when it arrives later. Totals in `people_stats` hold no person and stay. The
 * `sub` is never stored or logged; the audit target names only the project or `all`. A
 * failed query is logged as its code only, because Drizzle puts the actors in its error
 * message.
 */
import { sql } from 'drizzle-orm';
import { lockPeopleProjects, peopleErrorCode } from '../analytics/people/stats.ts';
import type { Db, DbOrTx } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { isProjectId } from '../id.ts';
import { ensurePeopleRoot, peopleActor, peopleProjectKey } from '../people-actor.ts';
import { OperatorError, preview } from './common.ts';

/** Same rule as dispatch's Access identity: printable ASCII without spaces, 1-320 characters. */
const SUB_MAX_LENGTH = 320;
/** Actors per statement. */
const ACTORS_PER_STATEMENT = 500;
/** How long an erase waits for the switch, merge and usage writes that hold its keys. */
const ERASE_LOCK_TIMEOUT_MS = 10_000;
/**
 * Added to the stored erase time. The queue stamps a message with its own clock, which can
 * run ahead of this Worker's: a visit from just before the erase must not pass as later.
 * Dropping a minute of visits after the erase is the safer side.
 */
export const PEOPLE_ERASE_CLOCK_MARGIN_MS = 60_000;

export type PeopleEraseInput = Readonly<{ sub: unknown; project: unknown; dryRun: boolean }>;

export type PeopleEraseResult = { projects: number; rows: number };

function validSub(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > SUB_MAX_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) {
      return false;
    }
  }
  return true;
}

type Match = { project_id: string; generation: number; actor: string };

/** Rows of one table that hold one of `matches`, deleted unless `dryRun`; one row per hit. */
async function eraseFrom(
  db: DbOrTx,
  table: 'people_days' | 'people_first_seen',
  matches: ReadonlyArray<Match>,
  dryRun: boolean,
): Promise<Array<string>> {
  const hits: Array<string> = [];
  const target = sql.raw(table);
  for (let start = 0; start < matches.length; start += ACTORS_PER_STATEMENT) {
    const chunk = JSON.stringify(matches.slice(start, start + ACTORS_PER_STATEMENT));
    const matched = sql`jsonb_to_recordset(${chunk}::jsonb)
      AS v(project_id text, generation int, actor text)`;
    const result = dryRun
      ? await db.execute<{ project_id: string }>(sql`
          SELECT t.project_id FROM ${target} t JOIN ${matched}
          ON t.project_id = v.project_id AND t.generation = v.generation AND t.actor = v.actor`)
      : await db.execute<{ project_id: string }>(sql`
          DELETE FROM ${target} t USING ${matched}
          WHERE t.project_id = v.project_id AND t.generation = v.generation
            AND t.actor = v.actor
          RETURNING t.project_id`);
    hits.push(...result.rows.map((row) => row.project_id));
  }
  return hits;
}

/**
 * Stores `erasedAt` for each match in a project that has People on in that generation. Only
 * those can take new rows: an "off" project takes none, and turning it on starts a new
 * generation. A later erase moves the time forward.
 */
async function storeCutoffs(
  db: DbOrTx,
  matches: ReadonlyArray<Match>,
  erasedAt: string,
): Promise<void> {
  for (let start = 0; start < matches.length; start += ACTORS_PER_STATEMENT) {
    const chunk = JSON.stringify(matches.slice(start, start + ACTORS_PER_STATEMENT));
    await db.execute(sql`
      INSERT INTO people_erased (project_id, generation, actor, erased_at)
      SELECT v.project_id, v.generation, v.actor, ${erasedAt}::timestamptz
      FROM jsonb_to_recordset(${chunk}::jsonb) AS v(project_id text, generation int, actor text)
      JOIN projects p ON p.id = v.project_id AND p.people_enabled
        AND p.people_generation = v.generation
      ON CONFLICT (project_id, generation, actor) DO UPDATE
      SET erased_at = GREATEST(people_erased.erased_at, excluded.erased_at)`);
  }
}

/**
 * Erases (or, with `dryRun`, counts) every per-person row of `sub`, in one project or in
 * every project that ever had People on. `projects` counts the projects that held rows.
 */
export async function erasePerson(
  db: Db,
  env: Pick<ApiEnv['Bindings'], 'ROUTING' | 'JWT_SECRET'>,
  input: PeopleEraseInput,
) {
  if (!validSub(input.sub)) {
    throw new OperatorError(
      400,
      'sub must be the Cloudflare Access user ID: 1 to 320 printable characters without spaces.',
      'invalid_argument',
    );
  }
  if (input.project !== undefined && !isProjectId(input.project)) {
    throw new OperatorError(400, 'project must be a project ID.', 'invalid_argument');
  }
  const sub = input.sub;
  const projectId = input.project;
  if (projectId !== undefined) {
    const found = await db.execute(sql`SELECT 1 FROM projects WHERE id = ${projectId}`);
    if (found.rows.length === 0) {
      throw new OperatorError(404, 'Project not found.', 'not_found');
    }
  }
  // Before the keys, so no KV call runs while they are held.
  let root: string;
  try {
    root = await ensurePeopleRoot(env.ROUTING, env.JWT_SECRET);
  } catch {
    throw new OperatorError(
      503,
      'The people root could not be read from KV. Try again.',
      'people_root_unavailable',
    );
  }
  const listProjects = async (tx: DbOrTx) =>
    (
      await tx.execute<{ id: string; generation: number }>(
        projectId === undefined
          ? sql`SELECT id, people_generation AS generation FROM projects
              WHERE people_generation > 0 ORDER BY id`
          : sql`SELECT id, people_generation AS generation FROM projects WHERE id = ${projectId}`,
      )
    ).rows;
  const matchesOf = async (projects: ReadonlyArray<{ id: string; generation: number }>) => {
    const matches: Array<Match> = [];
    for (const project of projects) {
      for (let generation = 1; generation <= Number(project.generation); generation++) {
        const key = await peopleProjectKey(root, project.id, generation);
        matches.push({ project_id: project.id, generation, actor: await peopleActor(key, sub) });
      }
    }
    return matches;
  };
  const run = async (tx: DbOrTx, matches: ReadonlyArray<Match>) => [
    ...(await eraseFrom(tx, 'people_days', matches, input.dryRun)),
    ...(await eraseFrom(tx, 'people_first_seen', matches, input.dryRun)),
  ];
  let hits: Array<string>;
  try {
    hits = input.dryRun
      ? await run(db, await matchesOf(await listProjects(db)))
      : await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('lock_timeout', ${String(ERASE_LOCK_TIMEOUT_MS)}, true)`,
          );
          // Hold every project's key before reading its generation. A project first turned
          // on after the first list gets its key in a later round, out of ID order. Only a
          // usage write for that brand-new project at the same moment can then wait in a
          // circle with the erase; Postgres fails one of them, and an erase can run again.
          const locked = new Set<string>();
          let projects = await listProjects(tx);
          for (;;) {
            const fresh = projects.map((project) => project.id).filter((id) => !locked.has(id));
            if (fresh.length === 0) {
              break;
            }
            await lockPeopleProjects(tx, fresh, 'exclusive');
            for (const id of fresh) {
              locked.add(id);
            }
            projects = await listProjects(tx);
          }
          const matches = await matchesOf(projects);
          // Taken under the keys, plus the clock margin: a visit queued before this is
          // dropped when it arrives.
          const erasedAt = new Date(Date.now() + PEOPLE_ERASE_CLOCK_MARGIN_MS).toISOString();
          const erased = await run(tx, matches);
          await storeCutoffs(tx, matches, erasedAt);
          return erased;
        });
  } catch (error) {
    // Never the error itself: its message lists every actor, which links the person across
    // projects. A failed erase changes nothing, so running it again does all of it.
    console.error('[operator] people erase failed', { code: peopleErrorCode(error) });
    throw new OperatorError(
      503,
      'The erase could not finish. Run it again.',
      'people_erase_failed',
    );
  }
  const result: PeopleEraseResult = { projects: new Set(hits).size, rows: hits.length };
  return input.dryRun ? preview('people.erase', { project: projectId ?? 'all' }, result) : result;
}
