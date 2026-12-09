import { Hono } from 'hono';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { readFilters } from '../../lib/analytics.ts';
import type { ProjectAnalyticsBody } from '../../lib/api.ts';
import { actions, formatAge, loader } from '../../pages/projects/[slug]/analytics.server.ts';
import type { Props } from '../../pages/projects/[slug]/analytics.server.ts';
import AnalyticsPage from '../../pages/projects/[slug]/analytics.tsx';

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

function analyticsBody(overrides: Partial<ProjectAnalyticsBody> = {}): ProjectAnalyticsBody {
  return {
    projectId: 'proj_1',
    range: '7d',
    from: '2026-11-29T12:00:00Z',
    to: '2026-12-06T12:00:00Z',
    bucketSeconds: 21_600,
    estimated: true,
    enabled: true,
    settingPending: false,
    pathsHidden: false,
    hosts: ['acme-web.void.app', 'acme.example.com'],
    filter: { host: null, path: null, traffic: 'human' },
    totals: { views: 120, humanViews: 100, botViews: 20, documentViews: 70, navViews: 50 },
    series: [
      { t: '2026-11-29T12:00:00Z', views: 70, botViews: 15 },
      { t: '2026-11-29T18:00:00Z', views: 50, botViews: 5 },
    ],
    bots: {
      labels: [{ key: 'GPTBot', name: 'GPTBot', category: 'ai', views: 20 }],
      series: [
        { t: '2026-11-29T12:00:00Z', human: 55, byLabel: { GPTBot: 15 } },
        { t: '2026-11-29T18:00:00Z', human: 45, byLabel: { GPTBot: 5 } },
      ],
    },
    topPages: [{ path: '/blog', views: 80 }],
    referrers: [{ host: '', views: 90 }],
    countries: [{ code: 'US', views: 100 }],
    devices: [{ device: 'desktop', views: 100 }],
    browsers: [{ browser: 'Chrome', views: 100 }],
    ...overrides,
  };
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

function submit(fields: Record<string, string>, origin = DASHBOARD) {
  const app = new Hono()
    .use(async (context, next) => {
      context.set('token' as never, 'session-token' as never);
      await next();
    })
    .post('/projects/:slug/analytics', async (context) => {
      const result = await actions.settings(context as never);
      if (result instanceof Response) {
        return result;
      }
      return context.json({ notice: context.get('analyticsNotice' as never) });
    });
  return app.request(
    `${DASHBOARD}/projects/acme-web/analytics?settings`,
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

describe('analytics loader', () => {
  it('drops an unknown range, traffic or host before calling the API', async () => {
    const calls = stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () => Response.json(analyticsBody()),
    });
    const props = await load('?range=1y&traffic=robots&host=evil.example%2F..%2Fme');
    expect(props.filters).toEqual({ range: '7d', host: null, traffic: 'human' });
    const read = calls.find((call) => call.path === PROJECT_PATH);
    expect(new URLSearchParams(read?.search).get('range')).toBe('7d');
    expect(new URLSearchParams(read?.search).get('traffic')).toBe('human');
    expect(new URLSearchParams(read?.search).has('host')).toBe(false);
    expect(props.analytics?.totals.views).toBe(120);
  });

  it('passes known filters through, with the host lowercased', async () => {
    const calls = stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () => Response.json(analyticsBody()),
    });
    await load('?range=30d&traffic=bots&host=ACME.example.com');
    const read = calls.find((call) => call.path === PROJECT_PATH);
    expect(Object.fromEntries(new URLSearchParams(read?.search))).toEqual({
      range: '30d',
      traffic: 'bots',
      host: 'acme.example.com',
    });
  });

  it('shows all hosts when the API does not know the host', async () => {
    const calls = stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: (url) =>
        url.searchParams.has('host')
          ? Response.json(
              { error: 'invalid host parameter', message: 'Use one of this project’s hosts.' },
              { status: 400 },
            )
          : Response.json(analyticsBody()),
    });
    const props = await load('?host=other.example.com');
    expect(calls.filter((call) => call.path === PROJECT_PATH)).toHaveLength(2);
    expect(props.filters.host).toBeNull();
    expect(props.analytics).not.toBeNull();
    expect(props.notices).toEqual([{ kind: 'error', text: expect.stringContaining('all hosts') }]);
  });

  it('says analytics is unavailable when the API answers 503', async () => {
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () =>
        Response.json({ error: 'analytics unavailable' }, { status: 503 }),
    });
    const props = await load();
    expect(props.analytics).toBeNull();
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
          { error: 'platform busy', message, retryAfterSeconds: 180 },
          { status: 503, headers: { 'Retry-After': '180' } },
        ),
    });
    const busy = await load();
    expect(busy.analytics).toBeNull();
    expect(busy.notices).toEqual([{ kind: 'error', text: message }]);

    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () => new Response('upstream down', { status: 503 }),
    });
    expect((await load()).notices).toEqual([
      { kind: 'error', text: 'Analytics is unavailable right now. Try again shortly.' },
    ]);
  });

  it('says how old the numbers are when the API serves its last copy', async () => {
    const cachedAt = new Date(Date.now() - 5 * 60_000 - 10_000).toISOString();
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () =>
        Response.json(
          analyticsBody({ stale: { cachedAt, reason: 'rate_limited', retryAfterSeconds: 120 } }),
        ),
    });
    const props = await load();
    expect(props.analytics?.totals.views).toBe(120);
    expect(props.notices).toEqual([
      {
        kind: 'info',
        text: 'Showing analytics from 5 minutes ago. The platform is busy, so fresh numbers will load in about 2 minutes.',
      },
    ]);
    const html = render(props);
    expect(html).toContain('<p class="security-notice" role="status">Showing analytics from');
  });

  it('shows the ?done= line after a settings change', async () => {
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () => Response.json(analyticsBody({ enabled: false })),
    });
    const props = await load('?done=off');
    expect(props.notices).toEqual([{ kind: 'ok', text: expect.stringContaining('off') }]);
  });

  it('ignores a ?done= value that is not one of its own keys', async () => {
    stubApi({
      'GET /projects': projectList(),
      [`GET ${PROJECT_PATH}`]: () => Response.json(analyticsBody()),
    });
    for (const done of ['constructor', '__proto__', 'toString', 'nope']) {
      const props = await load(`?done=${done}`);
      expect(props.notices).toEqual([]);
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
    expect(readFilters({ range: '24h', host: 'a.b', traffic: 'all' })).toEqual({
      range: '24h',
      host: 'a.b',
      traffic: 'all',
    });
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

  it('turns analytics off through the API, then redirects with ?done=', async () => {
    const path = `${PROJECT_PATH}/settings`;
    const calls = stubApi({
      [`PUT ${path}`]: () => Response.json({ projectId: 'proj_1', enabled: false }),
    });
    const response = await submit({});
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/projects/acme-web/analytics?done=off');
    expect(calls).toEqual([{ method: 'PUT', path, search: '', body: { enabled: false } }]);
  });

  it('turns analytics on and keeps the API reason when it refuses', async () => {
    const path = `${PROJECT_PATH}/settings`;
    stubApi({ [`PUT ${path}`]: () => Response.json({ projectId: 'proj_1', enabled: true }) });
    const on = await submit({ enabled: '1' });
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

describe('analytics page', () => {
  const base: Props = {
    slug: 'acme-web',
    project: { id: 'proj_1', role: 'owner', analyticsEnabled: true },
    filters: { range: '7d', host: null, traffic: 'human' },
    analytics: analyticsBody(),
    notices: [],
  };

  it('shows totals with ≈, the charts, top lists and the switch for an owner', () => {
    const html = render(base);
    expect(html).toContain('≈ 120');
    expect(html).toContain('role="img"');
    expect(html).toContain('/blog');
    expect(html).toContain('(direct or unknown)');
    expect(html).toContain('AI crawlers &amp; assistants');
    expect(html).toContain('action="?settings"');
    expect(html).toContain('aria-current="page"');
  });

  it('works without JavaScript: range links and a GET filter form', () => {
    const html = render(base);
    expect(html).toContain('href="/projects/acme-web/analytics?range=30d"');
    expect(html).toContain('<form class="analytics-filter-form" method="get">');
    expect(html).toContain('<option value="acme.example.com">');
  });

  it('says paths and referrers are not recorded in minimal mode', () => {
    const html = render({
      ...base,
      analytics: analyticsBody({ pathsHidden: true, topPages: null, referrers: null }),
    });
    const message = 'This platform does not record page paths or referrers.';
    expect(html.split(message)).toHaveLength(3);
    expect(html).not.toContain('/blog');
  });

  it('shows the empty state when there are no page views', () => {
    const empty = analyticsBody({
      totals: { views: 0, humanViews: 0, botViews: 0, documentViews: 0, navViews: 0 },
      series: [],
      bots: { labels: [], series: [] },
    });
    const html = render({ ...base, analytics: empty });
    expect(html).toContain('No page views in the last 7 days.');
    expect(html).not.toContain('role="img"');
  });

  it('says analytics is off and still shows the stored data', () => {
    const html = render({ ...base, analytics: analyticsBody({ enabled: false }) });
    expect(html).toContain('Analytics is off for this project.');
    expect(html).toContain('role="img"');
    expect(switchTag(html)).not.toContain('checked');
  });

  it('says a settings change did not finish and keeps the saved "on" checked', () => {
    const html = render({
      ...base,
      analytics: analyticsBody({ enabled: false, settingPending: true }),
    });
    expect(html).toContain('The last change to the analytics setting did not finish');
    expect(html).not.toContain('Analytics is off for this project.');
    expect(switchTag(html)).toContain('checked');
  });

  it('names the folded chart series apart from the API "Other bots" row', () => {
    const named = [
      ['GPTBot', 'ai', 100],
      ['ClaudeBot', 'ai', 90],
      ['Googlebot', 'search', 80],
      ['bingbot', 'search', 70],
      ['facebookexternalhit', 'social', 60],
      ['archive.org_bot', 'other', 50],
    ] as const;
    const labels = [
      ...named.map(([key, category, views]) => ({ key, name: key, category, views })),
      { key: 'other', name: 'Other bots', category: 'other' as const, views: 40 },
    ];
    const byLabel = Object.fromEntries(labels.map((label) => [label.key, label.views]));
    const html = render({
      ...base,
      analytics: analyticsBody({
        totals: { views: 990, humanViews: 500, botViews: 490, documentViews: 990, navViews: 0 },
        series: [{ t: '2026-11-29T12:00:00Z', views: 990, botViews: 490 }],
        bots: { labels, series: [{ t: '2026-11-29T12:00:00Z', human: 500, byLabel }] },
      }),
    });
    // The chart folds facebookexternalhit, archive.org_bot and the API row: 60 + 50 + 40.
    expect(html).toContain('More bots <span class="chart-legend-value">150</span>');
    // "Other bots" names only the API row in the list, and is not the group
    // line of the named bot in the `other` group.
    expect(html.split('Other bots')).toHaveLength(2);
    expect(html).toContain('archive.org_bot</span>');
  });

  it('hides the switch from readers', () => {
    const html = render({
      ...base,
      project: { id: 'proj_1', role: 'reader', analyticsEnabled: true },
    });
    expect(html).not.toContain('action="?settings"');
  });
});

describe('analytics switch while the analytics read fails', () => {
  const unavailable = () => Response.json({ error: 'analytics unavailable' }, { status: 503 });

  it('lets an admin turn collection off while analytics answers 503', async () => {
    stubApi({ 'GET /projects': projectList('admin'), [`GET ${PROJECT_PATH}`]: unavailable });
    const props = await load();
    expect(props.analytics).toBeNull();
    const html = render(props);
    expect(html).toContain('Analytics is unavailable right now.');
    expect(html).toContain('action="?settings"');
    expect(html).toContain('name="projectId" value="proj_1"');
    expect(switchTag(html)).toContain('checked');

    const path = `${PROJECT_PATH}/settings`;
    const calls = stubApi({
      [`PUT ${path}`]: () => Response.json({ projectId: 'proj_1', enabled: false }),
    });
    const response = await submit({});
    expect(response.status).toBe(303);
    expect(calls).toEqual([{ method: 'PUT', path, search: '', body: { enabled: false } }]);
  });

  it('keeps the project and the switch when the analytics read times out', async () => {
    stubApi({
      'GET /projects': projectList('owner'),
      [`GET ${PROJECT_PATH}`]: () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      },
    });
    const props = await load();
    expect(props.project).toEqual({ id: 'proj_1', role: 'owner', analyticsEnabled: true });
    expect(props.analytics).toBeNull();
    expect(props.notices).toEqual([
      { kind: 'error', text: 'Analytics is unavailable right now. Try again shortly.' },
    ]);
    const html = render(props);
    expect(html).toContain('action="?settings"');
    expect(switchTag(html)).toContain('checked');
  });

  it('shows the saved "off" from the project list', async () => {
    stubApi({ 'GET /projects': projectList('owner', false), [`GET ${PROJECT_PATH}`]: unavailable });
    const html = render(await load());
    expect(html).toContain('action="?settings"');
    expect(switchTag(html)).not.toContain('checked');
  });

  it('still hides the switch from readers', async () => {
    stubApi({ 'GET /projects': projectList('reader'), [`GET ${PROJECT_PATH}`]: unavailable });
    const html = render(await load());
    expect(html).not.toContain('action="?settings"');
  });
});
