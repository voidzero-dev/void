import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ProjectAnalyticsBody } from '../../src/cli/analytics-api-types.ts';
import { analyticsLines, formatAge, sparkline } from '../../src/cli/analytics.ts';
import type { ProjectAnalyticsArgs } from '../../src/cli/project-args.ts';
import { runProjectCommand } from '../../src/cli/project-cmd.ts';
import { captureOutput, linkedProject } from '../helpers/cli-command.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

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
    json: true,
  };

  it('prints the raw API body with --json and sends every filter', async () => {
    const root = linkedProject({ slug: 'shop' });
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

  it.each([
    ['off', false, 'Analytics is off for shop. Old data stays about 90 days.'],
    ['on', true, 'Analytics is on for shop. New page views show up within a couple of minutes.'],
  ] as const)('turns analytics %s', async (action, enabled, message) => {
    const root = linkedProject({ slug: 'shop' });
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
    const root = linkedProject({ slug: 'shop' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(vi.fn(async () => new Response('404 Not Found', { status: 404 }))),
    );
    await expect(runProjectCommand(root, { ...show, json: false })).rejects.toThrow(
      'This Void platform does not support visit analytics yet.',
    );
  });

  it('says when analytics is unavailable', async () => {
    const root = linkedProject({ slug: 'shop' });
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
    const root = linkedProject({ slug: 'shop' });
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
    const root = linkedProject({ slug: 'shop' });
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
    const root = linkedProject({ slug: 'shop' });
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
    const root = linkedProject({ slug: 'shop' });
    writeFileSync(join(root, '.void', 'project.json'), JSON.stringify({ platform: 'cloudflare' }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(runProjectCommand(root, { ...show, range: '90d' })).rejects.toThrow(
      'not available for direct Cloudflare deploys: Cloudflare keeps 31 days of zone analytics.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
