import { sql } from 'drizzle-orm';
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { PEOPLE_ACTOR_LENGTH } from '../../people-actor.ts';
import { projects } from '../../schema.ts';

// ---------------------------------------------------------------------------
// People analytics (design doc 0103). These are the only per-person tables: a
// row holds an actor, the one-way code dispatch makes from an Access `sub`
// (`people-actor.ts`), never the `sub` itself. Every table cascades with its
// project. The switch lives on `projects` (`people_enabled`,
// `people_generation`, `people_since`); rows of an older generation are left
// over from before an "off" and the hourly prune deletes them.
// ---------------------------------------------------------------------------

/** Areas one person keeps for one day. */
export const PEOPLE_MAX_AREAS = 20;
/** Days `people_days` rows are kept. */
export const PEOPLE_DAYS_KEPT = 120;
/** Days a `people_first_seen` row is kept after its `last_day` (13 months). */
export const PEOPLE_FIRST_SEEN_KEPT = 396;
/**
 * Days a `people_erased` row is kept: the longest a Cloudflare queue can keep a message
 * (14 days; the platform keeps the 4-day default, but an operator can raise it) plus a day.
 */
export const PEOPLE_ERASED_KEPT = 15;

/**
 * One row per person per UTC day they were active. `areas` holds the app
 * sections they opened that day, at most `PEOPLE_MAX_AREAS`. Kept
 * `PEOPLE_DAYS_KEPT` days.
 */
export const peopleDays = pgTable(
  'people_days',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    actor: text('actor').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    areas: text('areas')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.generation, table.actor, table.day] }),
    index('idx_people_days_project_day').on(table.project_id, table.day),
    check(
      'people_days_actor_length',
      sql`char_length(${table.actor}) = ${sql.raw(String(PEOPLE_ACTOR_LENGTH))}`,
    ),
    check(
      'people_days_areas_max',
      sql`cardinality(${table.areas}) <= ${sql.raw(String(PEOPLE_MAX_AREAS))}`,
    ),
  ],
);

/**
 * The first and last day each person was active, merged from `people_days`
 * by the hourly lane. Kept `PEOPLE_FIRST_SEEN_KEPT` days after `last_day`.
 */
export const peopleFirstSeen = pgTable(
  'people_first_seen',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    actor: text('actor').notNull(),
    first_day: date('first_day', { mode: 'string' }).notNull(),
    last_day: date('last_day', { mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.generation, table.actor] }),
    index('idx_people_first_seen_last_day').on(table.last_day),
    // The lane's new people per day and weekly cohorts read a range of first days.
    index('idx_people_first_seen_project_first_day').on(
      table.project_id,
      table.generation,
      table.first_day,
    ),
    check(
      'people_first_seen_actor_length',
      sql`char_length(${table.actor}) = ${sql.raw(String(PEOPLE_ACTOR_LENGTH))}`,
    ),
  ],
);

/**
 * The People report body per project, built by the lane with groups under 5
 * already hidden, so it holds no person. Deleted on "off". `generated_at`,
 * `body_hash`, `daily_through` and `first_seen_through` are `null` before the
 * lane's first pass of that kind. `incomplete_days` lists UTC days whose people
 * write failed, trimmed to `PEOPLE_DAYS_KEPT` days.
 */
export const peopleStats = pgTable('people_stats', {
  project_id: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  generation: integer('generation').notNull(),
  body: jsonb('body')
    .notNull()
    .default(sql`'{}'::jsonb`),
  /** Hex SHA-256 of `body`; the lane skips writing an unchanged body. */
  body_hash: text('body_hash'),
  generated_at: timestamp('generated_at', { mode: 'string', withTimezone: true }),
  /** Newest UTC day the daily part (areas, cohorts, new per week) covers. */
  daily_through: date('daily_through', { mode: 'string' }),
  /** Newest UTC day merged into `people_first_seen`. */
  first_seen_through: date('first_seen_through', { mode: 'string' }),
  incomplete_days: date('incomplete_days', { mode: 'string' })
    .array()
    .notNull()
    .default(sql`'{}'::date[]`),
});

/**
 * One row per person an erase removed, for each project that had People on, in its current
 * generation: the erase time. The usage consumer drops a visit of that actor queued at or
 * before it, so a message already in the queue cannot bring the person back. Kept
 * `PEOPLE_ERASED_KEPT` days.
 */
export const peopleErased = pgTable(
  'people_erased',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    actor: text('actor').notNull(),
    erased_at: timestamp('erased_at', { mode: 'string', withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.generation, table.actor] }),
    index('idx_people_erased_erased_at').on(table.erased_at),
    check(
      'people_erased_actor_length',
      sql`char_length(${table.actor}) = ${sql.raw(String(PEOPLE_ACTOR_LENGTH))}`,
    ),
  ],
);
