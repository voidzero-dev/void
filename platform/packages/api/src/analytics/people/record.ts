import { within } from '@void/deploy-core/async';
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import { PEOPLE_MAX_AREAS } from './schema.ts';
import { lockPeopleProjects } from './stats.ts';

/**
 * The usage consumer's People write (design doc 0108). It runs after billing has
 * acked or retried every message: one transaction, one try, and a short wait, so
 * a slow or failed write never delays or changes billing. A failed write marks
 * its days as maybe incomplete instead. A visit queued at or before an erase of
 * its person (`people_erased`) is dropped. Logs carry an error code, a project
 * and a day, never an actor, an area or the error itself (a database error can
 * hold the failing row).
 */

/** One person active on one UTC day, from one checked usage message. */
export type PeopleVisit = Readonly<{
  projectId: string;
  generation: number;
  actor: string;
  /** When dispatch queued the message (the queue's timestamp), in epoch ms. */
  at: number;
  /** UTC day of `at`, `YYYY-MM-DD`. */
  day: string;
  area?: string;
}>;

/** How long the consumer waits for the people write. The query itself is not cancelled. */
export const PEOPLE_WRITE_DEADLINE_MS = 2000;
const MARK_DEADLINE_MS = 1000;
const WRITE_TIMEOUT = 'people write timed out';
const writeTimeout = () => new Error(WRITE_TIMEOUT);

type DayRecord = {
  project_id: string;
  generation: number;
  actor: string;
  day: string;
  areas: Array<string>;
};

/** One record per project, generation, actor and day, areas merged, sorted by that key. */
function dayRecords(visits: ReadonlyArray<PeopleVisit>): Array<DayRecord> {
  const records = new Map<string, DayRecord>();
  for (const visit of visits) {
    // A project ID has no newline, and the other parts are fixed shapes.
    const key = `${visit.projectId}\n${visit.generation}\n${visit.actor}\n${visit.day}`;
    let record = records.get(key);
    if (!record) {
      record = {
        project_id: visit.projectId,
        generation: visit.generation,
        actor: visit.actor,
        day: visit.day,
        areas: [],
      };
      records.set(key, record);
    }
    if (
      visit.area !== undefined &&
      record.areas.length < PEOPLE_MAX_AREAS &&
      !record.areas.includes(visit.area)
    ) {
      record.areas.push(visit.area);
    }
  }
  // Every consumer takes row locks in the same order.
  return [...records.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, record]) => record);
}

/**
 * Upserts the day rows. The JOIN checks the switch at insert time, so a project
 * turned off, on a newer generation, or being deleted gets no row.
 */
function writeDays(db: DbOrTx, records: ReadonlyArray<DayRecord>) {
  return db.execute(sql`
    INSERT INTO people_days (project_id, generation, actor, day, areas)
    SELECT v.project_id, v.generation, v.actor, v.day, v.areas
    FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb)
      AS v(project_id text, generation int, actor text, day date, areas text[])
    JOIN projects p ON p.id = v.project_id AND p.status = 'active'
      AND p.people_enabled AND p.people_generation = v.generation
    ORDER BY v.project_id, v.generation, v.actor, v.day
    ON CONFLICT (project_id, generation, actor, day) DO UPDATE
    SET areas = (people_days.areas || ARRAY(
      SELECT a FROM unnest(excluded.areas) a WHERE a <> ALL (people_days.areas)
    ))[1:${PEOPLE_MAX_AREAS}]
    WHERE NOT people_days.areas @> excluded.areas
      AND cardinality(people_days.areas) < ${PEOPLE_MAX_AREAS}`);
}

function personKey(projectId: string, generation: number, actor: string): string {
  // A project ID has no newline, and the other parts are fixed shapes.
  return `${projectId}\n${generation}\n${actor}`;
}

