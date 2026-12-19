import { Hono } from 'hono';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { readFilters } from '../../lib/analytics.ts';
import type { InsightsReportBody } from '../../lib/api.ts';
import { actions, formatAge, loader } from '../../pages/projects/[slug]/analytics.server.ts';
import type { Props } from '../../pages/projects/[slug]/analytics.server.ts';
import AnalyticsPage from '../../pages/projects/[slug]/analytics.tsx';
import {
  ALL_REPORTS,
  LISTS,
  audience,
  bots,
  errors,
  pages,
  people,
  performance,
  sources,
  traffic,
} from './insights-fixtures.ts';

const API = 'https://api.example.com';
const DASHBOARD = 'https://dashboard.example.com';
const PROJECT_PATH = '/projects/proj_1/analytics';

type Call = { method: string; path: string; search: string; body: unknown };

/** A fake API: answers by method and path, records every call. */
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

function projectList(role = 'owner', analyticsEnabled = true) {
  return () =>
    Response.json([{ id: 'proj_1', slug: 'acme-web', role, analytics_enabled: analyticsEnabled }]);
}

const page = new Hono()
  .use(async (context, next) => {
    context.set('token' as never, 'session-token' as never);
    await next();
  })
  .get('/projects/:slug/analytics', async (context) =>
    context.json(await loader(context as never)),
  );

async function load(search = ''): Promise<Props> {
  const response = await page.request(
    `${DASHBOARD}/projects/acme-web/analytics${search}`,
    undefined,
    { API_URL: API },
  );
  return response.json<Props>();
}

function submit(
  fields: Record<string, string>,
  origin = DASHBOARD,
  action: keyof typeof actions = 'settings',
) {
  const app = new Hono()
    .use(async (context, next) => {
      context.set('token' as never, 'session-token' as never);
      await next();
    })
    .post('/projects/:slug/analytics', async (context) => {
      const result = await actions[action](context as never);
      if (result instanceof Response) {
        return result;
      }
      return context.json({ notice: context.get('analyticsNotice' as never) });
    });
  return app.request(
    `${DASHBOARD}/projects/acme-web/analytics?${action}`,
    {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ projectId: 'proj_1', ...fields }).toString(),
    },
    { API_URL: API },
  );
}

