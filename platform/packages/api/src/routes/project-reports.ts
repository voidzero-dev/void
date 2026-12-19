/**
 * Tier 2 custom reports (design doc 0107 "Phase 8 as built"):
 *
 *   GET    /projects/:id/reports                         list + the owner's usage   (read)
 *   POST   /projects/:id/reports                         create a draft             (settings)
 *   POST   /projects/:id/reports/check                   compile only, no Cloudflare call (settings)
 *   GET    /projects/:id/reports/:rid                    report + revisions         (read)
 *   PATCH  /projects/:id/reports/:rid                    rename and/or new revision (settings)
 *   DELETE /projects/:id/reports/:rid                                               (settings)
 *   POST   /projects/:id/reports/:rid/preview            1 preview read, ≤ 100 rows (settings)
 *   POST   /projects/:id/reports/:rid/submit|pause|resume                           (settings)
 *   GET    /projects/:id/reports/:rid/runs                                          (read)
 *   GET    /projects/:id/reports/:rid/runs/latest[?format=json|csv]                 (read)
 *   GET    /projects/:id/reports/:rid/runs/:runId[?format=json|csv]                 (read)
 *
 * Every nested lookup is scoped by project and report. Sensitive runs are not
 * served while the platform records minimal runtime logs. Deploy tokens
 * cannot reach these routes (they are not in the deploy-token allowlist).
 */
import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import { BodyTooLarge } from '@void/deploy-core/async';
import { and, desc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { admitReport, requireOwnerCaps } from '../analytics/custom-reports/admission.ts';
import {
  MAX_PREVIEW_WINDOW_SECONDS,
  DEFAULT_PREVIEW_WINDOW_SECONDS,
  DEFAULT_REPORT_TIER,
  DEFAULT_REPORT_WINDOW_SECONDS,
  PREVIEW_MAX_ROWS,
  parseWindowText,
} from '../analytics/custom-reports/caps.ts';
import {
  buildSnapshot,
  exportFileName,
  readSnapshot,
  snapshotCsv,
} from '../analytics/custom-reports/result.ts';
import { runValues } from '../analytics/custom-reports/runner.ts';
import { pokeTier2 } from '../analytics/custom-reports/scheduler-client.ts';
import {
  CustomReportError,
  checkTierWindow,
  compileFor,
  createReport,
  deleteReport,
  findRevision,
  findRun,
  latestRun,
  latestRunsFor,
  listReports,
  listRuns,
  ownerQuotaUsed,
  pauseReport,
  releaseOwnerQuota,
  requireReport,
  resumeReport,
  reviseReport,
  sourcePosition,
  submitReport,
  takeOwnerQuota,
  validReportName,
} from '../analytics/custom-reports/store.ts';
import type {
  CustomReportRow,
  CustomReportRunRow,
  RevisionDraft,
} from '../analytics/custom-reports/store.ts';
import {
  NOT_RECORDED_MESSAGE,
  reportSummary,
  revisionBody,
  runBody,
  runSummary,
  usageBody,
} from '../analytics/custom-reports/views.ts';
import type {
  CustomReportCheckBody,
  CustomReportDetailBody,
  CustomReportListBody,
  CustomReportRunBody,
  CustomReportSqlError,
} from '../analytics/custom-reports/views.ts';
import type { InsightTier } from '../analytics/insights/capacity.ts';
import { REPORT_SQL_MAX_BYTES } from '../analytics/report-sql/index.ts';
import type { CompileReportResult } from '../analytics/report-sql/index.ts';
import { apiError } from '../api-error.ts';
import { PlatformBusyError, busyResponse, readBudgetFor } from '../cloudflare-read-budget.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { projectAccess } from '../middleware/project-access.ts';
import type { ProjectAccess } from '../project-access.ts';
import { customReportRuns } from '../schema.ts';
import { getRequestsDataset, queryAnalyticsEngine } from './usage.ts';

const PREVIEW_TIMEOUT_MS = 25_000;
/** A preview of the same revision and window this recent is served again. */
const PREVIEW_REUSE_MS = 5 * 60_000;
/** A preview answer holds at most 100 rows; anything this large is refused. */
const PREVIEW_MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** The SQL text a request may carry: the compiler's 8 KiB, with room for JSON escapes. */
const MAX_BODY_SQL_CHARS = REPORT_SQL_MAX_BYTES * 2;
const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;
const NAME_RULE =
  'name must be 1-64 letters, digits, "-", "_" or ".", starting with a letter or digit.';

type AppContext = Context<ApiEnv>;

function param(context: AppContext, name: string): string {
  return context.req.param(name) ?? '';
}

function minimalMode(context: AppContext): boolean {
  return context.env.PLATFORM_RUNTIME_LOGS === 'minimal';
}

function bad(message: string): CustomReportError {
  return new CustomReportError(400, 'invalid_request', message);
}

/** Runs a handler after its `projectAccess()` check; refusals become JSON answers. */
function handle(run: (context: AppContext, access: ProjectAccess) => Promise<Response>) {
  return async (context: AppContext) => {
    try {
      return await run(context, context.get('projectAccess'));
    } catch (error) {
      if (error instanceof CustomReportError) {
        const { code, message, errors, status } = error;
        return apiError(context, status, code, message, errors ? { errors } : {});
      }
      if (error instanceof PlatformBusyError) {
        return busyResponse(context, error.retryAfterSeconds);
      }
      throw error;
    }
  };
}

/** Like `handle`, after looking up the report `:rid` of the project. */
function handleReport(
  run: (
    context: AppContext,
    report: CustomReportRow,
    db: Db,
    granted: ProjectAccess,
  ) => Promise<Response>,
) {
  return handle(async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    return run(context, report, db, granted);
  });
}