/** The visits not queued at or before an erase of their person. */
async function withoutErased(
  tx: DbOrTx,
  visits: ReadonlyArray<PeopleVisit>,
): Promise<ReadonlyArray<PeopleVisit>> {
  const people = new Map<string, { project_id: string; generation: number; actor: string }>();
  for (const visit of visits) {
    people.set(personKey(visit.projectId, visit.generation, visit.actor), {
      project_id: visit.projectId,
      generation: visit.generation,
      actor: visit.actor,
    });
  }
  const erased = await tx.execute<{
    project_id: string;
    generation: number;
    actor: string;
    erased_ms: number;
  }>(sql`
    SELECT e.project_id, e.generation, e.actor,
      (extract(epoch from e.erased_at) * 1000)::float8 AS erased_ms
    FROM people_erased e
    JOIN jsonb_to_recordset(${JSON.stringify([...people.values()])}::jsonb)
      AS v(project_id text, generation int, actor text)
      ON e.project_id = v.project_id AND e.generation = v.generation AND e.actor = v.actor`);
  if (erased.rows.length === 0) {
    return visits;
  }
  const cutoffs = new Map(
    erased.rows.map((row) => [
      personKey(row.project_id, Number(row.generation), row.actor),
      Number(row.erased_ms),
    ]),
  );
  return visits.filter((visit) => {
    const cutoff = cutoffs.get(personKey(visit.projectId, visit.generation, visit.actor));
    return cutoff === undefined || visit.at > cutoff;
  });
}

/**
 * Drops erased visits and upserts the rest in one transaction that holds the erase keys of
 * the batch's projects shared: an erase either runs after this commits and deletes what it
 * wrote, or commits first, and then this reads its cutoffs.
 */
function writeVisits(db: DbOrTx, visits: ReadonlyArray<PeopleVisit>) {
  return db.transaction(async (tx) => {
    await lockPeopleProjects(
      tx,
      visits.map((visit) => visit.projectId),
      'shared',
    );
    const kept = await withoutErased(tx, visits);
    if (kept.length > 0) {
      await writeDays(tx, dayRecords(kept));
    }
  });
}

/** Adds `days` to each project's `incomplete_days`, under the same switch check. */
function markIncomplete(
  db: DbOrTx,
  marks: ReadonlyArray<{ project_id: string; generation: number; days: Array<string> }>,
) {
  return db.execute(sql`
    INSERT INTO people_stats (project_id, generation, incomplete_days)
    SELECT v.project_id, v.generation, v.days
    FROM jsonb_to_recordset(${JSON.stringify(marks)}::jsonb)
      AS v(project_id text, generation int, days date[])
    JOIN projects p ON p.id = v.project_id AND p.status = 'active'
      AND p.people_enabled AND p.people_generation = v.generation
    ORDER BY v.project_id
    ON CONFLICT (project_id) DO UPDATE
    SET incomplete_days = ARRAY(
      SELECT DISTINCT d FROM unnest(people_stats.incomplete_days || excluded.incomplete_days) d
      ORDER BY d
    )
    WHERE people_stats.generation = excluded.generation
      AND NOT people_stats.incomplete_days @> excluded.incomplete_days`);
}

/** The SQLSTATE of a failed query, or a fixed word. Never the message. */
function errorCode(error: unknown): string {
  for (let value = error, depth = 0; depth < 3; depth++) {
    if (typeof value !== 'object' || value === null) {
      break;
    }
    const code = (value as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0 && code.length <= 16) {
      return code;
    }
    value = (value as { cause?: unknown }).cause;
  }
  return error instanceof Error && error.message === WRITE_TIMEOUT ? 'timeout' : 'unknown';
}

/**
 * Writes the People rows of one usage batch. Never throws: on failure it marks
 * each project's days as maybe incomplete (best effort, 1 s wait) and logs.
 */
export async function recordPeople(db: DbOrTx, visits: ReadonlyArray<PeopleVisit>): Promise<void> {
  if (visits.length === 0) {
    return;
  }
  try {
    await within({ ms: PEOPLE_WRITE_DEADLINE_MS, reason: writeTimeout }, () =>
      writeVisits(db, visits),
    );
    return;
  } catch (error) {
    const code = errorCode(error);
    const records = dayRecords(visits);
    const marks = new Map<
      string,
      { project_id: string; generation: number; days: Array<string> }
    >();
    for (const record of records) {
      let mark = marks.get(record.project_id);
      if (!mark) {
        mark = { project_id: record.project_id, generation: record.generation, days: [] };
        marks.set(record.project_id, mark);
      }
      if (!mark.days.includes(record.day)) {
        mark.days.push(record.day);
        console.error('[people] write failed', {
          code,
          project: record.project_id,
          day: record.day,
        });
      }
    }
    try {
      await within({ ms: MARK_DEADLINE_MS, reason: writeTimeout }, () =>
        markIncomplete(db, [...marks.values()]),
      );
    } catch (markError) {
      console.error('[people] incomplete mark failed', { code: errorCode(markError) });
    }
  }
}