function render(props: Props): string {
  return renderToStaticMarkup(createElement(AnalyticsPage, props));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The analytics route: answers with the seeded body of the requested report. */
function reports(overrides: Partial<Record<string, InsightsReportBody>> = {}) {
  return (url: URL) => {
    const name = url.searchParams.get('report') ?? '';
    const body = overrides[name] ?? ALL_REPORTS.find((report) => report.report === name);
    return body ? Response.json(body) : Response.json({ error: 'bad' }, { status: 400 });
  };
}

describe('insights loader', () => {
  it('drops an unknown report, range, traffic or host before calling the API', async () => {
    const calls = stubApi({ 'GET /projects': projectList(), [`GET ${PROJECT_PATH}`]: reports() });
    const props = await load('?report=sql&range=1y&traffic=robots&host=evil.example%2F..%2Fme');
    expect(props.filters).toEqual({ report: 'traffic', range: '7d', host: null, traffic: 'human' });
    const read = calls.find((call) => call.path === PROJECT_PATH);
    // The traffic tab counts humans and bots, so it sends no traffic filter.
    expect(Object.fromEntries(new URLSearchParams(read?.search))).toEqual({
      report: 'traffic',
      range: '7d',
    });
    expect(props.report?.report).toBe('traffic');
  });

  it('asks for the tab’s report with the known filters, the host lowercased', async () => {
    const calls = stubApi({ 'GET /projects': projectList(), [`GET ${PROJECT_PATH}`]: reports() });
    const props = await load('?report=pages&range=30d&traffic=bots&host=DOCS.example.com');
    const read = calls.find((call) => call.path === PROJECT_PATH);
    expect(Object.fromEntries(new URLSearchParams(read?.search))).toEqual({
      report: 'pages',
      range: '30d',
      traffic: 'bots',
      host: 'docs.example.com',
    });
    expect(props.report?.report).toBe('pages');
  });

  it.each([
    ['bots', { host: 'docs.example.com' }],
    ['sources', { host: 'docs.example.com' }],
    ['errors', { traffic: 'all' }],
    ['performance', {}],
    ['deploys', {}],
  ])('sends the %s tab only the filters its report takes', async (report, sent) => {
    const calls = stubApi({ 'GET /projects': projectList(), [`GET ${PROJECT_PATH}`]: reports() });
    const props = await load(`?report=${report}&traffic=all&host=docs.example.com`);
    const read = calls.find((call) => call.path === PROJECT_PATH);
    expect(Object.fromEntries(new URLSearchParams(read?.search))).toEqual({
      report,
      range: '7d',
      ...sent,
    });
    // The links keep both filters for the next tab.
    expect(props.filters).toMatchObject({ host: 'docs.example.com', traffic: 'all' });
  });

  it('works out the freshness line on the server', async () => {
    const generatedAt = new Date(Date.now() - 4 * 60_000 - 5000).toISOString();
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: reports({ pages: pages({ generatedAt }) }),
    });
    const props = await load('?report=pages');
    expect(props.freshness).toBe('Updated 4 min ago · every 5 min · lists hourly');
    expect(render(props)).toContain('Updated 4 min ago · every 5 min · lists hourly');
  });

  it('says the platform is too old when it answers the overview instead of the report', async () => {
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () => Response.json({ projectId: 'proj_1', totals: {} }),
    });
    const props = await load('?report=errors');
    expect(props.report).toBeNull();
    expect(props.notices).toEqual([
      { kind: 'error', text: expect.stringContaining('does not serve Insights reports yet') },
    ]);
  });

  it('shows all hosts when the API does not know the host', async () => {
    const calls = stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: (url) =>
        url.searchParams.has('host')
          ? Response.json(
              { error: 'invalid_host', message: 'Use one of this project’s hosts.' },
              { status: 400 },
            )
          : Response.json(traffic()),
    });
    const props = await load('?host=other.example.com');
    expect(calls.filter((call) => call.path === PROJECT_PATH)).toHaveLength(2);
    expect(props.filters.host).toBeNull();
    expect(props.report).not.toBeNull();
    expect(props.notices).toEqual([{ kind: 'error', text: expect.stringContaining('all hosts') }]);
  });

  it('says analytics is unavailable when the API answers 503', async () => {
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () =>
        Response.json({ error: 'analytics unavailable' }, { status: 503 }),
    });
    const props = await load();
    expect(props.report).toBeNull();
    expect(props.notices).toEqual([
      { kind: 'error', text: 'Analytics is unavailable right now. Try again shortly.' },
    ]);
  });

  it('shows the API line when the platform is busy, and the old line for any other 503', async () => {
    const message = 'The platform is busy right now. Try again in about 3 minutes.';
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () =>
        Response.json(
          { error: 'platform_busy', message, retryAfterSeconds: 180 },
          { status: 503, headers: { 'Retry-After': '180' } },
        ),
    });
    const busy = await load();
    expect(busy.report).toBeNull();
    expect(busy.notices).toEqual([{ kind: 'error', text: message }]);

    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () => new Response('upstream down', { status: 503 }),
    });
    expect((await load()).notices).toEqual([
      { kind: 'error', text: 'Analytics is unavailable right now. Try again shortly.' },
    ]);
  });

  it('says the scheduler is held back when the API sets stale', async () => {
    const cachedAt = new Date(Date.now() - 5 * 60_000 - 10_000).toISOString();
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: reports({
        traffic: traffic({ stale: { cachedAt, reason: 'rate_limited', retryAfterSeconds: 120 } }),
      }),
    });
    const props = await load();
    expect(props.notices).toEqual([
      {
        kind: 'info',
        text: 'Showing analytics from 5 minutes ago. The platform is busy, so fresh numbers will load in about 2 minutes.',
      },
    ]);
    const html = render(props);
    expect(html).toContain('<p class="security-notice" role="status">Showing analytics from');
  });

  it('shows the ?done= line after a settings change, and ignores keys it does not own', async () => {
    stubApi({ 'GET /projects': projectList(), [`GET ${PROJECT_PATH}`]: reports() });
    expect((await load('?done=off')).notices).toEqual([
      { kind: 'ok', text: expect.stringContaining('off') },
    ]);
    for (const done of ['constructor', '__proto__', 'toString', 'nope']) {
      expect((await load(`?done=${done}`)).notices).toEqual([]);
    }
  });

  it('reads nothing else for a project the user is not a member of', async () => {
    const calls = stubApi({ 'GET /projects': () => Response.json([]) });
    const props = await load();
    expect(props.project).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe('formatAge', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  it.each([
    ['2026-12-07T11:59:30Z', 'less than a minute ago'],
    ['2026-12-07T11:59:00Z', '1 minute ago'],
    ['2026-12-07T11:01:00Z', '59 minutes ago'],
    ['2026-12-07T11:00:00Z', '1 hour ago'],
    ['2026-12-06T13:00:00Z', '23 hours ago'],
    ['2026-12-07T12:00:30Z', 'less than a minute ago'],
    ['not a date', 'less than a minute ago'],
  ])('%s reads as %s', (cachedAt, text) => {
    expect(formatAge(cachedAt, now)).toBe(text);
  });
});

describe('readFilters', () => {
  it('keeps only values the API accepts', () => {
    expect(readFilters({ report: 'deploys', range: '24h', host: 'a.b', traffic: 'all' })).toEqual({
      report: 'deploys',
      range: '24h',
      host: 'a.b',
      traffic: 'all',
    });
    for (const report of ['', 'constructor', 'Traffic', 'sql']) {
      expect(readFilters({ report }).report).toBe('traffic');
    }
    for (const host of ['', 'a..b', '-a.b', 'a_b.c', 'a b', 'a.b:8080', 'x'.repeat(64)]) {
      expect(readFilters({ host }).host).toBeNull();
    }
  });
});

describe('analytics settings action', () => {
  it('refuses a cross-origin post or a bad project id without calling the API', async () => {
    const calls = stubApi({});
    expect((await submit({ enabled: '1' }, 'https://evil.example')).status).toBe(403);
    const bad = await submit({ enabled: '1', projectId: 'a/b' });
    expect(await bad.json()).toMatchObject({ notice: { kind: 'error' } });
    expect(calls).toHaveLength(0);
  });

  it('turns analytics off through the API, then redirects to the same tab with ?done=', async () => {
    const path = `${PROJECT_PATH}/settings`;
    const calls = stubApi({
      [`PUT ${path}`]: () => Response.json({ projectId: 'proj_1', enabled: false }),
    });
    const response = await submit({ report: 'pages' });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      '/projects/acme-web/analytics?report=pages&done=off',
    );
    expect(calls).toEqual([{ method: 'PUT', path, search: '', body: { enabled: false } }]);
  });

  it('turns analytics on and keeps the API reason when it refuses', async () => {
    const path = `${PROJECT_PATH}/settings`;
    stubApi({ [`PUT ${path}`]: () => Response.json({ projectId: 'proj_1', enabled: true }) });
    const on = await submit({ enabled: '1', report: 'nope' });
    expect(on.headers.get('location')).toBe('/projects/acme-web/analytics?done=on');

    stubApi({
      [`PUT ${path}`]: () =>
        Response.json(
          {
            error: 'analytics setting unavailable',
            message: 'The analytics setting could not be saved. Try again.',
          },
          { status: 503 },
        ),
    });
    const refused = await submit({ enabled: '1' });
    expect(await refused.json()).toEqual({
      notice: { kind: 'error', text: 'The analytics setting could not be saved. Try again.' },
    });
  });
});

