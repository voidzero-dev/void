import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { projects } from '../schema.ts';

// ---------------------------------------------------------------------------
// Void Insights rollups (design doc 0101). Analytics Engine stays the only raw
// store; these tables hold only aggregates the `InsightsScheduler` writes.
// Every table cascades with its project. Tables are only ever added, so a
// Worker from before them runs against this schema unchanged.
// ---------------------------------------------------------------------------

export const INSIGHT_CORE_GRAINS = ['5m', '1h', '1d'] as const;
export type InsightCoreGrain = (typeof INSIGHT_CORE_GRAINS)[number];

export const INSIGHT_DIMS_GRAINS = ['1h', '1d'] as const;
export const INSIGHT_DIMS = ['pages', 'sources', 'audience', 'bots', 'paths'] as const;
export const INSIGHT_DIMS_SOURCES = ['hourly', 'daily_pass', 'merged'] as const;

export const INSIGHT_LISTS = [
  'pages',
  'landing',
  'referrers',
  'ref_pages',
  'audience',
  'crawlers',
  'agent_files',
  'failing_paths',
  'slow_paths',
] as const;
export const INSIGHT_LIST_RANGES = ['30d', '90d'] as const;

/** `'a', 'b'` for a CHECK constraint over a fixed list of names. */
function quotedList(values: ReadonlyArray<string>) {
  return sql.raw(values.map((value) => `'${value}'`).join(', '));
}

/**
 * One row per (project, grain, bucket, request type, deploy). Counts are
 * weighted by `_sample_interval`. `p50_ms`/`p95_ms` are exact for one bucket
 * and NULL on the 1d grain. `latency_bins` holds per-bin counts over
 * `INSIGHT_LATENCY_BOUNDS_MS` (one more bin than bounds); merge by adding.
 * Retention: 5m 26 h, 1h 8 d, 1d 91 d.
 */
export const insightCore = pgTable(
  'insight_core',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    grain: text('grain').notNull().$type<InsightCoreGrain>(),
    bucket_start: timestamp('bucket_start', { mode: 'string', withTimezone: true }).notNull(),
    type: text('type').notNull(),
    /** `routing.version` from blob19; '' when the row carries none. */
    deploy_id: text('deploy_id').notNull().default(''),
    requests: doublePrecision('requests').notNull().default(0),
    bytes: doublePrecision('bytes').notNull().default(0),
    views: doublePrecision('views').notNull().default(0),
    visits: doublePrecision('visits').notNull().default(0),
    bot_requests: doublePrecision('bot_requests').notNull().default(0),
    bot_views: doublePrecision('bot_views').notNull().default(0),
    s4xx: doublePrecision('s4xx').notNull().default(0),
    s404: doublePrecision('s404').notNull().default(0),
    bot_s4xx: doublePrecision('bot_s4xx').notNull().default(0),
    s5xx: doublePrecision('s5xx').notNull().default(0),
    platform_failures: doublePrecision('platform_failures').notNull().default(0),
    cache_hit: doublePrecision('cache_hit').notNull().default(0),
    cache_stale: doublePrecision('cache_stale').notNull().default(0),
    cache_miss: doublePrecision('cache_miss').notNull().default(0),
    cache_bypass: doublePrecision('cache_bypass').notNull().default(0),
    cache_storage: doublePrecision('cache_storage').notNull().default(0),
    p50_ms: doublePrecision('p50_ms'),
    p95_ms: doublePrecision('p95_ms'),
    latency_bins: doublePrecision('latency_bins').array().notNull(),
    updated_at: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.project_id, table.grain, table.bucket_start, table.type, table.deploy_id],
    }),
    index('idx_insight_core_grain_bucket').on(table.grain, table.bucket_start),
    check('insight_core_grain_check', sql`${table.grain} IN (${quotedList(INSIGHT_CORE_GRAINS)})`),
  ],
);

/**
 * Top lists per (project, grain, bucket, dimension). 1h rows come from the
 * hourly Analytics Engine pass, 1d rows from the daily pass (merged from 1h
 * only as a fallback). Retention: 1h 25 h, 1d 91 d.
 */
export const insightDims = pgTable(
  'insight_dims',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    grain: text('grain').notNull().$type<(typeof INSIGHT_DIMS_GRAINS)[number]>(),
    bucket_start: timestamp('bucket_start', { mode: 'string', withTimezone: true }).notNull(),
    dim: text('dim').notNull().$type<(typeof INSIGHT_DIMS)[number]>(),
    entries: jsonb('entries')
      .notNull()
      .default(sql`'[]'::jsonb`),
    host_totals: jsonb('host_totals')
      .notNull()
      .default(sql`'{}'::jsonb`),
    other: jsonb('other')
      .notNull()
      .default(sql`'{}'::jsonb`),
    floor: doublePrecision('floor').notNull().default(0),
    complete: boolean('complete').notNull().default(true),
    provisional: boolean('provisional').notNull().default(false),
    source: text('source').notNull().$type<(typeof INSIGHT_DIMS_SOURCES)[number]>(),
    updated_at: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.grain, table.bucket_start, table.dim] }),
    index('idx_insight_dims_grain_bucket').on(table.grain, table.bucket_start),
    check('insight_dims_grain_check', sql`${table.grain} IN (${quotedList(INSIGHT_DIMS_GRAINS)})`),
    check('insight_dims_dim_check', sql`${table.dim} IN (${quotedList(INSIGHT_DIMS)})`),
    check(
      'insight_dims_source_check',
      sql`${table.source} IN (${quotedList(INSIGHT_DIMS_SOURCES)})`,
    ),
  ],
);

/**
 * Prebuilt 30d and 90d lists, replaced in place once a day. 24h and 7d lists
 * are merged at read time from `insight_dims`. `body_hash` (hex SHA-256 of
 * the body) lets the daily job skip an unchanged write.
 */
export const insightLists = pgTable(
  'insight_lists',
  {
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    list: text('list').notNull().$type<(typeof INSIGHT_LISTS)[number]>(),
    range: text('range').notNull().$type<(typeof INSIGHT_LIST_RANGES)[number]>(),
    body: jsonb('body').notNull(),
    generated_at: timestamp('generated_at', { mode: 'string', withTimezone: true }).notNull(),
    data_through: timestamp('data_through', { mode: 'string', withTimezone: true }).notNull(),
    tier: text('tier').notNull(),
    estimated: boolean('estimated').notNull().default(false),
    body_hash: text('body_hash').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.project_id, table.list, table.range] }),
    check('insight_lists_list_check', sql`${table.list} IN (${quotedList(INSIGHT_LISTS)})`),
    check('insight_lists_range_check', sql`${table.range} IN (${quotedList(INSIGHT_LIST_RANGES)})`),
  ],
);
