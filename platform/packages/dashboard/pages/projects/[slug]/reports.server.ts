// The project custom reports page (Tier 2). It reads and writes only through the
// API's `/projects/:id/reports` routes, so every rule is the API's: compile errors,
// per-owner quotas, approval and minimal mode. Actions redirect with `?done=`, or
// show the page again with the API's reason and the SQL the user typed.
import type { Context } from 'hono';
import { defineHandler, defineHead } from 'void';
import { fetchApi, getApiErrorMessage, readApiJson } from '../../../lib/api.ts';
import type {
  CustomReportCheckBody,
  CustomReportDetailBody,
  CustomReportListBody,
  CustomReportRunBody,
  CustomReportRunSummary,
  CustomReportSqlError,
} from '../../../lib/api.ts';
import { dashboardRequestOrigin } from '../../../lib/origin.ts';
import { findProject, isProjectId } from '../../../lib/projects.ts';
import type { ProjectRef } from '../../../lib/projects.ts';
import { isResourceId, reportsHref } from '../../../lib/reports.ts';

export type ReportsNotice = Readonly<{ kind: 'ok' | 'error' | 'info'; text: string }>;

/** What the user typed into the editor, kept when an action is refused or checked. */
export type ReportDraft = Readonly<{
  name: string;
  sql: string;
  tier: string;
  window: string;
  check: CustomReportCheckBody | null;
  errors: ReadonlyArray<CustomReportSqlError>;
}>;

declare module 'void' {
  interface CloudContextVariables {
    reportsNotice: ReportsNotice;
    reportsDraft: ReportDraft;
  }
}

export type SelectedReport = Readonly<{
  detail: CustomReportDetailBody;
  runs: ReadonlyArray<CustomReportRunSummary>;
  /** The run shown: `?run=`, else the newest result. */
  result: CustomReportRunBody | null;
  /** Why no result is shown, such as "no result from the last 91 days". */
  resultMissing: string | null;
}>;

export type Props = Readonly<{
  slug: string;
  project: ProjectRef | null;
  list: CustomReportListBody | null;
  selected: SelectedReport | null;
  creating: boolean;
  draft: ReportDraft | null;
  notices: ReadonlyArray<ReportsNotice>;
}>;

const UNAVAILABLE = 'The service is temporarily unavailable. Try again shortly.';
const NOT_OFFERED = 'This platform does not offer custom reports yet.';

interface ReportsDoneCopy {
  readonly [done: string]: string;
}
export const REPORTS_DONE_COPY: ReportsDoneCopy = {
  created: 'Report saved as a draft. Preview it, then submit it to run on a schedule.',
  saved:
    'New revision saved as a draft. The approved revision keeps running until this one is approved.',
  preview: 'Preview finished.',
  submitted:
    'Submitted. The platform estimates its cost, then approves it or queues it for an administrator.',
  paused: 'Report paused.',
  resumed: 'Report resumed.',
  deleted: 'Report deleted.',
};

export const head = defineHead<Props>((_context, props) => ({
  title: `${props.slug} · Reports`,
}));

function reportsApi(projectId: string, ...rest: ReadonlyArray<string>): string {
  return [
    '/projects',
    encodeURIComponent(projectId),
    'reports',
    ...rest.map(encodeURIComponent),
  ].join('/');
}

class ApiRefusal extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function getJson<T>(context: Context, path: string): Promise<T> {
  const response = await fetchApi(context, path);
  if (!response.ok) {
    throw new ApiRefusal(await getApiErrorMessage(response), response.status);
  }
  const body = await readApiJson<T>(response);
  if (body === null) {
    throw new ApiRefusal(UNAVAILABLE, 503);
  }
  return body;
}

async function readSelected(
  context: Context,
  projectId: string,
  reportId: string,
  runId: string | null,
): Promise<SelectedReport> {
  const [detail, runs] = await Promise.all([
    getJson<CustomReportDetailBody>(context, reportsApi(projectId, reportId)),
    getJson<{ runs: Array<CustomReportRunSummary> }>(
      context,
      reportsApi(projectId, reportId, 'runs'),
    ),
  ]);
  let result: CustomReportRunBody | null = null;
  let resultMissing: string | null = null;
  try {
    result = await getJson<CustomReportRunBody>(
      context,
      reportsApi(projectId, reportId, 'runs', runId ?? 'latest'),
    );
  } catch (error) {
    if (!(error instanceof ApiRefusal) || error.status !== 404) {
      throw error;
    }
    resultMissing = runId
      ? 'That run is no longer stored.'
      : 'No result from the last 91 days yet.';
  }
  return { detail, runs: runs.runs, result, resultMissing };
}