async function readJson(context: AppContext): Promise<Record<string, unknown>> {
  const body: unknown = await context.req.json().catch(() => null);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw bad('Send a JSON object.');
  }
  return body as Record<string, unknown>;
}

/** A JSON object, or an empty one when the body is empty. */
async function readOptionalJson(context: AppContext): Promise<Record<string, unknown>> {
  try {
    return await readJson(context);
  } catch {
    return {};
  }
}

function readSql(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw bad('sql must be the text of a Void SQL query.');
  }
  if (value.length > MAX_BODY_SQL_CHARS) {
    throw bad(`sql may be at most ${REPORT_SQL_MAX_BYTES} bytes.`);
  }
  return value;
}

function readWindow(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const seconds = parseWindowText(value);
  if (seconds === null) {
    throw bad('window must look like 1h, 24h, 7d or 90d.');
  }
  return seconds;
}

function sqlErrors(source: string, result: CompileReportResult): Array<CustomReportSqlError> {
  return result.ok
    ? []
    : result.errors.map((error) => ({ ...error, ...sourcePosition(source, error.offset) }));
}

function compileHere(
  context: AppContext,
  projectId: string,
  sql: string,
  windowSeconds: number,
  extra: Readonly<{ now?: number; maxRows?: number }> = {},
): CompileReportResult {
  return compileFor({
    sql,
    projectId,
    dataset: getRequestsDataset(context.env),
    minimal: minimalMode(context),
    windowSeconds,
    now: Date.now(),
    ...extra,
  });
}

/** Compiles for saving; a compile error refuses the save with every position. */
function compileDraft(
  context: AppContext,
  projectId: string,
  sql: string,
  tier: InsightTier,
  windowSeconds: number,
): RevisionDraft {
  const result = compileHere(context, projectId, sql, windowSeconds);
  if (!result.ok) {
    const errors = sqlErrors(sql, result);
    const first = errors[0];
    throw new CustomReportError(
      422,
      'invalid_report_sql',
      first ? `${first.line}:${first.column}: ${first.message}` : 'The report does not compile.',
      errors,
    );
  }
  return {
    sql,
    tier,
    windowSeconds,
    compiledSql: result.sql,
    columns: result.columns,
    sensitiveColumns: result.sensitiveColumns,
  };
}

async function detail(
  context: AppContext,
  db: Db,
  report: CustomReportRow,
): Promise<CustomReportDetailBody> {
  const same = report.approved_revision_id === report.current_revision_id;
  const [current, approved, last] = await Promise.all([
    findRevision(db, report, report.current_revision_id),
    same ? null : findRevision(db, report, report.approved_revision_id),
    latestRunsFor(db, report.project_id, report.id),
  ]);
  const currentBody = revisionBody(current);
  return {
    report: reportSummary(report, last.get(report.id) ?? null, minimalMode(context)),
    currentRevision: currentBody,
    approvedRevision: same ? currentBody : revisionBody(approved),
  };
}

