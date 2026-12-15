import { Hono } from 'hono';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type {
  CustomReportDetailBody,
  CustomReportListBody,
  CustomReportRunBody,
  CustomReportRunSummary,
  CustomReportSummary,
} from '../../lib/api.ts';
import { actions, loader } from '../../pages/projects/[slug]/reports.server.ts';
import type { Props } from '../../pages/projects/[slug]/reports.server.ts';
import ReportsPage from '../../pages/projects/[slug]/reports.tsx';
import { GET as exportRun } from '../../routes/projects/[slug]/reports/export.ts';

const API = 'https://api.example.com';
const DASHBOARD = 'https://dashboard.example.com';
const REPORTS = '/projects/proj_1/reports';

type Call = { method: string; path: string; search: string; body: unknown };

function stubApi(routes: Record<string, (url: URL) => Response>) {
  const calls: Array<Call> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      calls.push({ method, path: url.pathname, search: url.search, body });
      const route = routes[`${method} ${url.pathname}`];
      return route ? route(url) : Response.json({ error: 'not found' }, { status: 404 });
    }),
  );
  return calls;
}

function projectList(role = 'owner') {
  return () => Response.json([{ id: 'proj_1', slug: 'acme-web', role, analytics_enabled: true }]);
}

const run: CustomReportRunSummary = {
  id: 'crr_1',
  kind: 'scheduled',
  status: 'ok',
  window: { from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' },
  startedAt: '2026-12-08T00:05:00Z',
  finishedAt: '2026-12-08T00:05:02Z',
  rows: 2,
  bytes: 120,
  elapsedMs: 900,
  truncated: false,
  estimated: true,
  sensitive: true,
  error: null,
};

function summary(overrides: Partial<CustomReportSummary> = {}): CustomReportSummary {
  return {
    id: 'cr_1',
    name: 'agent-reads',
    state: 'active',
    pausedReason: null,
    tier: '1h',
    window: '7d',
    rowCap: 10_000,
    currentRevisionId: 'crv_1',
    approvedRevisionId: 'crv_1',
    nextRunAt: '2026-12-08T13:17:00Z',
    consecutiveFailures: 0,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    lastRun: run,
    ...overrides,
  };
}

const usage: CustomReportListBody['usage'] = {
  plan: 'free',
  reports: 2,
  tiers: ['1h', '1d'],
  runsPerDay: 48,
  previewsPerHour: 10,
  previewsLeft: 8,
  submitsPerHour: 5,
  submitsLeft: 5,
};

const SQL =
  "SELECT path, user_agent, count() AS hits FROM requests WHERE host = 'docs.example.com' GROUP BY path, user_agent";

function detail(overrides: Partial<CustomReportSummary> = {}): CustomReportDetailBody {
  const revision = {
    id: 'crv_1',
    sql: SQL,
    tier: '1h' as const,
    window: '7d',
    columns: [{ name: 'path', type: 'string' }],
    sensitiveColumns: ['path', 'user_agent'],
    estimate: null,
    submittedAt: null,
    decision: null,
    decidedAt: null,
    note: null,
    createdAt: '2026-12-01T00:00:00Z',
  };
  return { report: summary(overrides), currentRevision: revision, approvedRevision: revision };
}

function runBody(overrides: Partial<CustomReportRunBody> = {}): CustomReportRunBody {
  return {
    report: { id: 'cr_1', name: 'agent-reads' },
    run,
    columns: [
      { name: 'path', type: 'string' },
      { name: 'hits', type: 'number' },
    ],
    rows: [
      ['/llms.txt', 30],
      ['=HYPERLINK("x")', 2],
    ],
    ...overrides,
  };
}

function apiRoutes(extra: Record<string, (url: URL) => Response> = {}) {
  return {
    'GET /projects': projectList(),
    [`GET ${REPORTS}`]: () => Response.json({ reports: [summary()], usage }),
    [`GET ${REPORTS}/cr_1`]: () => Response.json(detail()),
    [`GET ${REPORTS}/cr_1/runs`]: () => Response.json({ runs: [run] }),
    [`GET ${REPORTS}/cr_1/runs/latest`]: () => Response.json(runBody()),
    ...extra,
  };
}

const page = new Hono()
  .use(async (context, next) => {
    context.set('token' as never, 'session-token' as never);
    await next();
  })
  .get('/projects/:slug/reports', async (context) => context.json(await loader(context as never)))
  .get('/projects/:slug/reports/export', (context) => exportRun(context as never) as never)
  // The first query key names the action; a refused one renders the page as Void would.
  .post('/projects/:slug/reports', async (context) => {
    const action = new URL(context.req.url).searchParams.keys().next()
      .value as keyof typeof actions;
    const result = await actions[action](context as never);
    return result instanceof Response ? result : context.json(await loader(context as never));
  });

async function load(search = ''): Promise<Props> {
  const response = await page.request(
    `${DASHBOARD}/projects/acme-web/reports${search}`,
    undefined,
    {
      API_URL: API,
    },
  );
  return response.json<Props>();
}

function submit(
  action: keyof typeof actions,
  fields: Record<string, string>,
  { origin = DASHBOARD, search = '' } = {},
) {
  return page.request(
    `${DASHBOARD}/projects/acme-web/reports?${action}${search}`,
    {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ projectId: 'proj_1', ...fields }).toString(),
    },
    { API_URL: API },
  );
}

