import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type {
  BotsReportBody,
  ErrorsReportBody,
  InsightsMeta,
  ProjectAnalyticsBody,
  InsightsReportBody,
  ProjectAnalyticsBreakdownBody,
} from '../../src/cli/analytics-api-types.ts';
import { reportLines } from '../../src/cli/analytics-reports.ts';
import { analyticsLines, breakdownLines, formatAge, sparkline } from '../../src/cli/analytics.ts';
import type { ProjectAnalyticsArgs } from '../../src/cli/project-args.ts';
import { runProjectCommand } from '../../src/cli/project-cmd.ts';
import { captureOutput, linkedProject } from '../helpers/cli-command.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

type TrafficReportBody = Extract<InsightsReportBody, { report: 'traffic' }>;

function fixture(overrides: Partial<ProjectAnalyticsBody> = {}): ProjectAnalyticsBody {
  return {
    projectId: 'project_1',
    range: '7d',
    from: '2026-11-29T12:00:00Z',
    to: '2026-12-06T12:00:00Z',
    bucketSeconds: 21_600,
    estimated: true,
    enabled: true,
    pathsHidden: false,
    hosts: ['shop.void.app', 'shop.example.com'],
    filter: { host: null, path: null, traffic: 'human' },
    totals: {
      views: 12_340,
      humanViews: 10_120,
      botViews: 2220,
      documentViews: 7400,
      navViews: 4940,
    },
    series: [0, 410, 820, 1640, 3280, 2460].map((views, index) => ({
      t: `2026-11-29T${String(12 + index).padStart(2, '0')}:00:00Z`,
      views,
      botViews: Math.round(views / 6),
    })),
    bots: {
      labels: [
        { key: 'GPTBot', name: 'GPTBot', category: 'ai', views: 900 },
        { key: 'Googlebot', name: 'Googlebot', category: 'search', views: 700 },
        { key: 'other', name: 'Other bots', category: 'other', views: 320 },
      ],
      series: [],
    },
    topPages: [
      { path: '/', views: 4210 },
      { path: '/blog/hello', views: 1904 },
    ],
    referrers: [
      { host: '', views: 6001 },
      { host: 'news.ycombinator.com', views: 812 },
    ],
    countries: [
      { code: 'US', views: 5120 },
      { code: 'DE', views: 2010 },
    ],
    devices: [
      { device: 'desktop', views: 7010 },
      { device: 'mobile', views: 2950 },
    ],
    browsers: [
      { browser: 'Chrome', views: 6120 },
      { browser: 'Safari', views: 2440 },
    ],
    ...overrides,
  };
}

function render(body: ProjectAnalyticsBody, columns = 120): Array<string> {
  return analyticsLines(body, { columns }).map((line) => stripVTControlCharacters(line));
}