/** A run as JSON, or an attachment (`format=json|csv`) with nosniff. */
function serveRun(context: AppContext, report: CustomReportRow, run: CustomReportRunRow): Response {
  const minimal = minimalMode(context);
  const format = context.req.query('format');
  if (format === undefined || format === '') {
    return context.json(runBody(report, run, minimal), 200, NO_STORE);
  }
  if (format !== 'json' && format !== 'csv') {
    throw bad('format must be json or csv.');
  }
  if (minimal && run.sensitive) {
    throw new CustomReportError(409, 'not_recorded', NOT_RECORDED_MESSAGE);
  }
  const snapshot = readSnapshot(run.result);
  if (!snapshot) {
    throw new CustomReportError(404, 'no_result', 'This run has no stored result.');
  }
  const headers = {
    'Content-Disposition': `attachment; filename="${exportFileName(report.name, format)}"`,
    'X-Content-Type-Options': 'nosniff',
    ...NO_STORE,
  };
  if (format === 'csv') {
    return context.body(snapshotCsv(snapshot), 200, {
      ...headers,
      'Content-Type': 'text/csv; charset=utf-8',
    });
  }
  const { window, finishedAt, truncated, estimated } = runSummary(run, minimal);
  return context.body(
    JSON.stringify({
      report: { id: report.id, name: report.name },
      run: { window, finishedAt, truncated, estimated },
      columns: snapshot.columns,
      rows: snapshot.rows,
    }),
    200,
    { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  );
}

const app = new Hono<ApiEnv>();

app.get(
  '/:id/reports',
  projectAccess('read'),
  handle(async (context, granted) => {
    const db = context.get('db');
    const minimal = minimalMode(context);
    const now = Date.now();
    const [reports, last, owner, previews, submits] = await Promise.all([
      listReports(db, granted.project.id),
      latestRunsFor(db, granted.project.id),
      requireOwnerCaps(db, granted.owner.id),
      ownerQuotaUsed(db, granted.owner.id, 'preview', now),
      ownerQuotaUsed(db, granted.owner.id, 'submit', now),
    ]);
    const body: CustomReportListBody = {
      reports: reports.map((report) => reportSummary(report, last.get(report.id) ?? null, minimal)),
      usage: usageBody(owner.plan, owner.caps, previews, submits),
    };
    return context.json(body, 200, NO_STORE);
  }),
);

app.post(
  '/:id/reports/check',
  projectAccess('settings'),
  handle(async (context, granted) => {
    const input = await readJson(context);
    const sql = readSql(input.sql);
    const windowSeconds = readWindow(input.window, DEFAULT_REPORT_WINDOW_SECONDS);
    if (windowSeconds > 90 * 86_400) {
      throw bad('window may be at most 90d.');
    }
    const result = compileHere(context, granted.project.id, sql, windowSeconds);
    const body: CustomReportCheckBody = result.ok
      ? {
          ok: true,
          columns: result.columns.map((column) => ({ name: column.name, type: column.type })),
          sensitiveColumns: result.sensitiveColumns,
          estimated: result.aggregated,
        }
      : { ok: false, errors: sqlErrors(sql, result) };
    return context.json(body);
  }),
);

app.post(
  '/:id/reports',
  projectAccess('settings'),
  handle(async (context, granted) => {
    const input = await readJson(context);
    if (!validReportName(input.name)) {
      throw bad(NAME_RULE);
    }
    const sql = readSql(input.sql);
    const windowSeconds = readWindow(input.window, DEFAULT_REPORT_WINDOW_SECONDS);
    const tier = checkTierWindow(input.tier ?? DEFAULT_REPORT_TIER, windowSeconds);
    const draft = compileDraft(context, granted.project.id, sql, tier, windowSeconds);
    const { report, revision } = await createReport(context.get('db'), {
      projectId: granted.project.id,
      userId: context.get('user').id,
      name: input.name,
      draft,
    });
    return context.json(
      {
        report: reportSummary(report, null, minimalMode(context)),
        revision: revisionBody(revision),
      },
      201,
    );
  }),
);

app.get(
  '/:id/reports/:rid',
  projectAccess('read'),
  handleReport(async (context, report, db) =>
    context.json(await detail(context, db, report), 200, NO_STORE),
  ),
);

app.patch(
  '/:id/reports/:rid',
  projectAccess('settings'),
  handleReport(async (context, report, db, granted) => {
    const input = await readJson(context);
    if (input.name !== undefined && !validReportName(input.name)) {
      throw bad(NAME_RULE);
    }
    const changesQuery =
      input.sql !== undefined || input.tier !== undefined || input.window !== undefined;
    if (!changesQuery && input.name === undefined) {
      throw bad('Send at least one of name, sql, tier or window.');
    }
    let draft: RevisionDraft | undefined;
    if (changesQuery) {
      const current = await findRevision(db, report, report.current_revision_id);
      const sql = input.sql === undefined ? (current?.void_sql ?? '') : readSql(input.sql);
      const windowSeconds = readWindow(
        input.window,
        current?.window_seconds ?? DEFAULT_REPORT_WINDOW_SECONDS,
      );
      const tier = checkTierWindow(
        input.tier ?? current?.tier ?? DEFAULT_REPORT_TIER,
        windowSeconds,
      );
      draft = compileDraft(context, granted.project.id, readSql(sql), tier, windowSeconds);
    }
    const { report: updated, revision } = await reviseReport(db, {
      report,
      userId: context.get('user').id,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(draft ? { draft } : {}),
    });
    return context.json({
      report: reportSummary(updated, null, minimalMode(context)),
      revision: revisionBody(revision),
    });
  }),
);

app.delete(
  '/:id/reports/:rid',
  projectAccess('settings'),
  handleReport(async (context, report, db) => {
    await deleteReport(db, report);
    return context.json({ deleted: true, id: report.id });
  }),
);

app.post(
  '/:id/reports/:rid/preview',
  projectAccess('settings'),
  handleReport(async (context, report, db, granted) => {
    const input = await readOptionalJson(context);
    const windowSeconds = readWindow(input.window, DEFAULT_PREVIEW_WINDOW_SECONDS);
    if (windowSeconds > MAX_PREVIEW_WINDOW_SECONDS) {
      throw bad('A preview reads at most 24h.');
    }
    const revision = await findRevision(db, report, report.current_revision_id);
    if (!revision) {
      throw new CustomReportError(409, 'no_revision', 'This report has no SQL to preview.');
    }
    const now = Date.now();
    const compiled = compileHere(context, granted.project.id, revision.void_sql, windowSeconds, {
      now,
      maxRows: PREVIEW_MAX_ROWS,
    });
    if (!compiled.ok) {
      throw new CustomReportError(
        422,
        'invalid_report_sql',
        compiled.errors[0]?.message ?? 'The report does not compile.',
        sqlErrors(revision.void_sql, compiled),
      );
    }
    // The same revision and window previewed in the last 5 minutes: serve that run
    // again, with no Analytics Engine call, quota use or read unit.
    const [recent] = await db
      .select()
      .from(customReportRuns)
      .where(
        and(
          eq(customReportRuns.report_id, report.id),
          eq(customReportRuns.project_id, report.project_id),
          eq(customReportRuns.revision_id, revision.id),
          eq(customReportRuns.kind, 'preview'),
          inArray(customReportRuns.status, ['ok', 'truncated']),
          isNotNull(customReportRuns.result),
          gt(customReportRuns.started_at, new Date(now - PREVIEW_REUSE_MS).toISOString()),
          sql`${customReportRuns.window_to} - ${customReportRuns.window_from} = make_interval(secs => ${windowSeconds})`,
        ),
      )
      .orderBy(desc(customReportRuns.started_at))
      .limit(1);
    if (recent) {
      const body: CustomReportRunBody = {
        ...runBody(report, recent, minimalMode(context)),
        reused: true,
      };
      return context.json(body, 200, NO_STORE);
    }
    const owner = await requireOwnerCaps(db, granted.owner.id);
    const used = await takeOwnerQuota(db, {
      ownerId: granted.owner.id,
      kind: 'preview',
      limit: owner.caps.previewsPerHour,
      now,
    });
    if (used === null) {
      throw new CustomReportError(
        429,
        'preview_limit',
        `The project owner can run ${owner.caps.previewsPerHour} previews per hour across all projects. Try again later.`,
      );
    }
    // One unit of the 300 user reads, like /requests, and of the 100 previews may use.
    const budget = readBudgetFor(context);
    try {
      await budget.spend(1, 'preview');
    } catch (failure) {
      // Busy: nothing ran, so the owner keeps this preview.
      await releaseOwnerQuota(db, used);
      throw failure;
    }
    const started = Date.now();
    let error: string | null = null;
    let built: ReturnType<typeof buildSnapshot> | null = null;
    try {
      const text = await queryAnalyticsEngine(
        context.env.CF_ACCOUNT_ID,
        context.env.CF_API_TOKEN,
        compiled.sql,
        {
          signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
          limit: PREVIEW_MAX_ANSWER_BYTES,
          inspectResponse: (response) => budget.checkAnalyticsResponse(response),
        },
      );
      const data = (JSON.parse(text) as { data?: unknown }).data;
      if (!Array.isArray(data)) {
        error = 'Analytics Engine returned no rows.';
      } else {
        built = buildSnapshot(compiled.columns, data);
      }
    } catch (failure) {
      if (failure instanceof PlatformBusyError) {
        throw failure;
      }
      if (
        failure instanceof BodyTooLarge ||
        (failure instanceof CloudflareApiError && failure.status === 429)
      ) {
        error =
          'The result is too large or the query used too much memory or time. Add a LIMIT or narrow the WHERE.';
      } else if (failure instanceof CloudflareApiError) {
        error = `Analytics Engine could not run the query (HTTP ${failure.status}).`;
      } else {
        error = 'Analytics Engine could not be reached. Try again in a minute.';
        console.warn('[reports] preview failed', { reportId: report.id, failure });
      }
    }
    const [run] = await db
      .insert(customReportRuns)
      .values(
        runValues({
          kind: 'preview',
          row: report,
          revisionId: revision.id,
          from: now - windowSeconds * 1000,
          to: now,
          now,
          status: built ? (built.truncated ? 'truncated' : 'ok') : 'failed',
          error,
          snapshot: built?.snapshot ?? null,
          bytes: built?.bytes ?? 0,
          elapsedMs: Math.max(0, Date.now() - started),
          sensitive: compiled.sensitive,
          estimated: compiled.aggregated,
        }),
      )
      .returning();
    return context.json(runBody(report, run, minimalMode(context)), 200, NO_STORE);
  }),
);

app.post(
  '/:id/reports/:rid/submit',
  projectAccess('settings'),
  handleReport(async (context, report, db, granted) => {
    const owner = await requireOwnerCaps(db, granted.owner.id);
    const updated = await submitReport(db, {
      report,
      userId: context.get('user').id,
      ownerId: granted.owner.id,
      caps: owner.caps,
      now: Date.now(),
    });
    await pokeTier2(context.env);
    return context.json({ report: reportSummary(updated, null, minimalMode(context)) });
  }),
);

app.post(
  '/:id/reports/:rid/pause',
  projectAccess('settings'),
  handleReport(async (context, report, db) => {
    const updated = await pauseReport(db, report, 'owner');
    return context.json({ report: reportSummary(updated, null, minimalMode(context)) });
  }),
);

app.post(
  '/:id/reports/:rid/resume',
  projectAccess('settings'),
  handleReport(async (context, report, db, granted) => {
    const updated = await resumeReport(db, {
      report,
      asAdmin: false,
      now: Date.now(),
      admission: async (tx) =>
        admitReport(context.env, tx, {
          reportId: report.id,
          ownerId: granted.owner.id,
          tier: report.tier as InsightTier,
        }),
    });
    await pokeTier2(context.env);
    return context.json({ report: reportSummary(updated, null, minimalMode(context)) });
  }),
);

app.get(
  '/:id/reports/:rid/runs',
  projectAccess('read'),
  handleReport(async (context, report, db) => {
    const runs = await listRuns(db, report);
    const minimal = minimalMode(context);
    return context.json({ runs: runs.map((run) => runSummary(run, minimal)) }, 200, NO_STORE);
  }),
);

app.get(
  '/:id/reports/:rid/runs/latest',
  projectAccess('read'),
  handleReport(async (context, report, db) => {
    const run = await latestRun(db, report);
    if (!run) {
      throw new CustomReportError(
        404,
        'no_recent_result',
        'This report has no result from the last 91 days.',
      );
    }
    return serveRun(context, report, run);
  }),
);

app.get(
  '/:id/reports/:rid/runs/:runId',
  projectAccess('read'),
  handleReport(async (context, report, db) => {
    const run = await findRun(db, report, param(context, 'runId'));
    if (!run) {
      throw new CustomReportError(404, 'run_not_found', 'No run with this ID in the report.');
    }
    return serveRun(context, report, run);
  }),
);

export default app;