function render(props: Props): string {
  return renderToStaticMarkup(createElement(ReportsPage, props)).replaceAll('<!-- -->', '');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('reports loader and page', () => {
  it('lists the project’s reports with state, schedule and the owner’s quota', async () => {
    stubApi(
      apiRoutes({
        [`GET ${REPORTS}`]: () =>
          Response.json({
            reports: [
              summary(),
              summary({
                id: 'cr_2',
                name: 'slow-paths',
                state: 'estimating',
                tier: null,
                lastRun: { ...run, status: 'skipped' },
              }),
            ],
            usage,
          }),
      }),
    );
    const html = render(await load());
    expect(html).toContain('href="/projects/acme-web/reports?report=cr_1"');
    expect(html).toContain('<span class="insights-badge">Active</span>');
    expect(html).toContain('<span class="insights-badge">Estimating</span>');
    expect(html).toContain('(missed its slot)');
    expect(html).toContain('Previews this hour: 8 of 10 left');
    expect(html).toContain('href="/projects/acme-web/reports?new=1"');
    expect(html).toContain('aria-current="page">Reports</a>');
  });

  it('shows no limit when the platform administrator set none', async () => {
    stubApi(
      apiRoutes({
        [`GET ${REPORTS}`]: () =>
          Response.json({
            reports: [summary()],
            usage: {
              plan: 'free',
              reports: 0,
              tiers: ['5m', '15m', '30m', '1h', '1d'],
              runsPerDay: 0,
              previewsPerHour: 0,
              previewsLeft: null,
              submitsPerHour: 0,
              submitsLeft: null,
            } satisfies CustomReportListBody['usage'],
          }),
      }),
    );
    const html = render(await load());
    expect(html).toContain(
      'Owner’s plan (free): no report limit, runs 5m, 15m, 30m, 1h, 1d, no limit on runs a day.',
    );
    expect(html).toContain('Previews this hour: no limit.');
    expect(html).toContain('Submits this hour:');
    expect(html).not.toContain('of 0');
  });

  it('shows a report with its newest result, flags, export links and runs', async () => {
    const calls = stubApi(apiRoutes());
    const html = render(await load('?report=cr_1'));
    expect(calls.map((call) => call.path)).toContain(`${REPORTS}/cr_1/runs/latest`);
    expect(html).toContain('/llms.txt');
    // A result cell is text, never markup.
    expect(html).toContain('=HYPERLINK(&quot;x&quot;)');
    expect(html).toContain('≈ sample-weighted estimates');
    expect(html).toContain(
      'href="/projects/acme-web/reports/export?report=cr_1&amp;run=crr_1&amp;format=csv"',
    );
    expect(html).toContain('Runs every hour over the last 7d, up to 10,000 rows.');
    expect(html).toContain('action="?save&amp;report=cr_1"');
    expect(html).toContain('formAction="?check&amp;report=cr_1"');
  });

  it('reads the chosen run, and says when no result is left from the last 91 days', async () => {
    const calls = stubApi(
      apiRoutes({
        [`GET ${REPORTS}/cr_1/runs/crr_9`]: () =>
          Response.json(runBody({ run: { ...run, id: 'crr_9', kind: 'preview' } })),
        [`GET ${REPORTS}/cr_1/runs/latest`]: () =>
          Response.json(
            {
              error: 'no recent result',
              message: 'This report has no result from the last 91 days.',
            },
            { status: 404 },
          ),
      }),
    );
    const preview = render(await load('?report=cr_1&run=crr_9'));
    expect(calls.map((call) => call.path)).toContain(`${REPORTS}/cr_1/runs/crr_9`);
    expect(preview).toContain('<h2>Preview</h2>');
    const none = render(await load('?report=cr_1'));
    expect(none).toContain('No result from the last 91 days yet.');
    expect(none).not.toContain('Download CSV');
  });

  it('shows a sensitive result only as metadata in minimal mode', async () => {
    stubApi(
      apiRoutes({
        [`GET ${REPORTS}/cr_1/runs/latest`]: () =>
          Response.json(
            runBody({
              run: { ...run, hidden: 'not_recorded' },
              columns: [],
              rows: [],
              message: 'Not recorded on this platform: it keeps minimal runtime logs.',
            }),
          ),
      }),
    );
    const html = render(await load('?report=cr_1'));
    expect(html).toContain('Not recorded on this platform');
    expect(html).not.toContain('/llms.txt');
    expect(html).not.toContain('Download CSV');
  });

  it('shows the rejection note and offers submit only for a draft', async () => {
    stubApi(
      apiRoutes({
        [`GET ${REPORTS}/cr_1`]: () => {
          const body = detail({ state: 'rejected', approvedRevisionId: null });
          return Response.json({
            ...body,
            currentRevision: { ...body.currentRevision, note: 'Narrow the window to 24h.' },
            approvedRevision: null,
          });
        },
      }),
    );
    const html = render(await load('?report=cr_1'));
    expect(html).toContain('Rejected: Narrow the window to 24h.');
    expect(html).not.toContain('?submit&amp;report=cr_1');

    stubApi(
      apiRoutes({ [`GET ${REPORTS}/cr_1`]: () => Response.json(detail({ state: 'draft' })) }),
    );
    expect(render(await load('?report=cr_1'))).toContain('action="?submit&amp;report=cr_1"');
  });

  it('hides every edit form from readers', async () => {
    stubApi(apiRoutes({ 'GET /projects': projectList('reader') }));
    const html = render(await load('?report=cr_1'));
    expect(html).toContain('/llms.txt');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('?delete');
    expect(render(await load())).not.toContain('New report');
  });

  it('says custom reports are not offered when the API has no reports route', async () => {
    stubApi({ 'GET /projects': projectList() });
    const props = await load();
    expect(props.list).toBeNull();
    expect(props.notices).toEqual([
      { kind: 'error', text: 'This platform does not offer custom reports yet.' },
    ]);
  });
});

describe('reports actions', () => {
  it('refuses a cross-origin post or bad IDs without calling the API', async () => {
    const calls = stubApi({});
    expect(
      (await submit('submit', { reportId: 'cr_1' }, { origin: 'https://evil.example' })).status,
    ).toBe(403);
    const bad = await submit('pause', { reportId: '../cr_1' });
    expect((await bad.json<Props>()).notices[0]).toMatchObject({ kind: 'error' });
    // Only the page read after the refusal; nothing was sent.
    expect(calls.filter((call) => call.method !== 'GET')).toHaveLength(0);
  });

  it('checks the SQL and shows the errors with line and column, keeping the text', async () => {
    const calls = stubApi(
      apiRoutes({
        [`POST ${REPORTS}/check`]: () =>
          Response.json({
            ok: false,
            errors: [{ message: 'Unknown column blob1', offset: 7, line: 1, column: 8 }],
          }),
      }),
    );
    const response = await submit(
      'check',
      { sql: 'SELECT blob1 FROM requests', window: '7d' },
      { search: '&new=1' },
    );
    const props = await response.json<Props>();
    expect(calls.find((call) => call.path === `${REPORTS}/check`)?.body).toEqual({
      sql: 'SELECT blob1 FROM requests',
      window: '7d',
    });
    expect(props.creating).toBe(true);
    const html = render(props);
    expect(html).toContain('1:8: Unknown column blob1');
    expect(html).toContain('SELECT blob1 FROM requests</textarea>');
  });

  it('creates a report and opens it; a compile error keeps the draft and its errors', async () => {
    stubApi(
      apiRoutes({
        [`POST ${REPORTS}`]: () =>
          Response.json({ report: summary({ id: 'cr_7' }) }, { status: 201 }),
      }),
    );
    const created = await submit('create', {
      name: 'agent-reads',
      sql: SQL,
      tier: '1h',
      window: '7d',
    });
    expect(created.status).toBe(303);
    expect(created.headers.get('location')).toBe(
      '/projects/acme-web/reports?report=cr_7&done=created',
    );

    stubApi(
      apiRoutes({
        [`POST ${REPORTS}`]: () =>
          Response.json(
            {
              error: 'invalid report sql',
              message: '1:1: Expected SELECT.',
              errors: [{ message: 'Expected SELECT.', offset: 0, line: 1, column: 1 }],
            },
            { status: 422 },
          ),
      }),
    );
    const refused = await submit('create', { name: 'x', sql: 'SHOW TABLES' }, { search: '&new=1' });
    const props = await refused.json<Props>();
    expect(props.notices).toEqual([{ kind: 'error', text: '1:1: Expected SELECT.' }]);
    expect(render(props)).toContain('SHOW TABLES</textarea>');
  });

  it('previews through the API and shows that run', async () => {
    const calls = stubApi(
      apiRoutes({
        [`POST ${REPORTS}/cr_1/preview`]: () =>
          Response.json(runBody({ run: { ...run, id: 'crr_5', kind: 'preview' } })),
      }),
    );
    const response = await submit('preview', { reportId: 'cr_1', window: '24h' });
    expect(response.headers.get('location')).toBe(
      '/projects/acme-web/reports?report=cr_1&run=crr_5&done=preview',
    );
    expect(calls.at(-1)?.body).toEqual({ window: '24h' });
  });

  it('says when the API served a recent preview again', async () => {
    stubApi(
      apiRoutes({
        [`POST ${REPORTS}/cr_1/preview`]: () =>
          Response.json({
            ...runBody({ run: { ...run, id: 'crr_5', kind: 'preview' } }),
            reused: true,
          }),
      }),
    );
    const response = await submit('preview', { reportId: 'cr_1' });
    expect(response.headers.get('location')).toBe(
      '/projects/acme-web/reports?report=cr_1&run=crr_5&done=reused',
    );
  });

  it('shows the API reason when the owner is out of previews', async () => {
    stubApi(
      apiRoutes({
        [`POST ${REPORTS}/cr_1/preview`]: () =>
          Response.json(
            {
              error: 'preview limit',
              message:
                'The project owner can run 10 previews per hour across all projects. Try again later.',
            },
            { status: 429 },
          ),
      }),
    );
    const props = await (
      await submit('preview', { reportId: 'cr_1' }, { search: '&report=cr_1' })
    ).json<Props>();
    expect(props.notices[0]?.text).toContain('10 previews per hour');
    expect(props.selected?.detail.report.id).toBe('cr_1');
  });

  it('submits, pauses and resumes, and deletes only when confirmed', async () => {
    const calls = stubApi(
      apiRoutes({
        [`POST ${REPORTS}/cr_1/submit`]: () => Response.json({ report: summary() }),
        [`POST ${REPORTS}/cr_1/pause`]: () => Response.json({ report: summary() }),
        [`POST ${REPORTS}/cr_1/resume`]: () => Response.json({ report: summary() }),
        [`DELETE ${REPORTS}/cr_1`]: () => Response.json({ deleted: true }),
      }),
    );
    for (const [action, done] of [
      ['submit', 'submitted'],
      ['pause', 'paused'],
      ['resume', 'resumed'],
    ] as const) {
      const response = await submit(action, { reportId: 'cr_1' });
      expect(response.headers.get('location')).toBe(
        `/projects/acme-web/reports?report=cr_1&done=${done}`,
      );
    }
    const unconfirmed = await submit('delete', { reportId: 'cr_1' }, { search: '&report=cr_1' });
    expect(unconfirmed.status).toBe(200);
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    const deleted = await submit('delete', { reportId: 'cr_1', confirm: '1' });
    expect(deleted.headers.get('location')).toBe('/projects/acme-web/reports?done=deleted');
  });
});

describe('report export route', () => {
  async function download(search: string) {
    return page.request(`${DASHBOARD}/projects/acme-web/reports/export${search}`, undefined, {
      API_URL: API,
    });
  }

  it('proxies the run as an attachment with nosniff', async () => {
    const calls = stubApi({
      'GET /projects': projectList(),
      [`GET ${REPORTS}/cr_1/runs/crr_1`]: () =>
        new Response('path,hits\r\n/llms.txt,30\r\n', {
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="agent-reads.csv"',
          },
        }),
    });
    const response = await download('?report=cr_1&run=crr_1&format=csv');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="agent-reads.csv"',
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe('path,hits\r\n/llms.txt,30\r\n');
    expect(calls.at(-1)?.search).toBe('?format=csv');
  });

  it('refuses bad parameters before any call, and passes API refusals on as text', async () => {
    const calls = stubApi({
      'GET /projects': projectList(),
      [`GET ${REPORTS}/cr_1/runs/latest`]: () =>
        Response.json(
          {
            error: 'not recorded',
            message: 'Not recorded on this platform: minimal runtime logs.',
          },
          { status: 409 },
        ),
    });
    for (const search of [
      '?report=cr_1&run=crr_1&format=html',
      '?report=../x&run=latest&format=csv',
    ]) {
      expect((await download(search)).status).toBe(400);
    }
    expect(calls).toHaveLength(0);
    const refused = await download('?report=cr_1&run=latest&format=json');
    expect(refused.status).toBe(409);
    expect(refused.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(refused.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await refused.text()).toContain('Not recorded on this platform');
  });
});