describe('analytics output', () => {
  it('prints totals, a trend line, three tables side by side, and the breakdown lines', () => {
    const lines = render(fixture());
    expect(lines[0]).toBe('Views (7d, all hosts)  ≈12,340   human 10,120   AI & bots 2,220');
    expect(lines.slice(1)).toEqual([
      '▁▂▃▅█▇',
      'Top pages    Views   Referrers             Views   Countries  Views',
      '/            4,210   (direct)              6,001   US         5,120',
      '/blog/hello  1,904   news.ycombinator.com    812   DE         2,010',
      'Devices: desktop 7,010 · mobile 2,950',
      'Browsers: Chrome 6,120 · Safari 2,440',
      'AI & bots: GPTBot 900 · Googlebot 700 · other 320',
    ]);
  });

  it('names the host and path filters and what the lists count', () => {
    const lines = render(
      fixture({ filter: { host: 'shop.example.com', path: '/blog', traffic: 'bots' } }),
    );
    expect(lines[0]).toBe(
      'Views (7d, shop.example.com, /blog)  ≈12,340   human 10,120   AI & bots 2,220',
    );
    expect(lines).toContain('The lists below count AI & bots only.');
  });

  it('strips terminal escape codes from every visitor-controlled string', () => {
    const lines = analyticsLines(
      fixture({
        topPages: [{ path: '/\u001b[2J\u001b[31mred\u001b[0m', views: 3 }],
        referrers: [{ host: 'evil.test\u0007\u001b]0;title\u0007', views: 2 }],
        countries: [{ code: 'U\u001bS', views: 1 }],
        devices: [{ device: 'desk\u001b[1mtop', views: 1 }],
        browsers: [{ browser: 'Chr\rome', views: 1 }],
        bots: {
          labels: [{ key: 'Bad', name: 'Bad\u001b[5mBot', category: 'other', views: 1 }],
          series: [],
        },
        filter: { host: 'shop.example.com\u001b[0m', path: null, traffic: 'human' },
      }),
      { columns: 120 },
    ).join('\n');
    const visitorText = output(lines);
    expect(visitorText).not.toContain('\u001b');
    expect(visitorText).not.toContain('\u0007');
    expect(visitorText).not.toContain('\r');
    expect(visitorText).toContain('/red');
    expect(visitorText).toContain('Bot');
  });

  it('stacks the tables and cuts long paths on a narrow terminal', () => {
    const longPath = `/docs/${'very-long-segment/'.repeat(6)}end`;
    const lines = render(fixture({ topPages: [{ path: longPath, views: 7 }] }), 40);
    expect(lines.slice(2)).toEqual([
      'Top pages                          Views',
      '/docs/very-long-segment/very-lon…      7',
      '',
      'Referrers             Views',
      '(direct)              6,001',
      'news.ycombinator.com    812',
      '',
      'Countries  Views',
      'US         5,120',
      'DE         2,010',
      'Devices: desktop 7,010 · mobile 2,950',
      'Browsers: Chrome 6,120 · Safari 2,440',
      'AI & bots: GPTBot 900 · Googlebot 700',
      '           other 320',
    ]);
  });

  it('counts wide characters as two columns when it cuts a path', () => {
    const lines = render(fixture({ topPages: [{ path: `/${'文'.repeat(40)}`, views: 9 }] }), 30);
    const cut = lines.find((line) => line.startsWith('/文'));
    const label = cut?.slice(0, cut.indexOf('…') + 1) ?? '';
    // A 23-column label holds "/", 10 wide characters and "…"; an 11th would leave no room for "…".
    expect(label).toBe(`/${'文'.repeat(10)}…`);
  });

  it('shows only countries in minimal mode, with a note', () => {
    const lines = render(fixture({ pathsHidden: true, topPages: null, referrers: null }));
    expect(lines[0]).toBe('This platform does not record page paths or referrers.');
    expect(lines.join('\n')).not.toContain('Top pages');
    expect(lines.join('\n')).not.toContain('Referrers');
    expect(lines).toContain('US         5,120');
  });

  it('says when analytics is off and when there are no views', () => {
    const lines = render(
      fixture({
        enabled: false,
        totals: { views: 0, humanViews: 0, botViews: 0, documentViews: 0, navViews: 0 },
        range: '24h',
      }),
    );
    expect(lines[0]).toContain('Analytics is off for this project. Older page views still show.');
    expect(lines.at(-1)).toBe('No page views in the last 24 hours.');
  });

  it('says when the last setting change did not finish', () => {
    const lines = render(fixture({ enabled: false, settingPending: true }));
    expect(lines[0]).toContain('The last change to the analytics setting did not finish');
    expect(lines.join('\n')).not.toContain('Analytics is off for this project.');
  });

  it('says how old the numbers are when the platform served its last copy', () => {
    const stale = {
      cachedAt: '2026-12-07T11:57:30Z',
      reason: 'rate_limited' as const,
      retryAfterSeconds: 240,
    };
    const lines = analyticsLines(fixture({ stale }), {
      columns: 120,
      now: new Date('2026-12-07T12:00:00Z'),
    }).map((line) => stripVTControlCharacters(line));
    expect(lines[0]).toBe(
      'Showing data from 2 minutes ago because the platform is busy. Run again in about 4 minutes for fresh numbers.',
    );
    expect(lines[1]).toContain('Views (7d, all hosts)');
    expect(render(fixture())[0]).toContain('Views (7d, all hosts)');
  });

  it.each([
    ['2026-12-07T11:59:30Z', 'less than a minute ago'],
    ['2026-12-07T11:59:00Z', '1 minute ago'],
    ['2026-12-07T11:01:00Z', '59 minutes ago'],
    ['2026-12-07T11:00:00Z', '1 hour ago'],
    ['2026-12-06T13:00:00Z', '23 hours ago'],
    ['not a date', 'less than a minute ago'],
  ])('reads a copy saved at %s as %s', (cachedAt, text) => {
    expect(formatAge(cachedAt, Date.parse('2026-12-07T12:00:00Z'))).toBe(text);
  });

  it('marks empty lists and folds a long series into the terminal width', () => {
    const lines = render(fixture({ referrers: [], bots: { labels: [], series: [] } }));
    expect(lines[3]).toBe('/            4,210   (none)             US         5,120');
    expect(lines.at(-1)).toBe('AI & bots: none');
    const ninety = Array.from({ length: 90 }, (_, index) => index);
    expect(sparkline(ninety, 30)).toHaveLength(30);
    expect(sparkline([0, 0, 0], 10)).toBe('▁▁▁');
    expect(sparkline([0, 1, 100], 10)).toBe('▁▂█');
  });
});

