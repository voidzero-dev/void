// The project Insights page: nine report tabs. Each tab reads one report through the
// API's `GET /projects/:id/analytics?report=<name>` with the user's session (the API
// serves it from its rollups and People rows in Postgres, with no Cloudflare read) and
// changes the per-project switches through `PUT /projects/:id/analytics/settings` (page
// views) and `PUT /projects/:id/analytics/people` (People), so every rule is the API's.
// A switch redirects with `?done=`, or shows the page again with the API's reason.
import type { Context } from 'hono';
import { defineHandler, defineHead } from 'void';
import {
  DEFAULT_FILTERS,
  HOST_REPORTS,
  TRAFFIC_REPORTS,
  analyticsHref,
  readFilters,
} from '../../../lib/analytics.ts';
import type { AnalyticsFilters } from '../../../lib/analytics.ts';
import type { InsightReportName } from '../../../lib/api.ts';
import { apiClient, fetchApi, getApiErrorMessage, readApiJson } from '../../../lib/api.ts';
import type { InsightsReportBody } from '../../../lib/api.ts';
import { freshnessLine } from '../../../lib/insights.ts';
import { dashboardRequestOrigin } from '../../../lib/origin.ts';
import { findProject, isProjectId } from '../../../lib/projects.ts';
import type { ProjectRef } from '../../../lib/projects.ts';

/** `info` is a neutral line, such as numbers served from the last copy. */
export type AnalyticsNotice = Readonly<{ kind: 'ok' | 'error' | 'info'; text: string }>;

declare module 'void' {
  interface CloudContextVariables {
    /** Set by a refused switch change; the loader shows it. */
    analyticsNotice: AnalyticsNotice;
  }
}

export type Props = Readonly<{
  slug: string;
  project: ProjectRef | null;
  filters: AnalyticsFilters;
  report: InsightsReportBody | null;
  /** "Updated 4 min ago · every 5 min", worked out on the server so it does not shift on hydration. */
  freshness: string | null;
  notices: ReadonlyArray<AnalyticsNotice>;
}>;

const UNAVAILABLE = 'The service is temporarily unavailable. Try again shortly.';
const ANALYTICS_UNAVAILABLE = 'Analytics is unavailable right now. Try again shortly.';
const UNKNOWN_HOST = 'That host is not one of this project’s hosts, so all hosts are shown.';
const OLD_PLATFORM =
  'This platform does not serve Insights reports yet. Ask its administrator to upgrade it.';

/** `?done=` keys the switch redirects set, and the line the page shows for each. */
interface AnalyticsDoneCopy {
  readonly [done: string]: string;
}
export const ANALYTICS_DONE_COPY: AnalyticsDoneCopy = {
  on: 'Analytics is on. New page views are recorded.',
  off: 'Analytics is off. Page views already recorded still show until they expire.',
  'people-on':
    'People analytics is on. Only people who sign in through Cloudflare Access are counted. Actives appear after the next hourly update.',
  'people-off':
    'People analytics is off. New activity is no longer stored, and stored people rows are deleted in the background.',
};

export const head = defineHead<Props>((_context, props) => ({
  title: `${props.slug} · Insights`,
}));

function analytics(context: Context) {
  return apiClient(context).projects[':id'].analytics;
}

type AnalyticsRead =
  | Readonly<{ body: InsightsReportBody }>
  | Readonly<{ unknownHost: true }>
  | Readonly<{ error: string }>;

async function readErrorJson(response: Response): Promise<{ error?: unknown; message?: unknown }> {
  try {
    const json: unknown = await response.json();
    return json !== null && typeof json === 'object' ? json : {};
  } catch {
    return {};
  }
}

async function isUnknownHostError(response: Response): Promise<boolean> {
  return (await readErrorJson(response)).error === 'invalid_host';
}

/** "about a minute" or "about N minutes", rounded up. */
function aboutMinutes(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  return minutes > 1 ? `about ${minutes} minutes` : 'about a minute';
}

