/**
 * The People lane (design doc 0108): builds each project's `people_stats` body from
 * `people_days` on the 1h tier, plus a daily part. Postgres only: it never calls
 * Cloudflare. It runs in the InsightsScheduler alarm after the Insights tick.
 *
 *   alarm ─▶ DO state insights:people {hour, more, failed?}
 *            same hour and no `more` ─▶ nothing (no Postgres)
 *            else ─▶ due projects (≤ 50, oldest stats first, none that failed
 *                    this hour) ─▶ for each, under a 20 s budget:
 *                     save the state with this project in `failed`
 *                     merge people_first_seen
 *                     ─▶ one snapshot: actives and new people per day, and the
 *                        daily part (first pass at or after 01:00 UTC): areas,
 *                        new people per week, weekly cohorts
 *                     ─▶ upsert people_stats only while People is still on
 *            every transaction: statement timeout 10 s, lock timeout 5 s
 *            the merge and the actives: at most 7 days a statement
 *
 * Areas and weekly return cells under 5 people are hidden here, so every stored body is
 * already safe to show. Actives, new people and cohort sizes are kept as they are.
 */
import { deadline } from '@void/deploy-core/async';
import { sql } from 'drizzle-orm';
import type { Db, DbOrTx } from '../../db.ts';
import { ALARM_LAG_MS, DAY_MS, HOUR_MS, TICK_MS } from '../insights/plan.ts';
import { PEOPLE_DAYS_KEPT, PEOPLE_FIRST_SEEN_KEPT } from './schema.ts';

/** Groups with fewer people than this are hidden. */
export const PEOPLE_MIN_GROUP = 5;
/** Projects one pass builds. */
export const PEOPLE_PROJECTS_PER_PASS = 50;
/** Days of totals kept in a stored body (13 months, as `people_first_seen`). */
export const PEOPLE_SERIES_DAYS = PEOPLE_FIRST_SEEN_KEPT;
/** The daily part runs on the first pass at or after this UTC hour. */
export const PEOPLE_DAILY_HOUR = 1;
/**
 * UTC days each pass reads again, today included. The usage queue keeps a message up to 4
 * days (Cloudflare's default retention; the platform sets none), so a write can land late on
 * the 4th day after its day, after that day's last pass; the next pass is then 5 days on.
 * 7 days covers that plus a lane that runs late, and puts a late visit into its own day's
 * actives, `people_first_seen` and new people. The daily part reads its whole range again
 * each day, so the next one counts it too.
 */
export const PEOPLE_RECHECK_DAYS = 7;
/** Weeks of new people and of cohorts; each cohort follows up to 8 weeks. */
const WEEKS = 12;
const COHORT_FOLLOW_WEEKS = 8;
const AREAS_LISTED = 50;
const STATE_KEY = 'insights:people';
/**
 * Limits for each lane statement. The 20 s budget is checked only between projects, so these
 * keep one statement, or a wait behind an erase or a migration, from running on. A statement
 * reads at most `PEOPLE_RECHECK_DAYS` days ({@link dayPieces}), so a project that fell behind
 * runs more statements, each no slower than a current project's; its build can outlast the
 * budget once while it catches up.
 */
export const PEOPLE_STATEMENT_TIMEOUT_MS = 10_000;
export const PEOPLE_LOCK_TIMEOUT_MS = 5000;

export const PEOPLE_RANGES = ['7d', '30d', '90d'] as const;
export type PeopleRange = (typeof PEOPLE_RANGES)[number];
const RANGE_DAYS: Readonly<Record<PeopleRange, number>> = { '7d': 7, '30d': 30, '90d': 90 };

export type PeopleSeriesDay = {
  day: string;
  daily: number;
  weekly: number;
  monthly: number;
  new: number;
};

/** What `people_stats.body` holds. Small groups are already hidden. */
export type StoredPeopleBody = {
  /** One entry per UTC day since People started, oldest first, at most 396. */
  series: Array<PeopleSeriesDay>;
  newByWeek: Array<{ week: string; people: number }>;
  cohorts: Array<{ week: string; people: number; weeks: Array<number | null> }>;
  /** Per range, `null` before the first daily part. */
  areas: Record<PeopleRange, Array<{ area: string; people: number }>> | null;
  areasHidden: Record<PeopleRange, number>;
};