const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function breakdown(
  overrides: Partial<ProjectAnalyticsBreakdownBody> = {},
): ProjectAnalyticsBreakdownBody {
  return {
    projectId: 'project_1',
    range: '7d',
    from: '2026-11-29T12:00:00Z',
    to: '2026-12-06T12:00:00Z',
    by: ['path', 'userAgent'],
    limit: 100,
    estimated: true,
    enabled: true,
    settingPending: false,
    pathsHidden: false,
    hosts: ['oxc.rs'],
    filter: { host: 'oxc.rs', path: null, traffic: 'human' },
    rows: [
      { path: '/docs/guide', userAgent: CHROME, views: 4210 },
      { path: '/', userAgent: 'curl/8.7.1', views: 1904 },
      { path: '/blog', userAgent: '', views: 12 },
    ],
    ...overrides,
  };
}

function renderBreakdown(body: ProjectAnalyticsBreakdownBody, columns = 120): Array<string> {
  return breakdownLines(body, { columns }).map((line) => stripVTControlCharacters(line));
}

describe('analytics --by output', () => {
  it('prints views, path and user agent, and labels user agents recorded before they were stored', () => {
    expect(renderBreakdown(breakdown(), 100)).toEqual([
      'Views by path and user agent (7d, oxc.rs)',
      ' Views  Path         User agent',
      '≈4,210  /docs/guide  Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, lik…',
      '≈1,904  /            curl/8.7.1',
      '   ≈12  /blog        (not recorded)',
      '(not recorded): no user agent was stored, as for views from before the platform kept them.',
    ]);
  });

  it('gives a path table the whole width, and cuts what does not fit', () => {
    const long = `/${'a'.repeat(60)}`;
    const lines = renderBreakdown(
      breakdown({
        by: ['path'],
        estimated: false,
        rows: [
          { path: long, views: 9 },
          { path: '/', views: 3 },
        ],
      }),
      40,
    );
    expect(lines).toEqual([
      'Views by path (7d, oxc.rs)',
      'Views  Path',
      `    9  /${'a'.repeat(31)}…`,
      '    3  /',
    ]);
  });

  it('prints a user agent table with the traffic note and says when --limit cut it', () => {
    const lines = renderBreakdown(
      breakdown({
        by: ['userAgent'],
        limit: 2,
        filter: { host: null, path: '/docs', traffic: 'all' },
        rows: [
          { userAgent: CHROME, views: 10 },
          { userAgent: 'GPTBot/1.2', views: 4 },
        ],
      }),
      140,
    );
    expect(lines).toEqual([
      'Views by user agent (7d, all hosts, /docs)',
      'The table below counts humans and AI & bots.',
      'Views  User agent',
      `  ≈10  ${CHROME}`,
      '   ≈4  GPTBot/1.2',
      'Showing the top 2. Use --limit to change it.',
    ]);
  });

  it('says when the platform left rows out to keep the response small', () => {
    const lines = renderBreakdown(
      breakdown({
        by: ['path'],
        limit: 1000,
        truncated: true,
        rows: [
          { path: '/a', views: 5 },
          { path: '/b', views: 2 },
        ],
      }),
    );
    expect(lines.slice(-1)).toEqual([
      'Showing the top 2: more rows did not fit in one response. Use --path or --host to narrow it.',
    ]);
  });

  it('drops terminal control sequences a visitor put in a path or user agent', () => {
    const lines = breakdownLines(
      breakdown({ rows: [{ path: '/x\u001b]0;pwned\u0007', userAgent: 'a\u001b[2Jb', views: 1 }] }),
      { columns: 120 },
    );
    expect(lines.join('\n')).not.toContain('\u001b]0');
    expect(lines.join('\n')).not.toContain('\u001b[2J');
  });

  it('explains minimal runtime logs, an empty range and a busy platform', () => {
    expect(renderBreakdown(breakdown({ pathsHidden: true, rows: null }))).toEqual([
      'This platform does not record page paths or user agents.',
      'Views by path and user agent (7d, oxc.rs)',
    ]);
    expect(renderBreakdown(breakdown({ rows: [] }))).toEqual([
      'Views by path and user agent (7d, oxc.rs)',
      'No page views in the last 7 days.',
    ]);
    const stale = breakdownLines(
      breakdown({
        rows: [],
        stale: { cachedAt: '2026-12-07T11:57:30Z', reason: 'rate_limited', retryAfterSeconds: 240 },
      }),
      { columns: 120, now: new Date('2026-12-07T12:00:00Z') },
    ).map((line) => stripVTControlCharacters(line));
    expect(stale[0]).toBe(
      'Showing data from 2 minutes ago because the platform is busy. Run again in about 4 minutes for fresh numbers.',
    );
  });
});

