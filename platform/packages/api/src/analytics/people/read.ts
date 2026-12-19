/**
 * The People read path (design doc 0108): `GET /projects/:id/analytics?report=people` and
 * the overview's `people` field. One `people_stats` select, which also reads whether the
 * project is protected, only while People is on: no Cloudflare call, no KV read and no read
 * budget. The lane (`stats.ts`) already hid groups under 5, so the stored body is shown as
 * it is.
 */
import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../../db.ts';
import type { Project } from '../../types.ts';
import { ALARM_LAG_MS, DAY_MS, HOUR_MS, MINUTE_MS, nextRunAt } from '../insights/plan.ts';
import type { PeopleActive, PeopleReportBody } from '../insights/report-types.ts';
import { visitTime } from '../visit-queries.ts';
import type { ProjectAnalyticsBody } from '../visit-queries.ts';
import {
  PEOPLE_DAILY_HOUR,
  PEOPLE_RANGES,
  addDays,
  dayStartMs,
  emptyStoredPeopleBody,
  parseStoredPeopleBody,
  peopleRangeDays,
  utcDay,
} from './stats.ts';
import type { PeopleRange, StoredPeopleBody } from './stats.ts';

/** The lists' daily update runs at 01:00 UTC; this is when a reader can expect it. */
const DAILY_EXPECTED_MS = PEOPLE_DAILY_HOUR * HOUR_MS + 5 * MINUTE_MS;

/** A range People does not count, such as `24h`. The route answers it with a 400. */
export class PeopleRangeError extends Error {}

export type PeopleProject = Pick<
  Project,
  'id' | 'analytics_enabled' | 'people_enabled' | 'people_generation' | 'people_since'
>;

type StatsRow = {
  generation: number | null;
  body: unknown;
  generated_ms: number | null;
  daily_through: string | null;
  incomplete: unknown;
  access_protected: boolean;
};

type PeopleStats = Readonly<{
  body: StoredPeopleBody;
  generatedAt: number | null;
  dailyThrough: string | null;
  incompleteDays: ReadonlyArray<string>;
}>;

function isPeopleRange(range: string): range is PeopleRange {
  return (PEOPLE_RANGES as ReadonlyArray<string>).includes(range);
}

function iso(ms: number): string {
  return visitTime(new Date(ms));
}

