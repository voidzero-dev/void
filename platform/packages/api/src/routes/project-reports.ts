/**
 * Tier 2 custom reports (design doc 0101 "Phase 8 as built"):
 *
 *   GET    /projects/:id/reports                         list + the owner's usage   (read)
 *   POST   /projects/:id/reports                         create a draft             (settings)
 *   POST   /projects/:id/reports/check                   compile only, no Cloudflare call (settings)
 *   GET    /projects/:id/reports/:rid                    report + revisions         (read)
 *   PATCH  /projects/:id/reports/:rid                    rename and/or new revision (settings)
 *   DELETE /projects/:id/reports/:rid                                               (settings)
 *   POST   /projects/:id/reports/:rid/preview            1 user read, ≤ 100 rows    (settings)
 *   POST   /projects/:id/reports/:rid/submit|pause|resume                           (settings)
 *   GET    /projects/:id/reports/:rid/runs                                          (read)
 *   GET    /projects/:id/reports/:rid/runs/latest[?format=json|csv]                 (read)
 *   GET    /projects/:id/reports/:rid/runs/:runId[?format=json|csv]                 (read)
 *
 * Every nested lookup is scoped by project and report. Sensitive runs are not
 * served while the platform records minimal runtime logs. Deploy tokens
 * cannot reach these routes (they are not in the deploy-token allowlist).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { admitReport } from '../analytics/custom-reports/admission.ts';
import {
  MAX_PREVIEW_WINDOW_SECONDS,
  DEFAULT_PREVIEW_WINDOW_SECONDS,
  DEFAULT_REPORT_TIER,
  DEFAULT_REPORT_WINDOW_SECONDS,
  PREVIEW_MAX_ROWS,
  parseWindowText,
  readOwnerTier2Caps,
} from '../analytics/custom-reports/caps.ts';
import {
  buildSnapshot,
  exportFileName,
  readSnapshot,
  snapshotCsv,
} from '../analytics/custom-reports/result.ts';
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
  requireReport,
  resumeReport,
  reviseReport,
  sourcePosition,
  submitReport,
  takeOwnerQuota,
  validReportName,
} from '../analytics/custom-reports/store.ts';
import type { CustomReportRow, RevisionDraft } from '../analytics/custom-reports/store.ts';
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
  CustomReportSqlError,
} from '../analytics/custom-reports/views.ts';
import { isSelfHostedPlatform } from '../analytics/insights/capacity.ts';
import type { InsightTier } from '../analytics/insights/capacity.ts';
import { REPORT_SQL_MAX_BYTES } from '../analytics/report-sql/index.ts';
import type { CompileReportResult } from '../analytics/report-sql/index.ts';
import {
  PlatformBusyError,
  busyResponse,
  readBoundedText,
  readBudgetFor,
} from '../cloudflare-read-budget.ts';
import type { ApiEnv } from '../env.ts';
import { generateId } from '../id.ts';
import type { ProjectAccess } from '../project-access.ts';
import { customReportRuns } from '../schema.ts';
import type { ProjectCapability } from '../types.ts';
import { requireProjectRouteCapability } from './project-access.ts';
import { getRequestsDataset, queryAnalyticsEngine } from './usage.ts';

const PREVIEW_TIMEOUT_MS = 25_000;
/** A preview answer holds at most 100 rows; anything this large is refused. */
const PREVIEW_MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** The SQL text a request may carry: the compiler's 8 KiB, with room for JSON escapes. */
const MAX_BODY_SQL_CHARS = REPORT_SQL_MAX_BYTES * 2;

type AppContext = Context<ApiEnv>;

function param(context: AppContext, name: string): string {
  return context.req.param(name) ?? '';
}

function minimalMode(context: AppContext): boolean {
  return context.env.PLATFORM_RUNTIME_LOGS === 'minimal';
}

function refusal(context: AppContext, error: CustomReportError): Response {
  return context.json({ error: error.code, message: error.message }, error.status);
}

function bad(message: string): CustomReportError {
  return new CustomReportError(400, 'invalid request', message);
}

async function access(
  context: AppContext,
  capability: ProjectCapability,
): Promise<ProjectAccess | Response> {
  return requireProjectRouteCapability(context, context.req.param('id') ?? '', capability);
}