/** The rendered lines without the dim/color codes the CLI adds itself. */
function output(lines: string): string {
  return lines
    .split('\n')
    .map((line) => line.replaceAll('\u001b[2m', '').replaceAll('\u001b[22m', ''))
    .join('\n');
}

describe('void project analytics', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const show: ProjectAnalyticsArgs = {
    subcommand: 'analytics',
    action: 'show',
    projectSlug: '',
    range: '30d',
    host: 'shop.example.com',
    path: '/blog',
    traffic: 'bots',
    by: [],
    limit: 100,
    report: null,
    json: true,
  };

  it('prints the raw API body with --json and sends every filter', async () => {
    const root = await linkedProject({ slug: 'shop' });
    const body = fixture();
    const fetchMock = vi.fn(async (_input: unknown) => Response.json(body));
    vi.stubGlobal('fetch', withPlatformDiscovery(fetchMock));
    const captured = captureOutput();
    await runProjectCommand(root, show);
    captured.restore();

    expect(JSON.parse(captured.output())).toEqual(body);
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/projects/project_1/analytics');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      range: '30d',
      traffic: 'bots',
      host: 'shop.example.com',
      path: '/blog',
    });
  });

  it('reads --by from the breakdown route with every filter and the limit', async () => {
    const root = await linkedProject({ slug: 'shop' });
    const body = breakdown();
    const fetchMock = vi.fn(async (_input: unknown) => Response.json(body));
    vi.stubGlobal('fetch', withPlatformDiscovery(fetchMock));
    const captured = captureOutput();
    await runProjectCommand(root, { ...show, by: ['path', 'userAgent'], limit: 25 });
    captured.restore();

    expect(JSON.parse(captured.output())).toEqual(body);
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/projects/project_1/analytics/breakdown');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      by: 'path,userAgent',
      range: '30d',
      traffic: 'bots',
      limit: '25',
      host: 'shop.example.com',
      path: '/blog',
    });
  });

  it('prints the --by table', async () => {
    const root = await linkedProject({ slug: 'shop' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(vi.fn(async () => Response.json(breakdown({ by: ['userAgent'] })))),
    );
    const captured = captureOutput();
    await runProjectCommand(root, { ...show, by: ['userAgent'], json: false });
    captured.restore();
    const text = stripVTControlCharacters(captured.output());
    expect(text).toContain('Views by user agent (7d, oxc.rs)');
    expect(text).toContain('≈1,904  curl/8.7.1');
  });

  it('prints the path and user agent table, labelling an empty user agent', async () => {
    const root = await linkedProject({ slug: 'shop' });
    vi.stubGlobal('fetch', withPlatformDiscovery(vi.fn(async () => Response.json(breakdown()))));
    const captured = captureOutput();
    await runProjectCommand(root, { ...show, by: ['path', 'userAgent'], json: false });
    captured.restore();
    const lines = stripVTControlCharacters(captured.output()).split('\n');
    expect(lines).toContain('Views by path and user agent (7d, oxc.rs)');
    expect(lines.find((line) => line.includes('/docs/guide'))).toContain('≈4,210');
    expect(lines.find((line) => line.includes('/blog'))).toContain('(not recorded)');
  });

  it('prints no table when the platform keeps no paths or user agents', async () => {
    const root = await linkedProject({ slug: 'shop' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(
        vi.fn(async () =>
          Response.json(breakdown({ by: ['userAgent'], pathsHidden: true, rows: null })),
        ),
      ),
    );
    const captured = captureOutput();
    await runProjectCommand(root, { ...show, by: ['userAgent'], json: false });
    captured.restore();
    const text = stripVTControlCharacters(captured.output());
    expect(text).toContain('This platform does not record page paths or user agents.');
    expect(text).not.toContain('User agent');
  });

  it('asks for a platform upgrade when the platform has analytics but no breakdown', async () => {
    const root = await linkedProject({ slug: 'shop' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(vi.fn(async () => new Response('404 Not Found', { status: 404 }))),
    );
    await expect(runProjectCommand(root, { ...show, by: ['path'], json: false })).rejects.toThrow(
      'This Void platform does not support --by yet.',
    );
  });

  it('uses the platform message for a refused --by request', async () => {
    const root = await linkedProject({ slug: 'shop' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(
        vi.fn(async () =>
          Response.json(
            {
              error: 'invalid host parameter',
              message: "Use one of this project's hosts: oxc.rs.",
            },
            { status: 400 },
          ),
        ),
      ),
    );
    await expect(runProjectCommand(root, { ...show, by: ['path'], json: false })).rejects.toThrow(
      "Use one of this project's hosts: oxc.rs.",
    );
  });

  it.each([
    ['off', false, 'Analytics is off for shop. Old data stays about 90 days.'],
    ['on', true, 'Analytics is on for shop. New page views show up within a couple of minutes.'],
  ] as const)('turns analytics %s', async (action, enabled, message) => {
    const root = await linkedProject({ slug: 'shop' });
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      Response.json({ projectId: 'project_1', enabled }),
    );
    vi.stubGlobal('fetch', withPlatformDiscovery(fetchMock));
    const captured = captureOutput();
    await runProjectCommand(root, {
      subcommand: 'analytics',
      action,
      projectSlug: '',
      json: false,
    });
    captured.restore();

    const [input, init] = fetchMock.mock.calls[0] ?? [];
    expect(new URL(String(input)).pathname).toBe('/projects/project_1/analytics/settings');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ enabled });
    expect(stripVTControlCharacters(captured.output())).toContain(message);
  });

  it('asks for a platform upgrade when the platform has no analytics route', async () => {
    const root = await linkedProject({ slug: 'shop' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(vi.fn(async () => new Response('404 Not Found', { status: 404 }))),
    );
    await expect(runProjectCommand(root, { ...show, json: false })).rejects.toThrow(
      'This Void platform does not support visit analytics yet.',
    );
  });

  it('says when analytics is unavailable', async () => {
    const root = await linkedProject({ slug: 'shop' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(
        vi.fn(async () => Response.json({ error: 'analytics unavailable' }, { status: 503 })),
      ),
    );
    await expect(runProjectCommand(root, { ...show, json: false })).rejects.toThrow(
      'Analytics is unavailable right now. Try again in a minute.',
    );
  });

  it('keeps the stale field with --json', async () => {
    const root = await linkedProject({ slug: 'shop' });
    const body = fixture({
      stale: { cachedAt: '2026-12-07T11:57:30Z', reason: 'rate_limited', retryAfterSeconds: 240 },
    });
    vi.stubGlobal('fetch', withPlatformDiscovery(vi.fn(async () => Response.json(body))));
    const captured = captureOutput();
    await runProjectCommand(root, show);
    captured.restore();
    expect(JSON.parse(captured.output())).toEqual(body);
  });

  it.each([
    [180, 'project: Analytics is busy right now. Try again in about 3 minutes.'],
    [45, 'project: Analytics is busy right now. Try again in about a minute.'],
  ])('says when the platform is busy (%is)', async (retryAfterSeconds, message) => {
    const root = await linkedProject({ slug: 'shop' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(
        vi.fn(async () =>
          Response.json(
            {
              error: 'platform busy',
              message: 'The platform is busy right now. Try again in about N minutes.',
              retryAfterSeconds,
            },
            { status: 503, headers: { 'Retry-After': String(retryAfterSeconds) } },
          ),
        ),
      ),
    );
    await expect(runProjectCommand(root, { ...show, json: false })).rejects.toThrow(message);
  });

  it('uses the platform message for a refused filter', async () => {
    const root = await linkedProject({ slug: 'shop' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(
        vi.fn(async () =>
          Response.json(
            {
              error: 'invalid host parameter',
              message: "Use one of this project's hosts: shop.void.app.",
            },
            { status: 400 },
          ),
        ),
      ),
    );
    await expect(runProjectCommand(root, { ...show, json: false })).rejects.toThrow(
      "Use one of this project's hosts: shop.void.app.",
    );
  });

  it('does not call a Void platform for a direct Cloudflare project', async () => {
    const root = await linkedProject({ slug: 'shop' });
    await writeFile(
      join(root, '.void', 'project.json'),
      JSON.stringify({ platform: 'cloudflare' }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(runProjectCommand(root, { ...show, range: '90d' })).rejects.toThrow(
      'not available for direct Cloudflare deploys: Cloudflare keeps 31 days of zone analytics.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

const NOW = new Date('2026-12-14T10:07:30Z');

const META: InsightsMeta = {
  generatedAt: '2026-12-14T10:03:10Z',
  dataThrough: '2026-12-14T10:05:00Z',
  tier: '5m',
  estimated: true,
  gaps: [],
  nextUpdateAt: '2026-12-14T10:12:00Z',
  lists: {
    tier: '1h',
    dataThrough: '2026-12-14T10:00:00Z',
    nextUpdateAt: '2026-12-14T11:02:00Z',
    complete: true,
    provisional: false,
  },
};

function reportBase(report: string) {
  return {
    ...META,
    projectId: 'project_1',
    report,
    range: '24h' as const,
    from: '2026-12-13T11:00:00Z',
    to: '2026-12-14T10:07:30Z',
    bucketSeconds: 3600,
    enabled: true,
    settingPending: false,
    pathsHidden: false,
    hosts: ['shop.void.app'],
    filter: { host: null, path: null, traffic: 'human' as const },
  };
}

function errorsReport(overrides: Partial<ErrorsReportBody> = {}): ErrorsReportBody {
  return {
    ...reportBase('errors'),
    report: 'errors',
    totalsAllTraffic: true,
    totals: { requests: 160, s4xx: 6, s404: 4, s5xx: 2, botS4xx: 3, platformFailures: 0 },
    rate5xx: 2 / 160,
    rate4xxExcl404: 2 / 160,
    count404: 4,
    bot4xxShare: 0.5,
    series: [],
    topPaths: {
      s5xx: [{ path: '/api/x', type: 'api', status: '500', requests: 30, lastSeen: null }],
      s404: [],
    },
    ...overrides,
  };
}

/** Lines without color codes. */
function plain(lines: Array<string>): Array<string> {
  return lines.map((line) => stripVTControlCharacters(line));
}

describe('Insights output', () => {
  it('adds an updated line to the overview from the rollups', () => {
    const lines = plain(analyticsLines(fixture(META), { columns: 120, now: NOW }));
    expect(lines[0]).toBe('Updated 4 min ago · refreshes every 5 min · lists every hour');
    expect(lines[1]).toBe('Views (7d, all hosts)  ≈12,340   human 10,120   AI & bots 2,220');
  });

  it('says when the first update comes, the oldest data and missing spans', () => {
    const body = fixture({
      ...META,
      generatedAt: null,
      lists: undefined,
      since: '2026-12-10T00:00:00Z',
      gaps: [{ from: '2026-12-13T06:00:00Z', to: '2026-12-13T07:00:00Z' }],
    });
    const lines = plain(analyticsLines(body, { columns: 120, now: NOW }));
    expect(lines[0]).toBe(
      'Not updated yet; first update by 10:12 UTC · refreshes every 5 min · data since 2026-12-10 · 1 span has no data',
    );
  });

  it('prints an errors report with the 404 hint and failing paths', () => {
    const lines = plain(reportLines(errorsReport(), { columns: 100, now: NOW }));
    expect(lines.slice(0, 4)).toEqual([
      'Errors (24h, all hosts)',
      'Updated 4 min ago · refreshes every 5 min · lists every hour',
      '5xx 1.3%   4xx without 404 1.3%   404 ≈4   Requests ≈160',
      '404s are mostly bots and scanners: 50% of 4xx answers went to bots.',
    ]);
    expect(lines.slice(5, 9)).toEqual([
      'Failing path (5xx)  Status  Requests',
      '/api/x              500           30',
      '',
      'Not found (404): none',
    ]);
  });

  it('marks traffic counts with ≈ only when the body holds an estimate', () => {
    const traffic = (estimated: boolean): TrafficReportBody => ({
      ...reportBase('traffic'),
      estimated,
      report: 'traffic',
      requestsWholeProject: false,
      viewsHidden: false,
      totals: {
        requests: 160,
        bytes: 0,
        views: 45,
        visits: 12,
        apiRequests: 7,
        botShare: 0.25,
        cachedShare: 0.5,
        change: { requests: null, bytes: null, views: null, visits: null },
      },
      series: [],
    });
    const totals = (estimated: boolean) =>
      plain(reportLines(traffic(estimated), { columns: 120, now: NOW })).slice(2, 4);

    expect(totals(false)).toEqual([
      'Requests 160   Bandwidth 0 B   API 7',
      'Views 45   Visits 12   Bot share 25%   Served from cache or storage 50%',
    ]);
    expect(totals(true)[0]).toBe('Requests ≈160   Bandwidth 0 B   API ≈7');
  });

  it('names the slow path table for what it holds: the slowest of the busiest paths', () => {
    const body: Extract<InsightsReportBody, { report: 'performance' }> = {
      ...reportBase('performance'),
      report: 'performance',
      byType: [{ type: 'ssr', requests: 500, p50: 42, p95: 380 }],
      slowPaths: [{ path: '/search', type: 'ssr', requests: 40, p95: 1800 }],
    };
    const lines = plain(reportLines(body, { columns: 100, now: NOW }));
    expect(lines.find((line) => line.startsWith('Slowest'))).toBe(
      'Slowest of the busiest paths  Type  Requests     p95',
    );
  });

  it('strips terminal escape codes from every report cell', () => {
    const bots: BotsReportBody = {
      ...reportBase('bots'),
      report: 'bots',
      hidden: null,
      crawlers: [
        {
          label: 'Evil\u001b[2JBot',
          group: 'ai\u0007',
          requests: 3,
          views: 1,
          bytes: 10,
          lastSeen: null,
          status: { s2xx: 3, s3xx: 0, s4xx: 0, s5xx: 0 },
          classes: { page: 3 },
        },
      ],
      groups: [],
      series: [],
      files: [
        {
          host: 'docs.example.com',
          label: 'Bad\rBot',
          path: '/\u001b]0;title\u0007docs',
          class: 'page',
          statusClass: '2xx',
          requests: 3,
          views: 1,
          bytes: 10,
          lastSeen: null,
        },
      ],
      cards: { llms: { requests: 0 }, robots: { requests: 0 } },
    };
    const text = reportLines(bots, { columns: 100, now: NOW }).join('\n');
    // Only the renderer's own color codes may remain; injected ones are gone.
    expect(text).not.toContain('\u001b[2J');
    expect(text).not.toContain('\u001b]');
    expect(text).not.toContain('\u0007');
    expect(text).not.toContain('\r');
    const visible = stripVTControlCharacters(text);
    expect(visible).toContain('EvilBot');
    expect(visible).toContain('Bots & AI (by user agent) (24h, all hosts)');
  });

  it('says which traffic the failing paths count and that the rates count every request', () => {
    const note = (body: ErrorsReportBody) =>
      plain(reportLines(body, { columns: 100, now: NOW })).filter((line) =>
        line.startsWith('The paths count'),
      );
    expect(note(errorsReport())).toEqual([
      'The paths count humans only; the rates above count every request.',
    ]);
    const bots = errorsReport({ filter: { host: null, traffic: 'bots' } });
    expect(note(bots)).toEqual([
      'The paths count AI & bots only; the rates above count every request.',
    ]);
    const all = errorsReport({
      totalsAllTraffic: false,
      filter: { host: null, traffic: 'all' },
    });
    expect(note(all)).toEqual([]);
  });

  it('shows a request path that was never recorded as (not recorded), not as /', () => {
    // Rows from before platform 1.15.0 carry no request path, so a 30d or 90d list can
    // hold one row with path '' for all of them.
    const errors = plain(
      reportLines(
        errorsReport({
          topPaths: {
            s5xx: [{ path: '', type: 'ssr', status: '500', requests: 900, lastSeen: null }],
            s404: [{ path: '', type: 'static', status: '404', requests: 70, lastSeen: null }],
          },
        }),
        { columns: 100, now: NOW },
      ),
    );
    expect(errors.slice(5, 10)).toEqual([
      'Failing path (5xx)  Status  Requests',
      '(not recorded)      500          900',
      '',
      'Not found (404)  Status  Requests',
      '(not recorded)   404           70',
    ]);

    const performance: Extract<InsightsReportBody, { report: 'performance' }> = {
      ...reportBase('performance'),
      report: 'performance',
      byType: [{ type: 'ssr', requests: 500, p50: 42, p95: 380 }],
      slowPaths: [{ path: '', type: 'ssr', requests: 400, p95: 2400 }],
    };
    const slow = plain(reportLines(performance, { columns: 100, now: NOW }));
    const header = slow.findIndex((line) => line.startsWith('Slowest'));
    expect(slow[header + 1]).toBe('(not recorded)                ssr        400  ≈2.4 s');

    const bots: BotsReportBody = {
      ...reportBase('bots'),
      report: 'bots',
      hidden: null,
      crawlers: [
        {
          label: 'GPTBot',
          group: 'ai',
          requests: 12,
          views: 12,
          bytes: 0,
          lastSeen: null,
          status: { s2xx: 12, s3xx: 0, s4xx: 0, s5xx: 0 },
          classes: { old: 12 },
        },
      ],
      groups: [],
      series: [],
      files: [
        {
          host: '',
          label: 'GPTBot',
          path: '',
          class: 'old',
          statusClass: '2xx',
          requests: 12,
          views: 12,
          bytes: 0,
          lastSeen: null,
        },
      ],
      cards: { llms: { requests: 0 }, robots: { requests: 0 } },
    };
    const files = plain(reportLines(bots, { columns: 100, now: NOW }));
    const filesHeader = files.findIndex((line) => line.startsWith('File agents read'));
    expect(files[filesHeader + 1]).toBe('(not recorded)    GPTBot  2xx           12');
  });

  it('hides path tables in minimal mode', () => {
    const hidden = errorsReport({ pathsHidden: true, topPaths: null });
    const lines = plain(reportLines(hidden, { columns: 100, now: NOW }));
    expect(lines).toContain('This platform does not record request paths.');
    expect(lines.join('\n')).not.toContain('Failing path');
  });
});

describe('void project analytics --report', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const args: ProjectAnalyticsArgs = {
    subcommand: 'analytics',
    action: 'show',
    projectSlug: '',
    range: '24h',
    host: 'docs.example.com',
    path: '',
    traffic: 'all',
    by: [],
    limit: 100,
    report: 'errors',
    json: false,
  };

  it('reads one report with the range, host and traffic filters', async () => {
    const root = await linkedProject({ slug: 'shop' });
    const fetchMock = vi.fn(async (_input: unknown) => Response.json(errorsReport()));
    vi.stubGlobal('fetch', withPlatformDiscovery(fetchMock));
    const captured = captureOutput();
    await runProjectCommand(root, args);
    captured.restore();

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/projects/project_1/analytics');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      range: '24h',
      traffic: 'all',
      report: 'errors',
      host: 'docs.example.com',
    });
    expect(stripVTControlCharacters(captured.output())).toContain('Failing path (5xx)');
  });

  it('prints the raw report with --json', async () => {
    const root = await linkedProject({ slug: 'shop' });
    const body = errorsReport();
    vi.stubGlobal('fetch', withPlatformDiscovery(vi.fn(async () => Response.json(body))));
    const captured = captureOutput();
    await runProjectCommand(root, { ...args, json: true });
    captured.restore();
    expect(JSON.parse(captured.output())).toEqual(body);
  });

  it('sends no traffic without --traffic, so the platform uses the report’s own', async () => {
    const root = await linkedProject({ slug: 'shop' });
    const fetchMock = vi.fn(async (_input: unknown) => Response.json(errorsReport()));
    vi.stubGlobal('fetch', withPlatformDiscovery(fetchMock));
    const captured = captureOutput();
    await runProjectCommand(root, { ...args, host: '', traffic: null });
    captured.restore();
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({ range: '24h', report: 'errors' });
  });

  // The platform's answers to filters a report cannot apply (see the API's insights-filters test).
  it.each([
    [
      'errors',
      { host: 'shop.void.app' },
      'host',
      'The errors report covers all hosts; leave out host.',
    ],
    [
      'errors',
      { host: 'shop.example.com' },
      'host',
      'The errors report covers all hosts; leave out host.',
    ],
    [
      'performance',
      { host: 'shop.void.app' },
      'host',
      'The performance report covers all hosts; leave out host.',
    ],
    [
      'performance',
      { host: 'shop.example.com' },
      'host',
      'The performance report covers all hosts; leave out host.',
    ],
    [
      'sources',
      { traffic: 'bots' },
      'traffic',
      'The sources report counts humans only; leave out traffic or use human.',
    ],
  ] as const)(
    'shows the refusal of --report %s %o and prints no report',
    async (report, filter, name, message) => {
      const root = await linkedProject({ slug: 'shop' });
      const fetchMock = vi.fn(async (_input: unknown) =>
        Response.json({ error: `invalid_${name}`, message }, { status: 400 }),
      );
      vi.stubGlobal('fetch', withPlatformDiscovery(fetchMock));
      const captured = captureOutput();
      await expect(
        runProjectCommand(root, { ...args, host: '', traffic: null, report, ...filter }),
      ).rejects.toThrow(message);
      captured.restore();
      expect(captured.output()).toBe('');
      const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
      expect(Object.fromEntries(url.searchParams)).toEqual({ range: '24h', report, ...filter });
    },
  );

  it('asks for a platform upgrade when the platform answers the overview instead', async () => {
    const root = await linkedProject({ slug: 'shop' });
    // A platform from before Insights ignores ?report= and answers the overview.
    vi.stubGlobal('fetch', withPlatformDiscovery(vi.fn(async () => Response.json(fixture()))));
    await expect(runProjectCommand(root, args)).rejects.toThrow(
      'This Void platform does not serve Insights reports yet.',
    );
  });

  it('points a direct Cloudflare deploy to the Cloudflare dashboard without a request', async () => {
    const root = await linkedProject({ slug: 'shop' });
    await writeFile(
      join(root, '.void', 'project.json'),
      JSON.stringify({ platform: 'cloudflare' }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(runProjectCommand(root, args)).rejects.toThrow(
      'Insights reports need a Void platform.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