// ---------------------------------------------------------------------------
// UTC days as `YYYY-MM-DD`.
// ---------------------------------------------------------------------------

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function dayStartMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

export function addDays(day: string, days: number): string {
  return utcDay(dayStartMs(day) + days * DAY_MS);
}

/** The Monday that starts the UTC ISO week of `day`. */
export function isoWeekStart(day: string): string {
  const weekday = new Date(dayStartMs(day)).getUTCDay();
  return addDays(day, -(weekday === 0 ? 6 : weekday - 1));
}

function laterDay(a: string, b: string): string {
  return a > b ? a : b;
}

function earlierDay(a: string, b: string): string {
  return a < b ? a : b;
}

/** A count, or `null` when it is a group under 5. */
export function hideSmall(people: number): number | null {
  return people < PEOPLE_MIN_GROUP ? null : people;
}

// ---------------------------------------------------------------------------
// The stored body, read back defensively: a row the usage consumer made to mark
// a day holds `{}`.
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function emptyRanges(): Record<PeopleRange, number> {
  return { '7d': 0, '30d': 0, '90d': 0 };
}

export function emptyStoredPeopleBody(): StoredPeopleBody {
  return { series: [], newByWeek: [], cohorts: [], areas: null, areasHidden: emptyRanges() };
}

export function parseStoredPeopleBody(value: unknown): StoredPeopleBody {
  const body = emptyStoredPeopleBody();
  if (!isRecord(value)) {
    return body;
  }
  if (Array.isArray(value.series)) {
    for (const entry of value.series) {
      if (isRecord(entry) && typeof entry.day === 'string') {
        body.series.push({
          day: entry.day,
          daily: count(entry.daily),
          weekly: count(entry.weekly),
          monthly: count(entry.monthly),
          new: count(entry.new),
        });
      }
    }
  }
  if (Array.isArray(value.newByWeek)) {
    for (const entry of value.newByWeek) {
      if (isRecord(entry) && typeof entry.week === 'string') {
        body.newByWeek.push({ week: entry.week, people: count(entry.people) });
      }
    }
  }
  if (Array.isArray(value.cohorts)) {
    for (const entry of value.cohorts) {
      if (isRecord(entry) && typeof entry.week === 'string' && Array.isArray(entry.weeks)) {
        body.cohorts.push({
          week: entry.week,
          people: count(entry.people),
          weeks: entry.weeks.map((cell) => (cell === null ? null : hideSmall(count(cell)))),
        });
      }
    }
  }
  if (isRecord(value.areas)) {
    const stored = value.areas;
    const areas = {} as Record<PeopleRange, Array<{ area: string; people: number }>>;
    for (const range of PEOPLE_RANGES) {
      const list = stored[range];
      areas[range] = Array.isArray(list)
        ? list.flatMap((entry) =>
            isRecord(entry) && typeof entry.area === 'string' && count(entry.people) > 0
              ? [{ area: entry.area, people: count(entry.people) }]
              : [],
          )
        : [];
    }
    body.areas = areas;
  }
  if (isRecord(value.areasHidden)) {
    for (const range of PEOPLE_RANGES) {
      body.areasHidden[range] = count(value.areasHidden[range]);
    }
  }
  return body;
}

// ---------------------------------------------------------------------------
// One project.
// ---------------------------------------------------------------------------

export type DuePeopleProject = Readonly<{
  id: string;
  generation: number;
  /** `people_since` in epoch ms, or `null`. */
  sinceMs: number | null;
  statsGeneration: number | null;
  dailyThrough: string | null;
  firstSeenThrough: string | null;
}>;

type DueRow = {
  id: string;
  generation: number;
  since_ms: number | null;
  stats_generation: number | null;
  daily_through: string | null;
  first_seen_through: string | null;
};

/**
 * Projects with People on whose stats are older than this hour, at most 50, oldest stats
 * first so a backlog that outlasts the hour still reaches every project. `skip` holds the
 * projects that failed this hour.
 */