/** The on/off checkbox tag in rendered HTML. */
function switchTag(html: string): string {
  const start = html.lastIndexOf('<input', html.indexOf('name="enabled"'));
  return html.slice(start, html.indexOf('>', start) + 1);
}

/** Text of rendered HTML, without React's text separators. */
function text(html: string): string {
  return html.replaceAll('<!-- -->', '');
}

describe('insights tabs', () => {
  const base: Props = {
    slug: 'acme-web',
    project: { id: 'proj_1', role: 'owner', analyticsEnabled: true },
    filters: { report: 'traffic', range: '7d', host: null, traffic: 'human' },
    report: traffic(),
    freshness: 'Updated 3 min ago · every 5 min',
    notices: [],
  };
  const withReport = (report: InsightsReportBody): Props => ({
    ...base,
    filters: { ...base.filters, report: report.report },
    report,
  });
  /** The tab text for a report rendered with the base props. */
  const tab = (report: InsightsReportBody) => text(render(withReport(report)));

  it.each(ALL_REPORTS.map((report) => [report.report, report] as const))(
    'renders the %s tab from seeded rows',
    (name, report) => {
      const html = tab(report);
      expect(html).toContain(
        `href="/projects/acme-web/analytics${name === 'traffic' ? '' : `?report=${name}`}" aria-current="page"`,
      );
      expect(html).toContain('Updated 3 min ago · every 5 min');
      expect(html).toContain('action="?settings"');
      expect(html).not.toContain('first update at');
    },
  );

  it('shows each tab’s own numbers', () => {
    expect(tab(traffic())).toContain('+12% vs previous');
    expect(tab(traffic())).toContain('Served from cache or storage');
    expect(tab(pages())).toContain('/guide/intro');
    expect(tab(sources())).toContain('chatgpt.com');
    expect(tab(sources())).toContain('AI assistants · 12 visits');
    expect(tab(audience())).toContain('Firefox');
    const botsHtml = tab(bots());
    expect(botsHtml).toContain('GPTBot');
    expect(botsHtml).toContain('/llms.txt');
    expect(botsHtml).toContain('By user agent');
    const perf = tab(performance());
    expect(perf).toContain('≈ 380 ms');
    expect(perf).toContain('/search');
    expect(perf).toContain('Slowest of the busiest paths');
    expect(perf).toContain('Not page load time');
  });

  it('marks the range’s production deploys on every time chart', () => {
    for (const report of [traffic(), bots(), errors(), performance()]) {
      const html = render(withReport(report));
      expect([report.report, html.includes('class="chart-marker"')]).toEqual([report.report, true]);
      expect(text(html)).toContain('Deploy dep_live at Dec 7 13:10 UTC');
    }
    // A deploy outside every bucket draws no marker.
    const outside = traffic({ markers: [{ id: 'dep_old', deployedAt: '2026-11-01T00:00:00Z' }] });
    expect(render(withReport(outside))).not.toContain('class="chart-marker"');
  });

  it('splits the Errors headline: 5xx rate, 4xx without 404, and 404 on its own line', () => {
    const html = tab(errors());
    expect(html).toContain('5xx rate');
    expect(html).toContain('0.5%');
    expect(html).toContain('4xx rate (excluding 404)');
    expect(html).toContain('2.0%');
    expect(html).toContain('404s');
    expect(html).toContain('mostly bots and scanners (75% of 4xx from bots)');
    expect(html).toContain('/wp-login.php');
    expect(html).toContain('/api/checkout');
  });

  it('says the Errors rates count everyone when Count narrows the failing paths', () => {
    const note = 'The rates and this chart count everyone; Count applies to the failing paths.';
    expect(tab(errors())).toContain(note);
    const everyone = errors({
      totalsAllTraffic: false,
      filter: { host: null, path: null, traffic: 'all' },
    });
    expect(tab(everyone)).not.toContain(note);
  });

  it('says when traffic first appears for a project with no request yet', () => {
    const html = tab(
      traffic({
        generatedAt: null,
        dataThrough: null,
        nextUpdateAt: '2026-12-08T10:17:00Z',
        totals: { ...traffic().totals, requests: 0, views: 0, visits: 0 },
        series: [],
      }),
    );
    expect(html).toContain(
      'Traffic appears within 5 min of the first request. Next update at 10:17 UTC.',
    );
  });

  it('gives the first update time of an empty list in its first hour', () => {
    const html = tab(
      pages({
        pages: [],
        landing: [],
        lists: { ...LISTS, dataThrough: null, nextUpdateAt: '2026-12-08T10:20:00Z' },
      }),
    );
    expect(html).toContain('Top pages: first update at 10:20 UTC, then hourly.');
    expect(html).toContain('Landing pages: first update at 10:20 UTC, then hourly.');
  });

  it('says 30d lists are merged until the first daily build, and not after it', () => {
    const before = withReport(pages({ range: '30d' }));
    expect(text(render(before))).toContain('The full daily list is built after 00:10 UTC.');
    const after = withReport(pages({ range: '30d', lists: { ...LISTS, prebuilt: true } }));
    expect(text(render(after))).not.toContain('The full daily list');
    expect(tab(pages())).not.toContain('The full daily list');
  });

  it('flags a top list that may miss items', () => {
    const html = tab(pages({ lists: { ...LISTS, complete: false } }));
    expect(html).toContain('Top list may miss items.');
  });

  it('says page views are off on Pages, Sources and the views of Traffic', () => {
    const off = { enabled: false, hidden: 'analytics_off' as const };
    const pagesHtml = tab(pages({ ...off, pages: null, landing: null, kinds: null, other: null }));
    expect(pagesHtml).toContain('Page views are off for this project.');
    expect(pagesHtml).not.toContain('/guide/intro');
    const sourcesHtml = tab(sources({ ...off, referrers: null, refPages: null, groups: null }));
    expect(sourcesHtml).toContain('Page views are off for this project.');
    const trafficHtml = tab(traffic({ enabled: false, viewsHidden: true }));
    expect(trafficHtml).toContain('Page views are off for this project.');
    expect(trafficHtml).toContain('Requests by type');
    expect(switchTag(render(withReport(traffic({ enabled: false }))))).not.toContain('checked');
  });

  it('names a request path that was never recorded instead of leaving the cell blank', () => {
    // Rows from before platform 1.15.0 carry no request path, so a 30d or 90d list can
    // hold one row with path '' for all of them.
    const cells = (report: InsightsReportBody) => text(render(withReport(report))).split('<td>');
    const named = (report: InsightsReportBody) =>
      cells(report).filter((cell) => cell.startsWith('(not recorded)</td>')).length;
    const blank = (report: InsightsReportBody) =>
      cells(report).filter((cell) => cell.startsWith('</td>')).length;
    const lastSeen = '2026-12-08T11:40:00Z';
    const reports = [
      errors({
        topPaths: {
          s5xx: [{ path: '', type: 'ssr', status: '500', requests: 900, lastSeen }],
          s404: [{ path: '', type: 'static', status: '404', requests: 70, lastSeen }],
        },
      }),
      performance({ slowPaths: [{ path: '', type: 'ssr', requests: 400, p50: 90, p95: 2400 }] }),
      bots({ files: [{ ...bots().files![0], host: '', path: '', class: 'old' }] }),
    ];
    expect(reports.map((report) => [report.report, named(report), blank(report)])).toEqual([
      ['errors', 2, 0],
      ['performance', 1, 0],
      ['bots', 1, 0],
    ]);
  });

  it('says path panels are not recorded in minimal mode', () => {
    const minimal = 'Not recorded on this platform (minimal runtime logs).';
    const hidden = { pathsHidden: true, hidden: 'not_recorded' as const };
    for (const report of [
      pages({ ...hidden, pages: null, landing: null, kinds: null, other: null }),
      sources({ ...hidden, referrers: null, refPages: null, groups: null }),
      bots({ ...hidden, files: null }),
      errors({ pathsHidden: true, topPaths: null }),
      performance({ pathsHidden: true, slowPaths: null }),
    ]) {
      const html = tab(report);
      expect([report.report, html.includes(minimal)]).toEqual([report.report, true]);
      expect(html).not.toContain('/guide/intro');
      expect(html).not.toContain('/llms.txt');
    }
    // The crawler table stays.
    expect(tab(bots({ ...hidden, files: null }))).toContain('GPTBot');
  });

  it('works without JavaScript: tab and range links keep the filters, the GET form keeps the tab', () => {
    const html = render({
      ...withReport(pages()),
      filters: { report: 'pages', range: '30d', host: 'docs.example.com', traffic: 'all' },
    });
    expect(html).toContain(
      'href="/projects/acme-web/analytics?report=errors&amp;range=30d&amp;host=docs.example.com&amp;traffic=all"',
    );
    expect(html).toContain('<input type="hidden" name="report" value="pages"/>');
    expect(html).toContain('<option value="docs.example.com" selected="">');
    // Errors have no host choice, so the form carries the host on.
    const errorsHtml = render({
      ...withReport(errors()),
      filters: { report: 'errors', range: '7d', host: 'docs.example.com', traffic: 'human' },
    });
    expect(errorsHtml).toContain('<input type="hidden" name="host" value="docs.example.com"/>');
    expect(errorsHtml).toContain('name="traffic"');
  });

  it('says a settings change did not finish and keeps the saved "on" checked', () => {
    const html = render(withReport(traffic({ enabled: false, settingPending: true })));
    expect(html).toContain('The last change to the analytics setting did not finish');
    expect(switchTag(html)).toContain('checked');
  });

  it('hides the switch from readers', () => {
    const html = render({
      ...base,
      project: { id: 'proj_1', role: 'reader', analyticsEnabled: true },
    });
    expect(html).not.toContain('action="?settings"');
  });
});

