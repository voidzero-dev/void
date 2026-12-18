import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { projects, users } from '../schema.ts';

// ---------------------------------------------------------------------------
// Void Insights rollups (design doc 0107). Analytics Engine stays the only raw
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

// ---------------------------------------------------------------------------
// Tier 2 custom reports (design doc 0107 "Phase 8 as built"). A report is a
// saved Void SQL query; each revision is one version of its SQL, and runs are
// capped result snapshots. The compiler is the security boundary; approval
// is only a cost gate. Every table cascades with its project.
// ---------------------------------------------------------------------------

export const CUSTOM_REPORT_STATES = [
  'draft',
  'estimating',
  'pending',
  'active',
  'paused',
  'rejected',
] as const;
export type CustomReportState = (typeof CUSTOM_REPORT_STATES)[number];

export const CUSTOM_REPORT_PAUSE_REASONS = ['owner', 'admin', 'failing', 'over_cap'] as const;
export type CustomReportPauseReason = (typeof CUSTOM_REPORT_PAUSE_REASONS)[number];

export const CUSTOM_REPORT_DECISIONS = ['approved', 'rejected', 'auto'] as const;
export const CUSTOM_REPORT_RUN_KINDS = ['scheduled', 'manual', 'preview', 'estimate'] as const;
export type CustomReportRunKind = (typeof CUSTOM_REPORT_RUN_KINDS)[number];
export const CUSTOM_REPORT_RUN_STATUSES = ['ok', 'truncated', 'failed', 'skipped'] as const;
export type CustomReportRunStatus = (typeof CUSTOM_REPORT_RUN_STATUSES)[number];
export const CUSTOM_REPORT_OWNER_EVENTS = ['preview', 'submit'] as const;

/**
 * One saved report. `state` follows the newest revision (draft, estimating,
 * pending, rejected) or reads `active` / `paused` once that revision is
 * approved. The scheduler runs `approved_revision_id` with the approved
 * `tier`, `window_seconds` and `row_cap` while `paused_reason` is NULL, so an
 * edited report keeps running its approved revision until the new one is
 * approved. The two revision pointers use ON DELETE SET NULL to break the
 * circular foreign key.
 */
export const customReports = pgTable(
  'custom_reports',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    state: text('state').notNull().default('draft').$type<CustomReportState>(),
    tier: text('tier'),
    window_seconds: integer('window_seconds'),
    row_cap: integer('row_cap'),
    approved_revision_id: text('approved_revision_id').references(
      (): AnyPgColumn => customReportRevisions.id,
      { onDelete: 'set null' },
    ),
    current_revision_id: text('current_revision_id').references(
      (): AnyPgColumn => customReportRevisions.id,
      { onDelete: 'set null' },
    ),
    paused_reason: text('paused_reason').$type<CustomReportPauseReason>(),
    consecutive_failures: integer('consecutive_failures').notNull().default(0),
    next_run_at: timestamp('next_run_at', { mode: 'string', withTimezone: true }),
    approved_at: timestamp('approved_at', { mode: 'string', withTimezone: true }),
    created_by: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    updated_at: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('custom_reports_project_name').on(table.project_id, table.name),
    index('idx_custom_reports_state').on(table.state),
    index('idx_custom_reports_next_run').on(table.next_run_at),
    check(
      'custom_reports_state_check',
      sql`${table.state} IN (${quotedList(CUSTOM_REPORT_STATES)})`,
    ),
    check(
      'custom_reports_paused_reason_check',
      sql`${table.paused_reason} IS NULL OR ${table.paused_reason} IN (${quotedList(CUSTOM_REPORT_PAUSE_REASONS)})`,
    ),
  ],
);

/**
 * One version of a report's SQL. `compiled_sql` is kept for the admin review
 * only: every run compiles `void_sql` again with the current window and mode.
 * `tier` and `window_seconds` are what the owner asked for; approval copies
 * them (or the administrator's values) onto the report.
 */