async function dueProjects(
  db: DbOrTx,
  hourStart: number,
  skip: ReadonlyArray<string>,
): Promise<Array<DuePeopleProject>> {
  const result = await db.execute<DueRow>(sql`
    SELECT p.id, p.people_generation AS generation,
      (extract(epoch from p.people_since) * 1000)::float8 AS since_ms,
      s.generation AS stats_generation,
      to_char(s.daily_through, 'YYYY-MM-DD') AS daily_through,
      to_char(s.first_seen_through, 'YYYY-MM-DD') AS first_seen_through
    FROM projects p LEFT JOIN people_stats s ON s.project_id = p.id
    WHERE p.people_enabled AND p.status = 'active' AND p.people_generation > 0
      AND (s.project_id IS NULL OR s.generation <> p.people_generation
        OR s.generated_at IS NULL OR s.generated_at < ${new Date(hourStart).toISOString()}::timestamptz)
      AND p.id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(skip)}::jsonb))
    ORDER BY s.generated_at ASC NULLS FIRST, p.id
    LIMIT ${PEOPLE_PROJECTS_PER_PASS}`);
  return result.rows.map((row) => ({
    id: row.id,
    generation: Number(row.generation),
    sinceMs: row.since_ms === null ? null : Number(row.since_ms),
    statsGeneration: row.stats_generation === null ? null : Number(row.stats_generation),
    dailyThrough: row.daily_through,
    firstSeenThrough: row.first_seen_through,
  }));
}

/** Every holder takes this key first; an erase across every project holds it exclusive. */
const PEOPLE_ERASE_ALL_KEY = 'void:people-erase';

/**
 * Keeps an erase apart from the writes that could bring a person back, with one key per
 * project. The merge reads day rows and writes first-seen rows in one statement, so an erase
 * that ran in between could leave a row behind. The usage consumer's write checks the erase
 * cutoffs and then inserts, so an erase that committed in between could miss its row. The
 * switch can start a new generation, which an erase that already read the generations would
 * not cover. All three hold their projects' keys shared and an erase holds them exclusive,
 * each inside its own transaction, and the erase reads the generations only once it holds
 * them: each of the others either commits before the erase reads, or starts after the erase
 * committed. Shared holders never wait for each other.
 *
 * Each holder first takes one platform-wide key shared, which an erase across every project
 * takes exclusive instead of a key per project ({@link lockAllPeopleProjects}): a transaction
 * can hold only so many locks, and every project that ever had People would need one. Keys
 * are taken in one statement, the platform-wide key first and then in project ID order, so
 * two holders never wait for each other in a circle.
 */
export async function lockPeopleProjects(
  tx: DbOrTx,
  projectIds: Iterable<string>,
  mode: 'shared' | 'exclusive',
): Promise<void> {
  const ids = [...new Set(projectIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (ids.length === 0) {
    return;
  }
  const keys = [PEOPLE_ERASE_ALL_KEY, ...ids.map((id) => `void:people-erase:${id}`)];
  // Rows come in array order (WITH ORDINALITY), and ORDER BY keeps it, so the calls run in it.
  await tx.execute(sql`
    SELECT CASE WHEN k.n = 1 OR ${mode}::text = 'shared'
      THEN pg_advisory_xact_lock_shared(hashtextextended(k.key, 0))
      ELSE pg_advisory_xact_lock(hashtextextended(k.key, 0)) END
    FROM jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) WITH ORDINALITY AS k(key, n)
    ORDER BY k.n`);
}

/**
 * For an erase across every project: the platform-wide key exclusive, one lock however many
 * projects there are. It waits for every holder of a project key and keeps new ones out.
 */
export async function lockAllPeopleProjects(tx: DbOrTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${PEOPLE_ERASE_ALL_KEY}, 0))`);
}

/**
 * `from` through `through` in pieces of at most `PEOPLE_RECHECK_DAYS` days, oldest first: one
 * piece for a current project. A statement that read the whole range would grow with the days
 * a project fell behind, until it passed the statement timeout on every pass, and a failed
 * build never moves its range on.
 */
function dayPieces(from: string, through: string): Array<[from: string, through: string]> {
  const pieces: Array<[string, string]> = [];
  for (let start = from; start <= through; start = addDays(start, PEOPLE_RECHECK_DAYS)) {
    pieces.push([start, earlierDay(addDays(start, PEOPLE_RECHECK_DAYS - 1), through)]);
  }
  return pieces;
}

/** Sets the lane's statement and lock timeouts for the rest of this transaction. */
async function limitLaneStatements(tx: DbOrTx): Promise<void> {
  await tx.execute(sql`SELECT
    set_config('statement_timeout', ${String(PEOPLE_STATEMENT_TIMEOUT_MS)}, true),
    set_config('lock_timeout', ${String(PEOPLE_LOCK_TIMEOUT_MS)}, true)`);
}

/** Folds `people_days` from `from` through `through` into `people_first_seen`, while People is on. */
async function mergeFirstSeen(
  db: DbOrTx,
  project: DuePeopleProject,
  from: string,
  through: string,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO people_first_seen (project_id, generation, actor, first_day, last_day)
    SELECT d.project_id, d.generation, d.actor, min(d.day), max(d.day)
    FROM people_days d
    WHERE d.project_id = ${project.id} AND d.generation = ${project.generation}
      AND d.day >= ${from}::date AND d.day <= ${through}::date
      AND EXISTS (SELECT 1 FROM projects p WHERE p.id = ${project.id}
        AND p.people_enabled AND p.people_generation = ${project.generation})
    GROUP BY d.project_id, d.generation, d.actor
    ORDER BY d.actor
    ON CONFLICT (project_id, generation, actor) DO UPDATE
    SET first_day = LEAST(people_first_seen.first_day, excluded.first_day),
      last_day = GREATEST(people_first_seen.last_day, excluded.last_day)
    WHERE excluded.first_day < people_first_seen.first_day
      OR excluded.last_day > people_first_seen.last_day`);
}