describe('analytics switch while the report read fails', () => {
  const unavailable = () => Response.json({ error: 'analytics unavailable' }, { status: 503 });

  it('lets an admin turn collection off while analytics answers 503', async () => {
    stubApi({ 'GET /projects': projectList('admin'), [`GET ${PROJECT_PATH}`]: unavailable });
    const props = await load('?report=deploys');
    expect(props.report).toBeNull();
    const html = render(props);
    expect(html).toContain('Analytics is unavailable right now.');
    expect(html).toContain('action="?settings"');
    expect(html).toContain('name="report" value="deploys"');
    expect(switchTag(html)).toContain('checked');
  });

  it('keeps the project and the switch when the read times out', async () => {
    stubApi({
      'GET /projects': projectList('owner', false),
      [`GET ${PROJECT_PATH}`]: () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      },
    });
    const props = await load();
    expect(props.project).toEqual({ id: 'proj_1', role: 'owner', analyticsEnabled: false });
    expect(props.notices).toEqual([
      { kind: 'error', text: 'Analytics is unavailable right now. Try again shortly.' },
    ]);
    const html = render(props);
    expect(html).toContain('action="?settings"');
    expect(switchTag(html)).not.toContain('checked');
  });

  it('still hides the switch from readers', async () => {
    stubApi({ 'GET /projects': projectList('reader'), [`GET ${PROJECT_PATH}`]: unavailable });
    const html = render(await load());
    expect(html).not.toContain('action="?settings"');
  });
});