function timeMs(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The project's stats of its current generation, or `null` before the lane's first pass, and
 * whether Project Zero Trust protects it, in one select.
 */
async function readStats(
  db: DbOrTx,
  project: PeopleProject,
): Promise<{ stats: PeopleStats | null; accessProtected: boolean }> {
  const [row] = (
    await db.execute<StatsRow>(sql`
      SELECT s.generation, s.body,
        (extract(epoch from s.generated_at) * 1000)::float8 AS generated_ms,
        to_char(s.daily_through, 'YYYY-MM-DD') AS daily_through,
        to_jsonb(ARRAY(SELECT to_char(d, 'YYYY-MM-DD') FROM unnest(s.incomplete_days) AS d
          ORDER BY d)) AS incomplete,
        EXISTS (SELECT 1 FROM project_zero_trust z
          WHERE z.project_id = ${project.id} AND z.desired_protected) AS access_protected
      FROM (SELECT 1) AS one LEFT JOIN people_stats s ON s.project_id = ${project.id}`)
  ).rows;
  const accessProtected = row?.access_protected === true;
  if (!row || row.generation === null || Number(row.generation) !== project.people_generation) {
    return { stats: null, accessProtected };
  }
  return {
    stats: {
      body: parseStoredPeopleBody(row.body),
      generatedAt: row.generated_ms === null ? null : Number(row.generated_ms),
      dailyThrough: row.daily_through,
      incompleteDays: Array.isArray(row.incomplete)
        ? row.incomplete.filter((day): day is string => typeof day === 'string')
        : [],
    },
    accessProtected,
  };
}

function activeOf(stats: PeopleStats | null): PeopleActive | null {
  const newest = stats?.generatedAt === null ? undefined : stats?.body.series.at(-1);
  return newest
    ? { day: newest.day, daily: newest.daily, weekly: newest.weekly, monthly: newest.monthly }
    : null;
}

/**
 * The next pass that builds the project. The lane builds each project once an hour, on its
 * first alarm of the hour, so a project it has not built this hour waits for the next hour
 * once that alarm is past.
 */
function nextHourly(generatedAt: number | null, now: number): number {
  const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  return generatedAt !== null && generatedAt >= hourStart
    ? hourStart + HOUR_MS + ALARM_LAG_MS
    : nextRunAt(now, HOUR_MS, ALARM_LAG_MS);
}

/**
 * The next daily part: 01:05 UTC, tomorrow once today's is done or People started today,
 * or the next hourly pass when today's is late.
 */
function nextDaily(
  dailyThrough: string | null,
  sinceDay: string | null,
  generatedAt: number | null,
  now: number,
): number {
  const today = utcDay(now);
  const yesterday = addDays(today, -1);
  const todayAt = dayStartMs(today) + DAILY_EXPECTED_MS;
  const done = dailyThrough !== null && dailyThrough >= yesterday;
  const waitsForAFullDay = sinceDay !== null && sinceDay > yesterday;
  if (done || waitsForAFullDay) {
    return todayAt + DAY_MS;
  }
  return now < todayAt ? todayAt : nextHourly(generatedAt, now);
}

/**
 * The People report. `enabled` and `settingPending` keep their visit analytics meaning
 * from the saved column; People's own switch is `people.enabled`. Minimal runtime logs
 * offer no People, so the body is the "off" one with `pathsHidden`. A range People does not
 * count throws {@link PeopleRangeError}.
 */
export async function readPeopleBody(
  db: DbOrTx,
  project: PeopleProject,
  range: string,
  now: number,
  minimal: boolean,
): Promise<PeopleReportBody> {
  if (!isPeopleRange(range)) {
    throw new PeopleRangeError('People are counted per UTC day; use 7d, 30d or 90d.');
  }
  const today = utcDay(now);
  const firstDay = addDays(today, -(peopleRangeDays(range) - 1));
  const from = dayStartMs(firstDay);
  const on = project.people_enabled && !minimal;
  const sinceMs = on ? timeMs(project.people_since) : null;
  const base = {
    projectId: project.id,
    range,
    from: iso(from),
    to: iso(now),
    bucketSeconds: DAY_MS / 1000,
    enabled: project.analytics_enabled,
    settingPending: false,
    pathsHidden: minimal,
    hosts: [],
    filter: { host: null, path: null, traffic: 'human' as const },
    markers: [],
    tier: '1h' as const,
    estimated: false,
    report: 'people' as const,
    people: { enabled: on, startedAt: sinceMs === null ? null : iso(sinceMs) },
  };
  if (!on) {
    return {
      ...base,
      generatedAt: null,
      dataThrough: null,
      nextUpdateAt: null,
      gaps: [],
      active: null,
      series: [],
      newByWeek: [],
      cohorts: [],
      areas: null,
      areasHidden: 0,
    };
  }

  const { stats, accessProtected } = await readStats(db, project);
  const stored = stats?.body ?? emptyStoredPeopleBody();
  const generatedAt = stats?.generatedAt ?? null;
  const sinceDay = sinceMs === null ? null : utcDay(sinceMs);
  const byDay = new Map(stored.series.map((entry) => [entry.day, entry]));
  const series: PeopleReportBody['series'] = [];
  for (let day = firstDay; day <= today; day = addDays(day, 1)) {
    const entry = byDay.get(day);
    series.push({
      day,
      daily: entry?.daily ?? 0,
      weekly: entry?.weekly ?? 0,
      monthly: entry?.monthly ?? 0,
      new: entry?.new ?? 0,
      ...(day === today ? { partial: true } : {}),
    });
  }
  const oldest = stored.series[0]?.day ?? sinceDay;
  const dailyThrough = stats?.dailyThrough ?? null;
  return {
    ...base,
    people: { ...base.people, accessProtected },
    ...(oldest !== null && oldest !== undefined && oldest > firstDay
      ? { since: iso(dayStartMs(oldest)) }
      : {}),
    generatedAt: generatedAt === null ? null : iso(generatedAt),
    dataThrough: generatedAt === null ? null : iso(generatedAt),
    nextUpdateAt: iso(nextHourly(generatedAt, now)),
    gaps: (stats?.incompleteDays ?? [])
      .filter((day) => day >= firstDay && day <= today)
      .map((day) => ({ from: iso(dayStartMs(day)), to: iso(dayStartMs(day) + DAY_MS) })),
    lists: {
      tier: '1d',
      dataThrough: dailyThrough === null ? null : iso(dayStartMs(dailyThrough) + DAY_MS),
      nextUpdateAt: iso(nextDaily(dailyThrough, sinceDay, generatedAt, now)),
      complete: true,
      provisional: false,
      prebuilt: true,
    },
    active: activeOf(stats),
    series,
    newByWeek: stored.newByWeek,
    cohorts: stored.cohorts,
    areas: stored.areas === null ? null : stored.areas[range],
    areasHidden: stored.areasHidden[range],
  };
}

/** What the overview needs to fill its `people` field; `null` when People is not offered. */
export type PeopleOverviewInput = Pick<
  PeopleProject,
  'people_enabled' | 'people_generation' | 'people_since'
> | null;

/**
 * The overview's `people` field: left out when the platform does not offer People, just
 * `enabled: false` while it is off (no query), and the newest day's counts while it is on.
 */
export async function readPeopleOverview(
  db: DbOrTx,
  projectId: string,
  people: PeopleOverviewInput,
): Promise<ProjectAnalyticsBody['people']> {
  if (people === null) {
    return undefined;
  }
  if (!people.people_enabled) {
    return { enabled: false };
  }
  const sinceMs = timeMs(people.people_since);
  const [row] = (
    await db.execute<{ generation: number; newest: unknown }>(sql`
      SELECT generation, body->'series'->-1 AS newest
      FROM people_stats WHERE project_id = ${projectId} AND generated_at IS NOT NULL`)
  ).rows;
  const newest =
    row && Number(row.generation) === people.people_generation
      ? parseStoredPeopleBody({ series: [row.newest] }).series[0]
      : undefined;
  return {
    enabled: true,
    ...(sinceMs === null ? {} : { startedAt: iso(sinceMs) }),
    ...(newest ? { daily: newest.daily, weekly: newest.weekly, monthly: newest.monthly } : {}),
  };
}