/** Runs a handler with project access; refusals become JSON answers. */
function handle(
  capability: ProjectCapability,
  run: (context: AppContext, access: ProjectAccess) => Promise<Response>,
) {
  return async (context: AppContext) => {
    const granted = await access(context, capability);
    if (granted instanceof Response) {
      return granted;
    }
    try {
      return await run(context, granted);
    } catch (error) {
      if (error instanceof CustomReportError) {
        return refusal(context, error);
      }
      if (error instanceof PlatformBusyError) {
        return busyResponse(context, error.retryAfterSeconds);
      }
      throw error;
    }
  };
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

/** Compiles for saving; a compile error refuses the save with every position. */
function compileDraft(
  context: AppContext,
  projectId: string,
  sql: string,
  tier: InsightTier,
  windowSeconds: number,
): RevisionDraft {
  const result = compileFor({
    sql,
    projectId,
    dataset: getRequestsDataset(context.env),
    minimal: minimalMode(context),
    windowSeconds,
    now: Date.now(),
  });
  if (!result.ok) {
    const errors = sqlErrors(sql, result);
    const first = errors[0];
    throw Object.assign(
      new CustomReportError(
        422,
        'invalid report sql',
        first ? `${first.line}:${first.column}: ${first.message}` : 'The report does not compile.',
      ),
      { errors },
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

function compileRefusal(context: AppContext, error: CustomReportError): Response | null {
  const errors = (error as CustomReportError & { errors?: unknown }).errors;
  return Array.isArray(errors)
    ? context.json({ error: error.code, message: error.message, errors }, 422)
    : null;
}

async function detail(
  context: AppContext,
  report: CustomReportRow,
): Promise<CustomReportDetailBody> {
  const db = context.get('db');
  const minimal = minimalMode(context);
  const [current, approved, last] = await Promise.all([
    findRevision(db, report, report.current_revision_id),
    report.approved_revision_id === report.current_revision_id
      ? Promise.resolve(null)
      : findRevision(db, report, report.approved_revision_id),
    latestRunsFor(db, report.project_id),
  ]);
  const currentBody = revisionBody(current);
  return {
    report: reportSummary(report, last.get(report.id) ?? null, minimal),
    currentRevision: currentBody,
    approvedRevision:
      report.approved_revision_id === report.current_revision_id
        ? currentBody
        : revisionBody(approved),
  };
}

/** A run as JSON, or an attachment (`format=json|csv`) with nosniff. */
function serveRun(
  context: AppContext,
  report: CustomReportRow,
  run: typeof customReportRuns.$inferSelect,
): Response {
  const minimal = minimalMode(context);
  const format = context.req.query('format');
  if (format === undefined || format === '') {
    return context.json(runBody(report, run, minimal), 200, {
      'Cache-Control': 'private, no-store',
    });
  }
  if (format !== 'json' && format !== 'csv') {
    throw bad('format must be json or csv.');
  }
  if (minimal && run.sensitive) {
    throw new CustomReportError(409, 'not recorded', NOT_RECORDED_MESSAGE);
  }
  const snapshot = readSnapshot(run.result);
  if (!snapshot) {
    throw new CustomReportError(404, 'no result', 'This run has no stored result.');
  }
  const headers = {
    'Content-Disposition': `attachment; filename="${exportFileName(report.name, format)}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  };
  if (format === 'csv') {
    return context.body(snapshotCsv(snapshot), 200, {
      ...headers,
      'Content-Type': 'text/csv; charset=utf-8',
    });
  }
  const body = runBody(report, run, minimal);
  return context.body(
    JSON.stringify({
      report: body.report,
      run: {
        window: body.run.window,
        finishedAt: body.run.finishedAt,
        truncated: body.run.truncated,
        estimated: body.run.estimated,
      },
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
  handle('read', async (context, granted) => {
    const db = context.get('db');
    const minimal = minimalMode(context);
    const now = Date.now();
    const [reports, last, owner, previews, submits] = await Promise.all([
      listReports(db, granted.project.id),
      latestRunsFor(db, granted.project.id),
      readOwnerTier2Caps(db, granted.owner.id, isSelfHostedPlatform(context.env)),
      ownerQuotaUsed(db, granted.owner.id, 'preview', now),
      ownerQuotaUsed(db, granted.owner.id, 'submit', now),
    ]);
    if (!owner) {
      throw new CustomReportError(404, 'owner not found', 'The project owner no longer exists.');
    }
    const body: CustomReportListBody = {
      reports: reports.map((report) => reportSummary(report, last.get(report.id) ?? null, minimal)),
      usage: usageBody(owner.plan, owner.caps, previews, submits),
    };
    return context.json(body, 200, { 'Cache-Control': 'private, no-store' });
  }),
);

app.post(
  '/:id/reports/check',
  handle('settings', async (context, granted) => {
    const input = await readJson(context);
    const sql = readSql(input.sql);
    const windowSeconds = readWindow(input.window, DEFAULT_REPORT_WINDOW_SECONDS);
    if (windowSeconds > 90 * 86_400) {
      throw bad('window may be at most 90d.');
    }
    const result = compileFor({
      sql,
      projectId: granted.project.id,
      dataset: getRequestsDataset(context.env),
      minimal: minimalMode(context),
      windowSeconds,
      now: Date.now(),
    });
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
  handle('settings', async (context, granted) => {
    const input = await readJson(context);
    if (!validReportName(input.name)) {
      throw bad(
        'name must be 1-64 letters, digits, "-", "_" or ".", starting with a letter or digit.',
      );
    }
    const sql = readSql(input.sql);
    const tier = checkTierWindow(
      input.tier ?? DEFAULT_REPORT_TIER,
      readWindow(input.window, DEFAULT_REPORT_WINDOW_SECONDS),
    );
    const windowSeconds = readWindow(input.window, DEFAULT_REPORT_WINDOW_SECONDS);
    let draft: RevisionDraft;
    try {
      draft = compileDraft(context, granted.project.id, sql, tier, windowSeconds);
    } catch (error) {
      const answer = error instanceof CustomReportError ? compileRefusal(context, error) : null;
      if (answer) {
        return answer;
      }
      throw error;
    }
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
  handle('read', async (context, granted) => {
    const report = await requireReport(
      context.get('db'),
      granted.project.id,
      param(context, 'rid'),
    );
    return context.json(await detail(context, report), 200, {
      'Cache-Control': 'private, no-store',
    });
  }),
);

app.patch(
  '/:id/reports/:rid',
  handle('settings', async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    const input = await readJson(context);
    if (input.name !== undefined && !validReportName(input.name)) {
      throw bad(
        'name must be 1-64 letters, digits, "-", "_" or ".", starting with a letter or digit.',
      );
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
      try {
        draft = compileDraft(context, granted.project.id, readSql(sql), tier, windowSeconds);
      } catch (error) {
        const answer = error instanceof CustomReportError ? compileRefusal(context, error) : null;
        if (answer) {
          return answer;
        }
        throw error;
      }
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
  handle('settings', async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    await deleteReport(db, report);
    return context.json({ deleted: true, id: report.id });
  }),
);

app.post(
  '/:id/reports/:rid/preview',
  handle('settings', async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    const input = await readOptionalJson(context);
    const windowSeconds = readWindow(input.window, DEFAULT_PREVIEW_WINDOW_SECONDS);
    if (windowSeconds > MAX_PREVIEW_WINDOW_SECONDS) {
      throw bad('A preview reads at most 24h.');
    }
    const revision = await findRevision(db, report, report.current_revision_id);
    if (!revision) {
      throw new CustomReportError(409, 'no revision', 'This report has no SQL to preview.');
    }
    const now = Date.now();
    const compiled = compileFor({
      sql: revision.void_sql,
      projectId: granted.project.id,
      dataset: getRequestsDataset(context.env),
      minimal: minimalMode(context),
      windowSeconds,
      now,
      maxRows: PREVIEW_MAX_ROWS,
    });
    if (!compiled.ok) {
      return context.json(
        {
          error: 'invalid report sql',
          message: compiled.errors[0]?.message ?? 'The report does not compile.',
          errors: sqlErrors(revision.void_sql, compiled),
        },
        422,
      );
    }
    const owner = await readOwnerTier2Caps(db, granted.owner.id, isSelfHostedPlatform(context.env));
    if (!owner) {
      throw new CustomReportError(404, 'owner not found', 'The project owner no longer exists.');
    }
    const allowed = await takeOwnerQuota(db, {
      ownerId: granted.owner.id,
      kind: 'preview',
      limit: owner.caps.previewsPerHour,
      now,
    });
    if (!allowed) {
      throw new CustomReportError(
        429,
        'preview limit',
        `The project owner can run ${owner.caps.previewsPerHour} previews per hour across all projects. Try again later.`,
      );
    }
    // One unit of the 300 user reads, like /requests.
    const budget = readBudgetFor(context);
    await budget.spend(1);
    const started = Date.now();
    let status: 'ok' | 'truncated' | 'failed' = 'failed';
    let error: string | null = null;
    let snapshot = null;
    let bytes = 0;
    try {
      const response = await budget.checkAnalyticsResponse(
        await queryAnalyticsEngine(
          context.env.CF_ACCOUNT_ID,
          context.env.CF_API_TOKEN,
          compiled.sql,
          AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
        ),
      );
      if (response.status === 429) {
        await response.body?.cancel();
        error =
          'The result is too large or the query used too much memory or time. Add a LIMIT or narrow the WHERE.';
      } else if (!response.ok) {
        await response.body?.cancel();
        error = `Analytics Engine could not run the query (HTTP ${response.status}).`;
      } else {
        const text = await readBoundedText(response, PREVIEW_MAX_ANSWER_BYTES, PREVIEW_TIMEOUT_MS);
        const data = text === undefined ? undefined : (JSON.parse(text) as { data?: unknown }).data;
        if (!Array.isArray(data)) {
          error = 'Analytics Engine returned no rows.';
        } else {
          const built = buildSnapshot(compiled.columns, data);
          snapshot = built.snapshot;
          bytes = built.bytes;
          status = built.truncated ? 'truncated' : 'ok';
        }
      }
    } catch (failure) {
      if (failure instanceof PlatformBusyError) {
        throw failure;
      }
      error = 'Analytics Engine could not be reached. Try again in a minute.';
      console.warn('[reports] preview failed', { reportId: report.id, failure });
    }
    const elapsedMs = Math.max(0, Date.now() - started);
    const [run] = await db
      .insert(customReportRuns)
      .values({
        id: generateId('crr'),
        project_id: granted.project.id,
        report_id: report.id,
        revision_id: revision.id,
        kind: 'preview',
        window_from: new Date(now - windowSeconds * 1000).toISOString(),
        window_to: new Date(now).toISOString(),
        started_at: new Date(now).toISOString(),
        finished_at: new Date(now + elapsedMs).toISOString(),
        status,
        error,
        rows: snapshot?.rows.length ?? 0,
        bytes,
        elapsed_ms: elapsedMs,
        sensitive: compiled.sensitive,
        estimated: compiled.aggregated,
        result: snapshot,
      })
      .returning();
    return context.json(runBody(report, run, minimalMode(context)), 200, {
      'Cache-Control': 'private, no-store',
    });
  }),
);

app.post(
  '/:id/reports/:rid/submit',
  handle('settings', async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    const owner = await readOwnerTier2Caps(db, granted.owner.id, isSelfHostedPlatform(context.env));
    if (!owner) {
      throw new CustomReportError(404, 'owner not found', 'The project owner no longer exists.');
    }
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
  handle('settings', async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    const updated = await pauseReport(db, report, 'owner');
    return context.json({ report: reportSummary(updated, null, minimalMode(context)) });
  }),
);

app.post(
  '/:id/reports/:rid/resume',
  handle('settings', async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    const updated = await resumeReport(db, {
      report,
      asAdmin: false,
      now: Date.now(),
      admission: async () =>
        admitReport(context.env, db, {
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
  handle('read', async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    const runs = await listRuns(db, report);
    const minimal = minimalMode(context);
    return context.json({ runs: runs.map((run) => runSummary(run, minimal)) }, 200, {
      'Cache-Control': 'private, no-store',
    });
  }),
);

app.get(
  '/:id/reports/:rid/runs/latest',
  handle('read', async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    const run = await latestRun(db, report);
    if (!run) {
      throw new CustomReportError(
        404,
        'no recent result',
        'This report has no result from the last 91 days.',
      );
    }
    return serveRun(context, report, run);
  }),
);

app.get(
  '/:id/reports/:rid/runs/:runId',
  handle('read', async (context, granted) => {
    const db = context.get('db');
    const report = await requireReport(db, granted.project.id, param(context, 'rid'));
    const run = await findRun(db, report, param(context, 'runId'));
    if (!run) {
      throw new CustomReportError(404, 'run not found', 'No run with this ID in the report.');
    }
    return serveRun(context, report, run);
  }),
);

export default app;