describe('people tab', () => {
  type Role = NonNullable<Props['project']>['role'];
  const ownerProps = (report: InsightsReportBody, role: Role = 'owner'): Props => ({
    slug: 'acme-web',
    project: { id: 'proj_1', role, analyticsEnabled: true },
    filters: { report: 'people', range: '30d', host: 'docs.example.com', traffic: 'all' },
    report,
    freshness: null,
    notices: [],
  });

  it('sends neither a carried host nor traffic, and turns a carried 24h into 7d', async () => {
    const calls = stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: reports({ people: people({ range: '7d' }) }),
    });
    const props = await load('?report=people&range=24h&host=docs.example.com&traffic=all');
    const read = calls.find((call) => call.path === PROJECT_PATH);
    expect(Object.fromEntries(new URLSearchParams(read?.search))).toEqual({
      report: 'people',
      range: '7d',
    });
    // The links keep the host and traffic for the next tab.
    expect(props.filters).toEqual({
      report: 'people',
      range: '7d',
      host: 'docs.example.com',
      traffic: 'all',
    });
    expect(props.report?.report).toBe('people');
  });

  it('keeps 24h on the other tabs and offers no 24h link on the People tab', () => {
    expect(readFilters({ report: 'people', range: '24h' }).range).toBe('7d');
    expect(readFilters({ report: 'people', range: '90d' }).range).toBe('90d');
    expect(readFilters({ report: 'errors', range: '24h' }).range).toBe('24h');
    const html = render(ownerProps(people()));
    expect(html).not.toContain('range=24h');
    expect(html).toContain('range=90d');
    // People takes no host or traffic, so no filter form.
    expect(html).not.toContain('analytics-filter-form');
    expect(text(render(withTab(errors())))).toContain('>24h<');
  });

  it('shows the People switch to owners and admins only, checked from the report', () => {
    for (const role of ['owner', 'admin'] as const) {
      const html = render(ownerProps(people(), role));
      expect(html).toContain('action="?people"');
      expect(switchTag(html)).toContain('checked');
    }
    for (const role of ['collaborator', 'reader'] as const) {
      expect(render(ownerProps(people(), role))).not.toContain('action="?people"');
    }
    const off = people({ people: { enabled: false, startedAt: null }, active: null, series: [] });
    expect(switchTag(render(ownerProps(off)))).not.toContain('checked');
  });

  it('shows neither the page view notices nor their form on the People tab', () => {
    const html = text(render(ownerProps(people({ enabled: false, settingPending: true }))));
    expect(html).not.toContain('action="?settings"');
    expect(html).not.toContain('Record page views');
    expect(html).not.toContain('The last change to the analytics setting did not finish');
    expect(html).not.toContain('Page views are off for this project.');
    const off = text(render(ownerProps(people({ enabled: false }))));
    expect(off).not.toContain('Page views are off for this project.');
  });

  it('shows no switch when the People read fails', async () => {
    stubApi({
      'GET /projects': projectList('owner'),
      [`GET ${PROJECT_PATH}`]: () =>
        Response.json({ error: 'analytics unavailable' }, { status: 503 }),
    });
    const html = render(await load('?report=people'));
    expect(html).toContain('Analytics is unavailable right now.');
    expect(html).not.toContain('action="?settings"');
    expect(html).not.toContain('action="?people"');
  });

  it('draws actives, the trend, new people per week, weekly return and areas', () => {
    const html = text(render(ownerProps(people())));
    expect(html).toContain('On since Nov 20. Only people who sign in through Cloudflare Access');
    expect(html).toContain('Daily active');
    expect(html).toContain('1.2k');
    expect(html).toContain('Active people');
    expect(html).toContain('New people per week');
    expect(html).toContain('<caption>Weekly return</caption>');
    expect(html).toContain('&lt;5');
    expect(html).toContain('/settings/[id]');
    expect(html).toContain('3 areas with fewer than 5 people are hidden.');
    expect(html).toContain('Counts are exact.');
    expect(html).not.toContain('≈');
  });

  it('says a project without Project Zero Trust counts no one while People is on', () => {
    const hint = 'This project is not protected by Project Zero Trust, so no one signs in';
    const on = { enabled: true, startedAt: '2026-11-20T09:30:00Z' };
    const open = people({ people: { ...on, accessProtected: false }, active: null, series: [] });
    expect(text(render(ownerProps(open)))).toContain(hint);
    // Protected, or a platform that does not say: no hint.
    expect(
      text(render(ownerProps(people({ people: { ...on, accessProtected: true } })))),
    ).not.toContain(hint);
    expect(text(render(ownerProps(people())))).not.toContain(hint);
  });

  it('says People is off, not offered, has no counts, or waits for the daily update', () => {
    const off = people({ people: { enabled: false, startedAt: null }, active: null, series: [] });
    expect(text(render(ownerProps(off)))).toContain('People analytics is off for this project.');
    expect(text(render(ownerProps({ ...off, pathsHidden: true })))).toContain(
      'People analytics is not offered on this platform (minimal runtime logs).',
    );
    const empty = people({ active: null, series: [], areas: null, cohorts: [], newByWeek: [] });
    expect(text(render(ownerProps(empty)))).toContain(
      'No counts yet. They appear after the next hourly update.',
    );
    const hourly = people({ areas: null, cohorts: [], newByWeek: [] });
    const hourlyHtml = text(render(ownerProps(hourly)));
    expect(hourlyHtml).toContain('appear after 01:00 UTC on the day after People was turned on.');
    expect(hourlyHtml).not.toContain('Weekly return');
  });

  it('says days saved in part may miss people, not that they have no data', async () => {
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: reports({
        people: people({ gaps: [{ from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }] }),
      }),
    });
    const props = await load('?report=people&range=30d');
    expect(props.freshness).not.toContain('no data');
    expect(props.freshness).toContain('hourly · lists daily');
    expect(text(render(props))).toContain('1 day in this range may miss some people.');

    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: reports({
        people: people({ people: { enabled: false, startedAt: null }, generatedAt: null }),
      }),
    });
    expect((await load('?report=people')).freshness).toBeNull();
  });

  it('turns People on through its own route and comes back to the People tab', async () => {
    const path = `${PROJECT_PATH}/people`;
    const calls = stubApi({
      [`PUT ${path}`]: () =>
        Response.json({ projectId: 'proj_1', enabled: true, startedAt: '2026-12-08T12:00:00Z' }),
    });
    const response = await submit({ enabled: '1' }, DASHBOARD, 'people');
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      '/projects/acme-web/analytics?report=people&done=people-on',
    );
    expect(calls).toEqual([{ method: 'PUT', path, search: '', body: { enabled: true } }]);
  });

  it('turns People off, keeps the API reason, and refuses a cross-origin post', async () => {
    const path = `${PROJECT_PATH}/people`;
    stubApi({
      [`PUT ${path}`]: () =>
        Response.json({ projectId: 'proj_1', enabled: false, startedAt: null }),
    });
    const off = await submit({}, DASHBOARD, 'people');
    expect(off.headers.get('location')).toBe(
      '/projects/acme-web/analytics?report=people&done=people-off',
    );

    const message =
      'This platform keeps minimal runtime logs, so it does not offer People analytics.';
    stubApi({
      [`PUT ${path}`]: () =>
        Response.json({ error: 'people_analytics_unavailable', message }, { status: 409 }),
    });
    const refused = await submit({ enabled: '1' }, DASHBOARD, 'people');
    expect(await refused.json()).toEqual({ notice: { kind: 'error', text: message } });

    const calls = stubApi({});
    expect((await submit({ enabled: '1' }, 'https://evil.example', 'people')).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('shows the People done lines', async () => {
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: reports({ people: people() }),
    });
    expect((await load('?report=people&done=people-on')).notices).toEqual([
      { kind: 'ok', text: expect.stringContaining('People analytics is on.') },
    ]);
    expect((await load('?report=people&done=people-off')).notices).toEqual([
      { kind: 'ok', text: expect.stringContaining('deleted in the background') },
    ]);
  });
});

/** A non-People tab with the base props, for comparisons. */
function withTab(report: InsightsReportBody): Props {
  return {
    slug: 'acme-web',
    project: { id: 'proj_1', role: 'owner', analyticsEnabled: true },
    filters: { report: report.report, range: '7d', host: null, traffic: 'human' },
    report,
    freshness: null,
    notices: [],
  };
}