/**
 * Distinct people on each day from `from` through `through`, and in the 7 and 30 days ending
 * on it, and new people on each of those days.
 */
async function activesByDay(
  db: DbOrTx,
  project: DuePeopleProject,
  from: string,
  through: string,
): Promise<Map<string, PeopleSeriesDay>> {
  const span = Math.round((dayStartMs(through) - dayStartMs(from)) / DAY_MS);
  const actives = await db.execute<{ day: string; daily: number; weekly: number; monthly: number }>(
    sql`
      SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
        (count(DISTINCT pd.actor) FILTER (WHERE pd.day = d.day))::int AS daily,
        (count(DISTINCT pd.actor) FILTER (WHERE pd.day > d.day - 7))::int AS weekly,
        count(DISTINCT pd.actor)::int AS monthly
      FROM (SELECT ${from}::date + n AS day FROM generate_series(0, ${span}::int) AS n) d
      JOIN people_days pd ON pd.project_id = ${project.id} AND pd.generation = ${project.generation}
        AND pd.day > d.day - 30 AND pd.day <= d.day
      GROUP BY d.day`,
  );
  const fresh = await db.execute<{ day: string; people: number }>(sql`
    SELECT to_char(first_day, 'YYYY-MM-DD') AS day, count(*)::int AS people
    FROM people_first_seen
    WHERE project_id = ${project.id} AND generation = ${project.generation}
      AND first_day >= ${from}::date AND first_day <= ${through}::date
    GROUP BY first_day`);
  const days = new Map<string, PeopleSeriesDay>();
  for (let day = from; day <= through; day = addDays(day, 1)) {
    days.set(day, { day, daily: 0, weekly: 0, monthly: 0, new: 0 });
  }
  for (const row of actives.rows) {
    const entry = days.get(row.day);
    if (entry) {
      entry.daily = Number(row.daily);
      entry.weekly = Number(row.weekly);
      entry.monthly = Number(row.monthly);
    }
  }
  for (const row of fresh.rows) {
    const entry = days.get(row.day);
    if (entry) {
      entry.new = Number(row.people);
    }
  }
  return days;
}

/** Areas by distinct people over the 7, 30 and 90 days ending on `through`; groups under 5 hidden. */
async function areasThrough(
  db: DbOrTx,
  project: DuePeopleProject,
  through: string,
): Promise<Pick<StoredPeopleBody, 'areas' | 'areasHidden'>> {
  const result = await db.execute<{ area: string; d7: number; d30: number; d90: number }>(sql`
    SELECT a.area,
      (count(DISTINCT pd.actor) FILTER (WHERE pd.day > ${through}::date - 7))::int AS d7,
      (count(DISTINCT pd.actor) FILTER (WHERE pd.day > ${through}::date - 30))::int AS d30,
      count(DISTINCT pd.actor)::int AS d90
    FROM people_days pd CROSS JOIN LATERAL unnest(pd.areas) AS a(area)
    WHERE pd.project_id = ${project.id} AND pd.generation = ${project.generation}
      AND pd.day > ${through}::date - 90 AND pd.day <= ${through}::date
    GROUP BY a.area`);
  const columns: Readonly<Record<PeopleRange, 'd7' | 'd30' | 'd90'>> = {
    '7d': 'd7',
    '30d': 'd30',
    '90d': 'd90',
  };
  const areas = {} as Record<PeopleRange, Array<{ area: string; people: number }>>;
  const areasHidden = emptyRanges();
  for (const range of PEOPLE_RANGES) {
    const listed: Array<{ area: string; people: number }> = [];
    for (const row of result.rows) {
      const people = Number(row[columns[range]]);
      if (people <= 0) {
        continue;
      }
      if (hideSmall(people) === null) {
        areasHidden[range]++;
      } else {
        listed.push({ area: row.area, people });
      }
    }
    listed.sort((a, b) => b.people - a.people || (a.area < b.area ? -1 : a.area > b.area ? 1 : 0));
    areas[range] = listed.slice(0, AREAS_LISTED);
  }
  return { areas, areasHidden };
}