export const loader = defineHandler<Props>(async (context) => {
  const slug = context.req.param('slug') ?? '';
  const reportId = context.req.query('report') ?? '';
  const runId = context.req.query('run') ?? '';
  const doneKey = context.req.query('done') ?? '';
  const done = Object.hasOwn(REPORTS_DONE_COPY, doneKey) ? REPORTS_DONE_COPY[doneKey] : undefined;
  const notices: Array<ReportsNotice> = [];
  const refused = context.get('reportsNotice');
  if (refused) {
    notices.push(refused);
  } else if (done) {
    notices.push({ kind: 'ok', text: done });
  }
  const draft = context.get('reportsDraft') ?? null;
  const creating = context.req.query('new') === '1';
  const empty = { slug, list: null, selected: null, creating, draft };
  try {
    const project = await findProject(context, slug);
    if (!project) {
      return { ...empty, project: null, notices };
    }
    let list: CustomReportListBody;
    try {
      list = await getJson<CustomReportListBody>(context, reportsApi(project.id));
    } catch (error) {
      const text =
        error instanceof ApiRefusal && error.status === 404
          ? NOT_OFFERED
          : error instanceof Error && error.message
            ? error.message
            : UNAVAILABLE;
      return { ...empty, project, notices: [...notices, { kind: 'error', text }] };
    }
    let selected: SelectedReport | null = null;
    if (isResourceId(reportId)) {
      try {
        selected = await readSelected(
          context,
          project.id,
          reportId,
          isResourceId(runId) ? runId : null,
        );
      } catch (error) {
        notices.push({
          kind: 'error',
          text: error instanceof Error && error.message ? error.message : UNAVAILABLE,
        });
      }
    }
    return { ...empty, project, list, selected, notices };
  } catch (error) {
    return {
      ...empty,
      project: null,
      notices: [
        ...notices,
        {
          kind: 'error',
          text: error instanceof Error && error.message ? error.message : UNAVAILABLE,
        },
      ],
    };
  }
});

type Body = Record<string, string | File | Array<string | File>>;

function field(body: Body, name: string): string {
  const value = body[name];
  return typeof value === 'string' ? value : '';
}

function draftOf(body: Body, extra: Partial<ReportDraft> = {}): ReportDraft {
  return {
    name: field(body, 'name'),
    sql: field(body, 'sql'),
    tier: field(body, 'tier'),
    window: field(body, 'window'),
    check: null,
    errors: [],
    ...extra,
  };
}

async function errorsOf(response: Response): Promise<ReadonlyArray<CustomReportSqlError>> {
  try {
    const json = await response.clone().json<{ errors?: unknown }>();
    return Array.isArray(json.errors) ? (json.errors as Array<CustomReportSqlError>) : [];
  } catch {
    return [];
  }
}

type Sent = Readonly<{ redirect: string }> | Readonly<{ error: string; draft?: ReportDraft }>;

/**
 * One form: the origin check, the IDs the page rendered, the API call. A refusal keeps
 * the user on the page with the API's reason (and their SQL); success redirects so a
 * reload does not send it again.
 */
function reportsAction(
  send: (
    context: Context,
    input: Readonly<{ slug: string; projectId: string; reportId: string; body: Body }>,
  ) => Promise<Sent | undefined>,
  needsReport = true,
) {
  return defineHandler(async (context) => {
    // Cookie-authenticated mutations must originate in this dashboard.
    if (context.req.header('Origin') !== dashboardRequestOrigin(context)) {
      return context.text(
        'This request could not be verified. Refresh the reports page and try again.',
        403,
      );
    }
    const slug = context.req.param('slug') ?? '';
    const body = (await context.req.parseBody()) as Body;
    const projectId = field(body, 'projectId');
    const reportId = field(body, 'reportId');
    if (!isProjectId(projectId) || (needsReport && !isResourceId(reportId))) {
      context.set('reportsNotice', { kind: 'error', text: 'Refresh the page and try again.' });
      return;
    }
    let sent: Sent | undefined;
    try {
      sent = await send(context, { slug, projectId, reportId, body });
    } catch {
      sent = { error: UNAVAILABLE };
    }
    if (!sent) {
      return;
    }
    if ('redirect' in sent) {
      return context.redirect(sent.redirect, 303);
    }
    context.set('reportsNotice', { kind: 'error', text: sent.error });
    if (sent.draft) {
      context.set('reportsDraft', sent.draft);
    }
  });
}