export const customReportRevisions = pgTable(
  'custom_report_revisions',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    report_id: text('report_id')
      .notNull()
      .references((): AnyPgColumn => customReports.id, { onDelete: 'cascade' }),
    void_sql: text('void_sql').notNull(),
    compiled_sql: text('compiled_sql').notNull(),
    columns: jsonb('columns').notNull(),
    sensitive_columns: text('sensitive_columns')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    tier: text('tier').notNull(),
    window_seconds: integer('window_seconds').notNull(),
    estimate: jsonb('estimate'),
    submitted_by: text('submitted_by').references(() => users.id, { onDelete: 'set null' }),
    submitted_at: timestamp('submitted_at', { mode: 'string', withTimezone: true }),
    decision: text('decision').$type<(typeof CUSTOM_REPORT_DECISIONS)[number]>(),
    decided_by: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decided_at: timestamp('decided_at', { mode: 'string', withTimezone: true }),
    note: text('note'),
    created_by: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    created_at: timestamp('created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_custom_report_revisions_report').on(table.report_id, table.created_at),
    // Deleting a project deletes its revisions through this key.
    index('idx_custom_report_revisions_project').on(table.project_id),
    check(
      'custom_report_revisions_decision_check',
      sql`${table.decision} IS NULL OR ${table.decision} IN (${quotedList(CUSTOM_REPORT_DECISIONS)})`,
    ),
  ],
);

/**
 * One run of a revision: a scheduled run, a preview, or the submit-time
 * estimate. `result` holds `{ columns, rows }` (at most 1 MiB); a skipped or
 * failed run has none. `sensitive` runs are not served while the platform
 * records minimal runtime logs, and the hourly prune clears their result.
 */
export const customReportRuns = pgTable(
  'custom_report_runs',
  {
    id: text('id').primaryKey(),
    project_id: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    report_id: text('report_id')
      .notNull()
      .references(() => customReports.id, { onDelete: 'cascade' }),
    revision_id: text('revision_id')
      .notNull()
      .references(() => customReportRevisions.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull().$type<CustomReportRunKind>(),
    window_from: timestamp('window_from', { mode: 'string', withTimezone: true }).notNull(),
    window_to: timestamp('window_to', { mode: 'string', withTimezone: true }).notNull(),
    started_at: timestamp('started_at', { mode: 'string', withTimezone: true })
      .notNull()
      .defaultNow(),
    finished_at: timestamp('finished_at', { mode: 'string', withTimezone: true }),
    status: text('status').notNull().$type<CustomReportRunStatus>(),
    error: text('error'),
    rows: integer('rows').notNull().default(0),
    bytes: integer('bytes').notNull().default(0),
    elapsed_ms: integer('elapsed_ms'),
    sensitive: boolean('sensitive').notNull().default(false),
    estimated: boolean('estimated').notNull().default(false),
    result: jsonb('result'),
  },
  (table) => [
    index('idx_custom_report_runs_report').on(table.report_id, table.started_at),
    index('idx_custom_report_runs_window_to').on(table.window_to),
    // Trimming or deleting a revision deletes its runs; the last preview reads them.
    index('idx_custom_report_runs_revision').on(table.revision_id, table.started_at),
    // Deleting a project deletes its runs through this key.
    index('idx_custom_report_runs_project').on(table.project_id),
    check(
      'custom_report_runs_kind_check',
      sql`${table.kind} IN (${quotedList(CUSTOM_REPORT_RUN_KINDS)})`,
    ),
    check(
      'custom_report_runs_status_check',
      sql`${table.status} IN (${quotedList(CUSTOM_REPORT_RUN_STATUSES)})`,
    ),
  ],
);

/**
 * Previews and submits per owner, for the hourly quotas. Kept per owner, not
 * per project, so deleting a report or a project never resets a quota. The
 * hourly prune removes events older than 2 hours.
 */
export const customReportOwnerEvents = pgTable(
  'custom_report_owner_events',
  {
    id: text('id').primaryKey(),
    owner_id: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull().$type<(typeof CUSTOM_REPORT_OWNER_EVENTS)[number]>(),
    at: timestamp('at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_custom_report_owner_events').on(table.owner_id, table.kind, table.at),
    check(
      'custom_report_owner_events_kind_check',
      sql`${table.kind} IN (${quotedList(CUSTOM_REPORT_OWNER_EVENTS)})`,
    ),
  ],
);