/**
 * New people per finished ISO week (12), and how many of each week's new people came back
 * in each of the 8 weeks after it. Weeks not over on `through` are left out, and so are
 * weeks before People started.
 */
async function weeksThrough(
  db: DbOrTx,
  project: DuePeopleProject,
  through: string,
  sinceDay: string | null,
): Promise<Pick<StoredPeopleBody, 'newByWeek' | 'cohorts'>> {
  const current = isoWeekStart(through);
  const lastWeek = addDays(current, 6) <= through ? current : addDays(current, -7);
  let firstWeek = addDays(lastWeek, -7 * (WEEKS - 1));
  if (sinceDay !== null) {
    firstWeek = laterDay(firstWeek, isoWeekStart(sinceDay));
  }
  if (firstWeek > lastWeek) {
    return { newByWeek: [], cohorts: [] };
  }
  const lastDay = addDays(lastWeek, 6);
  const cohortWeek = sql`(first_day - (extract(isodow from first_day)::int - 1))`;
  const sizes = await db.execute<{ week: string; people: number }>(sql`
    SELECT to_char(${cohortWeek}, 'YYYY-MM-DD') AS week, count(*)::int AS people
    FROM people_first_seen
    WHERE project_id = ${project.id} AND generation = ${project.generation}
      AND first_day >= ${firstWeek}::date AND first_day <= ${lastDay}::date
    GROUP BY 1`);
  const returns = await db.execute<{ week: string; weeks_after: number; people: number }>(
    sql`
      WITH cohort AS (
        SELECT actor, ${cohortWeek} AS week
        FROM people_first_seen
        WHERE project_id = ${project.id} AND generation = ${project.generation}
          AND first_day >= ${firstWeek}::date AND first_day <= ${lastDay}::date
      )
      SELECT to_char(c.week, 'YYYY-MM-DD') AS week, ((pd.day - c.week) / 7)::int AS weeks_after,
        count(DISTINCT pd.actor)::int AS people
      FROM cohort c
      JOIN people_days pd ON pd.project_id = ${project.id}
        AND pd.generation = ${project.generation} AND pd.actor = c.actor
        AND pd.day >= c.week + 7 AND pd.day < c.week + ${7 * (COHORT_FOLLOW_WEEKS + 1)}::int
        AND pd.day <= ${lastDay}::date
      GROUP BY c.week, 2`,
  );
  const sizeOf = new Map(sizes.rows.map((row) => [row.week, Number(row.people)]));
  const returned = new Map(
    returns.rows.map((row) => [`${row.week}/${Number(row.weeks_after)}`, Number(row.people)]),
  );
  const newByWeek: StoredPeopleBody['newByWeek'] = [];
  const cohorts: StoredPeopleBody['cohorts'] = [];
  for (let week = firstWeek; week <= lastWeek; week = addDays(week, 7)) {
    const people = sizeOf.get(week) ?? 0;
    newByWeek.push({ week, people });
    if (people === 0) {
      continue;
    }
    const weeks: Array<number | null> = [];
    for (let offset = 1; offset <= COHORT_FOLLOW_WEEKS; offset++) {
      if (addDays(week, 7 * offset + 6) > lastDay) {
        break;
      }
      weeks.push(hideSmall(returned.get(`${week}/${offset}`) ?? 0));
    }
    cohorts.push({ week, people, weeks });
  }
  return { newByWeek, cohorts };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  let hex = '';
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Writes the stats row only while People is still on with the same generation. `FOR SHARE`
 * waits for a switch that is changing the project row, and then sees its result, so an
 * "off" in between (which deletes the row) leaves no row behind. `generated_at` always
 * moves; `body` is rewritten only when its hash changed.
 */
async function writeStats(
  db: DbOrTx,
  project: DuePeopleProject,
  body: StoredPeopleBody,
  now: number,
  dailyThrough: string | null,
  firstSeenThrough: string,
): Promise<boolean> {
  const json = JSON.stringify(body);
  const result = await db.execute<{ project_id: string }>(sql`
    INSERT INTO people_stats AS s (project_id, generation, body, body_hash, generated_at,
      daily_through, first_seen_through)
    (SELECT p.id, ${project.generation}::int, ${json}::jsonb, ${await sha256Hex(json)},
      ${new Date(now).toISOString()}::timestamptz, ${dailyThrough}::date,
      ${firstSeenThrough}::date
    FROM projects p
    WHERE p.id = ${project.id} AND p.status = 'active' AND p.people_enabled
      AND p.people_generation = ${project.generation}
    FOR SHARE)
    ON CONFLICT (project_id) DO UPDATE SET
      generation = excluded.generation,
      body = CASE WHEN s.body_hash IS NOT DISTINCT FROM excluded.body_hash
        THEN s.body ELSE excluded.body END,
      body_hash = excluded.body_hash,
      generated_at = excluded.generated_at,
      daily_through = excluded.daily_through,
      first_seen_through = excluded.first_seen_through,
      incomplete_days = CASE WHEN s.generation = excluded.generation
        THEN s.incomplete_days ELSE '{}'::date[] END
    RETURNING s.project_id`);
  return result.rows.length > 0;
}

/** Builds and stores one project's body. Returns whether a row was written. */
export async function buildPeopleStats(
  db: Db,
  project: DuePeopleProject,
  now: number,
): Promise<boolean> {
  const today = utcDay(now);
  const yesterday = addDays(today, -1);
  const recheckFrom = addDays(today, -(PEOPLE_RECHECK_DAYS - 1));
  const sinceDay = project.sinceMs === null ? null : utcDay(project.sinceMs);
  // A new generation starts clean: its first pass reads every kept day since People started.
  const fresh = project.statsGeneration !== project.generation;
  const oldest = addDays(today, -(PEOPLE_DAYS_KEPT - 1));
  let from =
    fresh || project.firstSeenThrough === null
      ? (sinceDay ?? oldest)
      : earlierDay(project.firstSeenThrough, recheckFrom);
  from = laterDay(from, oldest);
  if (sinceDay !== null) {
    from = laterDay(from, sinceDay);
  }
  from = earlierDay(from, today);

  // A transaction per piece, so an erase waits for one piece at most. Each piece is a whole
  // merge of its days, and merging a day again changes nothing.
  for (const [start, through] of dayPieces(from, today)) {
    await db.transaction(async (tx) => {
      await limitLaneStatements(tx);
      await lockPeopleProjects(tx, [project.id], 'shared');
      await mergeFirstSeen(tx, project, start, through);
    });
  }

  const dailyDue =
    new Date(now).getUTCHours() >= PEOPLE_DAILY_HOUR &&
    (sinceDay === null || sinceDay <= yesterday) &&
    (fresh || project.dailyThrough === null || project.dailyThrough < yesterday);
  // Every read sees one snapshot, so an erase that commits meanwhile cannot show more people
  // coming back than a cohort holds, or more new people on a day than were active.
  const body = await db.transaction(
    async (tx) => {
      await limitLaneStatements(tx);
      let previous = emptyStoredPeopleBody();
      if (!fresh) {
        const [row] = (
          await tx.execute<{ body: unknown }>(
            sql`SELECT body FROM people_stats WHERE project_id = ${project.id}`,
          )
        ).rows;
        previous = parseStoredPeopleBody(row?.body);
      }
      const keepFrom = addDays(today, -(PEOPLE_SERIES_DAYS - 1));
      const series = previous.series.filter((entry) => entry.day >= keepFrom && entry.day < from);
      for (const [start, through] of dayPieces(from, today)) {
        series.push(...(await activesByDay(tx, project, start, through)).values());
      }
      const built: StoredPeopleBody = { ...previous, series };
      if (dailyDue) {
        Object.assign(
          built,
          await areasThrough(tx, project, yesterday),
          await weeksThrough(tx, project, yesterday, sinceDay),
        );
      }
      return built;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  const dailyThrough = dailyDue ? yesterday : fresh ? null : project.dailyThrough;
  return db.transaction(async (tx) => {
    await limitLaneStatements(tx);
    return writeStats(tx, project, body, now, dailyThrough, today);
  });
}

// ---------------------------------------------------------------------------
// The lane, run by the scheduler alarm.
// ---------------------------------------------------------------------------

export type PeopleLaneState = {
  hour: number;
  more: boolean;
  /** Projects that failed in `hour`; they wait for the next hour. */
  failed?: Array<string>;
};

export type PeopleLaneInput = Readonly<{
  storage: Pick<DurableObjectStorage, 'get' | 'put'>;
  now: number;
  /** `PLATFORM_RUNTIME_LOGS=minimal`: People is not offered, so the lane does nothing. */
  minimal: boolean;
  /** Projects are started only while this much time is left. */
  budgetMs: number;
  db: () => Db;
}>;

export type PeopleLaneResult = Readonly<{ opened: boolean; built: number; more: boolean }>;

/**
 * A short code for a failure, such as a Postgres SQLSTATE; never the error itself, whose
 * detail can hold a row. Drizzle keeps the driver's error as `cause`.
 */
export function peopleErrorCode(error: unknown): string {
  for (let current = error, depth = 0; isRecord(current) && depth < 3; depth++) {
    if (typeof current.code === 'string') {
      return current.code;
    }
    current = current.cause;
  }
  return error instanceof Error ? error.name : typeof error;
}

/**
 * One pass. It opens Postgres only in a new hour or while the last pass left work
 * (`more`), so a quiet tick touches only Durable Object storage. A full page or a used-up
 * budget sets `more`. A project that fails, or whose build never returns, is logged or left
 * in `failed` and waits for the next hour, so a slow failure cannot use up every pass.
 */
export async function runPeopleLane(input: PeopleLaneInput): Promise<PeopleLaneResult> {
  if (input.minimal) {
    return { opened: false, built: 0, more: false };
  }
  const hourStart = Math.floor(input.now / HOUR_MS) * HOUR_MS;
  const state = await input.storage.get<PeopleLaneState>(STATE_KEY);
  if (state && state.hour >= hourStart && !state.more) {
    return { opened: false, built: 0, more: false };
  }
  const failed =
    state?.hour === hourStart && Array.isArray(state.failed)
      ? state.failed.filter((id) => typeof id === 'string')
      : [];
  using time = deadline(input.budgetMs);
  const db = input.db();
  const due = await db.transaction(async (tx) => {
    await limitLaneStatements(tx);
    return dueProjects(tx, hourStart, failed);
  });
  let more = due.length >= PEOPLE_PROJECTS_PER_PASS;
  let built = 0;
  for (const project of due) {
    if (time.aborted) {
      more = true;
      break;
    }
    // Saved first with this project in `failed`: if the runtime kills the alarm during its
    // build, the next alarm goes on with the rest and leaves this one for the next hour.
    await input.storage.put(STATE_KEY, {
      hour: hourStart,
      more: true,
      failed: [...failed, project.id],
    } satisfies PeopleLaneState);
    try {
      if (await buildPeopleStats(db, project, input.now)) {
        built++;
      }
    } catch (error) {
      failed.push(project.id);
      console.error('[people] stats build failed', {
        project: project.id,
        code: peopleErrorCode(error),
      });
    }
  }
  await input.storage.put(
    STATE_KEY,
    (failed.length > 0
      ? { hour: hourStart, more, failed }
      : { hour: hourStart, more }) satisfies PeopleLaneState,
  );
  return { opened: true, built, more };
}

/** Days in a People range. */
export function peopleRangeDays(range: PeopleRange): number {
  return RANGE_DAYS[range];
}

/**
 * The latest the lane's next alarm may be: one tick away while the last pass left work, else
 * the first alarm of the next hour. A tick that is not paused always sets its alarm no later,
 * so this only pulls back an alarm that a pause or a 429 put further out.
 */
export function peopleLaneDueAt(now: number, more: boolean): number {
  return more ? now + TICK_MS : Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS + ALARM_LAG_MS;
}