function post(context: Context, path: string, json: unknown, method = 'POST') {
  return fetchApi(context, path, { method, body: JSON.stringify(json) });
}

/** A save answer: a redirect, or the compile errors with the typed SQL. */
async function saved(
  response: Response,
  body: Body,
  redirect: (json: { report?: { id?: unknown } }) => string,
): Promise<Sent> {
  if (response.ok) {
    const json = (await readApiJson<{ report?: { id?: unknown } }>(response)) ?? {};
    return { redirect: redirect(json) };
  }
  return {
    error: await getApiErrorMessage(response.clone()),
    draft: draftOf(body, { errors: response.status === 422 ? await errorsOf(response) : [] }),
  };
}

/** Simple report actions: the API call, then back to the report with `?done=`. */
function stepAction(step: 'submit' | 'pause' | 'resume', done: string) {
  return reportsAction(async (context, { slug, projectId, reportId }) => {
    const response = await post(context, reportsApi(projectId, reportId, step), {});
    if (!response.ok) {
      return { error: await getApiErrorMessage(response) };
    }
    return { redirect: reportsHref(slug, { report: reportId, done }) };
  });
}

export const actions = {
  /** Compiles only (no Cloudflare read) and shows the columns or the errors. */
  check: reportsAction(async (context, { projectId, body }) => {
    const response = await post(context, reportsApi(projectId, 'check'), {
      sql: field(body, 'sql'),
      ...(field(body, 'window') ? { window: field(body, 'window') } : {}),
    });
    if (!response.ok) {
      return { error: await getApiErrorMessage(response), draft: draftOf(body) };
    }
    const check = await readApiJson<CustomReportCheckBody>(response);
    context.set('reportsDraft', draftOf(body, { check }));
    if (check?.ok) {
      context.set('reportsNotice', { kind: 'ok', text: 'The SQL compiles.' });
    }
    return undefined;
  }, false),
  create: reportsAction(async (context, { slug, projectId, body }) => {
    const response = await post(context, reportsApi(projectId), {
      name: field(body, 'name'),
      sql: field(body, 'sql'),
      tier: field(body, 'tier') || undefined,
      window: field(body, 'window') || undefined,
    });
    return saved(response, body, (json) => {
      const id = typeof json.report?.id === 'string' ? json.report.id : '';
      return reportsHref(slug, { report: isResourceId(id) ? id : undefined, done: 'created' });
    });
  }, false),
  save: reportsAction(async (context, { slug, projectId, reportId, body }) => {
    const response = await post(
      context,
      reportsApi(projectId, reportId),
      {
        sql: field(body, 'sql'),
        tier: field(body, 'tier') || undefined,
        window: field(body, 'window') || undefined,
      },
      'PATCH',
    );
    return saved(response, body, () => reportsHref(slug, { report: reportId, done: 'saved' }));
  }),
  preview: reportsAction(async (context, { slug, projectId, reportId, body }) => {
    const response = await post(context, reportsApi(projectId, reportId, 'preview'), {
      window: field(body, 'window') || '1h',
    });
    if (!response.ok) {
      return { error: await getApiErrorMessage(response) };
    }
    const run = await readApiJson<CustomReportRunBody>(response);
    const runId = run?.run.id ?? '';
    return {
      redirect: reportsHref(slug, {
        report: reportId,
        run: isResourceId(runId) ? runId : undefined,
        done: 'preview',
      }),
    };
  }),
  submit: stepAction('submit', 'submitted'),
  pause: stepAction('pause', 'paused'),
  resume: stepAction('resume', 'resumed'),
  delete: reportsAction(async (context, { slug, projectId, reportId, body }) => {
    if (field(body, 'confirm') !== '1') {
      return { error: 'Tick the box to confirm the report and its results are deleted.' };
    }
    const response = await fetchApi(context, reportsApi(projectId, reportId), {
      method: 'DELETE',
    });
    if (!response.ok) {
      return { error: await getApiErrorMessage(response) };
    }
    return { redirect: reportsHref(slug, { done: 'deleted' }) };
  }),
};