/** "less than a minute ago", "N minutes ago" or "N hours ago". */
export function formatAge(cachedAt: string, now: number): string {
  const seconds = Math.max(0, (now - Date.parse(cachedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 60) {
    return 'less than a minute ago';
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  }
  const hours = Math.floor(minutes / 60);
  return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
}

/** The line shown above numbers the API served from its last copy while the platform is busy. */
export function staleNotice(stale: NonNullable<InsightsReportBody['stale']>, now: number): string {
  return `Showing analytics from ${formatAge(stale.cachedAt, now)}. The platform is busy, so fresh numbers will load in ${aboutMinutes(stale.retryAfterSeconds)}.`;
}

/**
 * The freshness line of a body. The People tab says what its gaps mean itself, and has no
 * updates while People is off.
 */
function readFreshness(body: InsightsReportBody, now: number): string | null {
  if (body.report !== 'people') {
    return freshnessLine(body, now);
  }
  return body.people.enabled ? freshnessLine({ ...body, gaps: [] }, now) : null;
}

async function readAnalytics(
  context: Context,
  projectId: string,
  filters: AnalyticsFilters,
): Promise<AnalyticsRead> {
  const url = analytics(context).$url({ param: { id: projectId } });
  url.searchParams.set('report', filters.report);
  url.searchParams.set('range', filters.range);
  // A tab sends only the filters its report takes; the API refuses the others. The page
  // keeps them in the links, so the next tab that takes one uses it again.
  if (TRAFFIC_REPORTS.has(filters.report)) {
    url.searchParams.set('traffic', filters.traffic);
  }
  if (filters.host !== null && HOST_REPORTS.has(filters.report)) {
    url.searchParams.set('host', filters.host);
  }
  let response: Response;
  try {
    response = await fetchApi(context, `${url.pathname}${url.search}`);
  } catch {
    // A timeout or transport failure reads like the API's 503: the project is
    // known, so the page still shows the on/off switch.
    return { error: ANALYTICS_UNAVAILABLE };
  }
  if (response.ok) {
    const body = await readApiJson<InsightsReportBody>(response);
    if (!body) {
      return { error: ANALYTICS_UNAVAILABLE };
    }
    // An older platform ignores `report` and answers with the overview.
    return body.report === filters.report ? { body } : { error: OLD_PLATFORM };
  }
  if (
    response.status === 400 &&
    filters.host !== null &&
    (await isUnknownHostError(response.clone()))
  ) {
    return { unknownHost: true };
  }
  if (response.status === 503) {
    // The API's own line says when to try again; any other 503 keeps the fixed copy.
    const json = await readErrorJson(response);
    if (json.error === 'platform_busy' && typeof json.message === 'string' && json.message) {
      return { error: json.message };
    }
    return { error: ANALYTICS_UNAVAILABLE };
  }
  return { error: await getApiErrorMessage(response) };
}

export const loader = defineHandler<Props>(async (context) => {
  const slug = context.req.param('slug') ?? '';
  let filters = readFilters({
    report: context.req.query('report'),
    range: context.req.query('range'),
    host: context.req.query('host'),
    traffic: context.req.query('traffic'),
  });
  // Own keys only: `?done=constructor` must not read `Object.prototype`.
  const doneKey = context.req.query('done') ?? '';
  const done = Object.hasOwn(ANALYTICS_DONE_COPY, doneKey)
    ? ANALYTICS_DONE_COPY[doneKey]
    : undefined;
  const notices: Array<AnalyticsNotice> = [];
  const refused = context.get('analyticsNotice');
  if (refused) {
    notices.push(refused);
  } else if (done) {
    notices.push({ kind: 'ok', text: done });
  }
  try {
    const project = await findProject(context, slug);
    if (!project) {
      return { slug, project: null, filters, report: null, freshness: null, notices };
    }
    let read = await readAnalytics(context, project.id, filters);
    if ('unknownHost' in read) {
      // The dashboard cannot know the project's hosts before this read; a
      // hostname that is not one of them is dropped and all hosts are shown.
      filters = { ...filters, host: null };
      notices.push({ kind: 'error', text: UNKNOWN_HOST });
      read = await readAnalytics(context, project.id, filters);
    }
    if ('body' in read) {
      if (read.body.stale) {
        notices.push({ kind: 'info', text: staleNotice(read.body.stale, Date.now()) });
      }
      return {
        slug,
        project,
        filters,
        report: read.body,
        freshness: readFreshness(read.body, Date.now()),
        notices,
      };
    }
    const error = 'error' in read ? read.error : ANALYTICS_UNAVAILABLE;
    return {
      slug,
      project,
      filters,
      report: null,
      freshness: null,
      notices: [...notices, { kind: 'error', text: error }],
    };
  } catch (error) {
    return {
      slug,
      project: null,
      filters,
      report: null,
      freshness: null,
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

/** One on/off switch: its API route, the tab to go back to and its `?done=` key. */
type Switch = Readonly<{
  url: (projectId: string) => URL;
  report: (body: Body) => InsightReportName;
  done: (enabled: boolean) => string;
}>;

/** Saves a switch through the API: `enabled=1` turns it on, anything else turns it off. */
async function saveSwitch(context: Context, change: Switch) {
  // Cookie-authenticated mutations must originate in this dashboard.
  if (context.req.header('Origin') !== dashboardRequestOrigin(context)) {
    return context.text(
      'This request could not be verified. Refresh the analytics page and try again.',
      403,
    );
  }
  const slug = context.req.param('slug') ?? '';
  const body = (await context.req.parseBody()) as Body;
  const projectId = field(body, 'projectId');
  if (!isProjectId(projectId)) {
    context.set('analyticsNotice', { kind: 'error', text: 'Refresh the page and try again.' });
    return;
  }
  const enabled = field(body, 'enabled') === '1';
  const url = change.url(projectId);
  let response: Response;
  try {
    response = await fetchApi(context, `${url.pathname}${url.search}`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    });
  } catch {
    context.set('analyticsNotice', { kind: 'error', text: UNAVAILABLE });
    return;
  }
  if (!response.ok) {
    context.set('analyticsNotice', {
      kind: 'error',
      text: await getApiErrorMessage(response),
    });
    return;
  }
  // Back to the tab the form was on.
  const tab = analyticsHref(slug, { ...DEFAULT_FILTERS, report: change.report(body) });
  const done = `done=${change.done(enabled)}`;
  return context.redirect(`${tab}${tab.includes('?') ? '&' : '?'}${done}`, 303);
}

export const actions = {
  /** The page view switch, sent from any tab but People. */
  settings: defineHandler((context) =>
    saveSwitch(context, {
      url: (id) => analytics(context).settings.$url({ param: { id } }),
      report: (body) => readFilters({ report: field(body, 'report') }).report,
      done: (enabled) => (enabled ? 'on' : 'off'),
    }),
  ),
  /** The People switch on the People tab. Owners and admins only; the API checks it. */
  people: defineHandler((context) =>
    saveSwitch(context, {
      url: (id) => analytics(context).people.$url({ param: { id } }),
      report: () => 'people',
      done: (enabled) => (enabled ? 'people-on' : 'people-off'),
    }),
  ),
};
