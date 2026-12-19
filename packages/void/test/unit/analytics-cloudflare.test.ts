import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import { parseUserAgent } from '@void/edge/visit-analytics';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import {
  buildZoneBreakdownQuery,
  buildZoneQuery,
  cloudflareWindow,
  foldAgents,
  foldSeries,
  readCloudflareAnalytics,
  readCloudflareBreakdown,
} from '../../src/cli/analytics-cloudflare.ts';
import type {
  CloudflareAnalyticsBody,
  CloudflareAnalyticsInput,
  CloudflareBreakdownBody,
  ZoneQuery,
  ZoneRows,
} from '../../src/cli/analytics-cloudflare.ts';
import {
  cloudflareAnalyticsLines,
  cloudflareBreakdownLines,
  runAnalyticsCommand,
} from '../../src/cli/analytics.ts';
import type { ProjectAnalyticsArgs } from '../../src/cli/project-args.ts';
import { readWranglerZoneRouteHosts } from '../../src/cli/wrangler.ts';
import { materializeCloudflareConfig } from '../../src/cloudflare-config.ts';

const PACKAGE_DIR = join(import.meta.dirname, '..', '..');
const ACCOUNT = 'acct_1';
const TOKEN = 'cf-secret-token-123';
const API = 'https://api.cloudflare.test/client/v4';
const NOW = new Date('2026-12-06T13:20:00Z');

type Call = { operation: CloudflareOperation };

/** A pinned runner that answers `auth.whoami` and `auth.token` like the helper child. */
function runner(session: {
  authType: 'OAuth Token' | 'API Token' | 'Global API Key';
  scopes?: Array<string>;
}) {
  const calls: Array<Call> = [];
  const run = vi.fn(async (operation: CloudflareOperation): Promise<CloudflareCommandResult> => {
    calls.push({ operation });
    if (operation.type === 'auth.whoami') {
      return {
        status: 0,
        stdout: '',
        stderr: '',
        data: {
          loggedIn: true,
          authType: session.authType,
          tokenPermissions: session.scopes ?? ['zone:read', 'analytics.read'],
        },
      };
    }
    if (operation.type === 'auth.token') {
      if (session.authType === 'Global API Key') {
        return { status: 1, stdout: '', stderr: 'no bearer', data: { type: 'api_key' } };
      }
      return {
        status: 0,
        stdout: '',
        stderr: '',
        data: { type: session.authType === 'OAuth Token' ? 'oauth' : 'api_token', token: TOKEN },
      };
    }
    throw new Error(`unexpected operation ${operation.type}`);
  });
  return { run, calls };
}

type Zone = { id: string; name: string; type?: string; account?: string };

const ZONES: Array<Zone> = [
  { id: 'zone_example', name: 'example.com' },
  { id: 'zone_shop', name: 'shop.dev' },
  { id: 'zone_partial', name: 'partial.dev', type: 'partial' },
  { id: 'zone_foreign', name: 'foreign.dev', account: 'acct_other' },
];

function emptyRows(): Record<string, Array<unknown>> {
  return {
    series: [],
    pages: [],
    countries: [],
    devices: [],
    browsers: [],
    categories: [],
    agents: [],
  };
}

/**
 * A Cloudflare API fake: `GET /zones?name=` answers from {@link ZONES}; `POST /graphql` answers
 * `graphql(body)`. Every request is recorded with its Authorization header.
 */
function cloudflare(graphql: (body: ZoneQuery) => unknown) {
  const requests: Array<{ method: string; url: string; body?: ZoneQuery }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    if (method === 'GET' && url.startsWith(`${API}/zones?name=`)) {
      requests.push({ method, url });
      const name = decodeURIComponent(url.slice(`${API}/zones?name=`.length));
      const zone = ZONES.find((entry) => entry.name === name);
      const result = zone
        ? [
            {
              id: zone.id,
              name: zone.name,
              type: zone.type ?? 'full',
              account: { id: zone.account ?? ACCOUNT },
            },
          ]
        : [];
      return Response.json({ success: true, result, errors: [] });
    }
    if (method === 'POST' && url === `${API}/graphql`) {
      // The client never follows a redirect, so the bearer cannot reach another origin.
      expect(init?.redirect).toBe('manual');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(String(init?.body)) as ZoneQuery;
      requests.push({ method, url, body });
      return Response.json(graphql(body));
    }
    throw new Error(`unexpected request ${method} ${url}`);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, requests };
}

function zoneData(rows: Partial<Record<string, Array<unknown>>>) {
  return { data: { viewer: { zones: [{ ...emptyRows(), ...rows }] } }, errors: null };
}

function input(overrides: Partial<CloudflareAnalyticsInput> = {}): CloudflareAnalyticsInput {
  return {
    accountId: ACCOUNT,
    apiBaseUrl: API,
    configPath: '/tmp/void-wrangler.jsonc',
    workerName: 'shop',
    runWrangler: runner({ authType: 'OAuth Token' }).run,
    customDomains: ['www.example.com'],
    routeHosts: [],
    range: '7d',
    host: '',
    path: '',
    traffic: 'human',
    fetchImpl: cloudflare(() => zoneData({})).fetchImpl,
    now: NOW,
    ...overrides,
  };
}

function rows(overrides: Partial<ZoneRows>): ZoneRows {
  return {
    series: [],
    pages: [],
    countries: [],
    devices: [],
    browsers: [],
    categories: [],
    agents: [],
    ...overrides,
  };
}

describe('buildZoneQuery', () => {
  const base = {
    zoneTag: 'zone_example',
    hosts: ['www.example.com'],
    path: '',
    traffic: 'all' as const,
  };

  it('reads hours for 24h, with the page-load filter on every part', () => {
    const { query, variables } = buildZoneQuery({
      ...base,
      range: '24h',
      window: cloudflareWindow('24h', NOW),
    });
    expect(query).toContain(
      'series: httpRequestsAdaptiveGroups(limit: 1000, orderBy: [datetimeHour_ASC], filter: $filter) { count dimensions { datetimeHour } }',
    );
    expect(query).toContain(
      'pages: httpRequestsAdaptiveGroups(limit: 10, orderBy: [count_DESC], filter: $lists) { count dimensions { clientRequestPath } }',
    );
    for (const field of ['clientCountryName', 'clientDeviceType', 'userAgentBrowser']) {
      expect(query).toContain(`{ count dimensions { ${field} } }`);
    }
    expect(query).toContain(
      'categories: httpRequestsAdaptiveGroups(limit: 100, orderBy: [count_DESC], filter: $filter) { count dimensions { verifiedBotCategory } }',
    );
    expect(query).toContain(
      'agents: httpRequestsAdaptiveGroups(limit: 1000, orderBy: [count_DESC], filter: $filter) { count dimensions { userAgent verifiedBotCategory } }',
    );
    expect(query).not.toContain('Referer');
    expect(variables).toEqual({
      zone: 'zone_example',
      filter: {
        datetime_geq: '2026-12-05T14:00:00Z',
        datetime_lt: '2026-12-06T13:20:00Z',
        clientRequestHTTPHost_in: ['www.example.com', 'www.example.com:443', 'www.example.com:80'],
        clientRequestHTTPMethodName: 'GET',
        edgeResponseContentTypeName: 'html',
        edgeResponseStatus_geq: 200,
        edgeResponseStatus_lt: 300,
        requestSource: 'eyeball',
      },
      lists: {
        datetime_geq: '2026-12-05T14:00:00Z',
        datetime_lt: '2026-12-06T13:20:00Z',
        clientRequestHTTPHost_in: ['www.example.com', 'www.example.com:443', 'www.example.com:80'],
        clientRequestHTTPMethodName: 'GET',
        edgeResponseContentTypeName: 'html',
        edgeResponseStatus_geq: 200,
        edgeResponseStatus_lt: 300,
        requestSource: 'eyeball',
      },
    });
  });

  it('reads hours for 7d from a 6h boundary and days for 30d', () => {
    const week = buildZoneQuery({ ...base, range: '7d', window: cloudflareWindow('7d', NOW) });
    expect(week.query).toContain('orderBy: [datetimeHour_ASC]');
    expect(week.variables.filter).toMatchObject({ datetime_geq: '2026-11-29T18:00:00Z' });

    const month = buildZoneQuery({ ...base, range: '30d', window: cloudflareWindow('30d', NOW) });
    expect(month.query).toContain(
      'series: httpRequestsAdaptiveGroups(limit: 1000, orderBy: [date_ASC], filter: $filter) { count dimensions { date } }',
    );
    // 29 whole days plus today: inside Cloudflare's 30-day query window and 31-day history.
    expect(month.variables.filter).toMatchObject({ datetime_geq: '2026-11-07T00:00:00Z' });
  });

  it('applies --traffic only to the top lists and --path to every part', () => {
    const human = buildZoneQuery({
      ...base,
      range: '7d',
      window: cloudflareWindow('7d', NOW),
      traffic: 'human',
      path: '/pricing',
    });
    expect(human.variables.lists).toMatchObject({
      verifiedBotCategory: '',
      clientRequestPath: '/pricing',
    });
    expect(human.variables.filter).toMatchObject({ clientRequestPath: '/pricing' });
    expect(human.variables.filter).not.toHaveProperty('verifiedBotCategory');

    const bots = buildZoneQuery({
      ...base,
      range: '7d',
      window: cloudflareWindow('7d', NOW),
      traffic: 'bots',
    });
    expect(bots.variables.lists).toMatchObject({ verifiedBotCategory_neq: '' });
    expect(bots.variables.filter).not.toHaveProperty('clientRequestPath');
  });

  it('passes a hostile path as a variable, never in the query text', () => {
    const { query, variables } = buildZoneQuery({
      ...base,
      range: '24h',
      window: cloudflareWindow('24h', NOW),
      path: '/"){ evil }',
    });
    expect(query).not.toContain('evil');
    expect(variables.filter).toMatchObject({ clientRequestPath: '/"){ evil }' });
  });
});

describe('buildZoneBreakdownQuery', () => {
  it('groups page loads on path and user agent with the top-list filter', () => {
    const { query, variables } = buildZoneBreakdownQuery({
      zoneTag: 'zone_example',
      window: cloudflareWindow('7d', NOW),
      hosts: ['www.example.com'],
      path: '/"){ evil }',
      traffic: 'human',
      by: ['path', 'userAgent'],
      limit: 25,
    });
    expect(query).toBe(
      [
        'query VoidVisitBreakdown($zone: string!, $lists: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!) {',
        '  viewer {',
        '    zones(filter: { zoneTag: $zone }) {',
        '      breakdown: httpRequestsAdaptiveGroups(limit: 25, orderBy: [count_DESC], filter: $lists) { count dimensions { clientRequestPath userAgent } }',
        '    }',
        '  }',
        '}',
      ].join('\n'),
    );
    expect(variables).toEqual({
      zone: 'zone_example',
      lists: {
        datetime_geq: '2026-11-29T18:00:00Z',
        datetime_lt: '2026-12-06T13:20:00Z',
        clientRequestHTTPHost_in: ['www.example.com', 'www.example.com:443', 'www.example.com:80'],
        clientRequestHTTPMethodName: 'GET',
        edgeResponseContentTypeName: 'html',
        edgeResponseStatus_geq: 200,
        edgeResponseStatus_lt: 300,
        requestSource: 'eyeball',
        clientRequestPath: '/"){ evil }',
        verifiedBotCategory: '',
      },
    });
  });

  it('reads one dimension for --by ua', () => {
    const { query } = buildZoneBreakdownQuery({
      zoneTag: 'zone_example',
      window: cloudflareWindow('24h', NOW),
      hosts: ['www.example.com'],
      path: '',
      traffic: 'all',
      by: ['userAgent'],
      limit: 100,
    });
    expect(query).toContain('{ count dimensions { userAgent } }');
    expect(query).not.toContain('clientRequestPath');
  });
});

describe('readCloudflareBreakdown', () => {
  it('merges zones, sorts by page loads then path and user agent, and cuts to --limit', async () => {
    const api = cloudflare(({ variables }) =>
      zoneData({
        breakdown:
          variables.zone === 'zone_example'
            ? [
                { count: 5, dimensions: { clientRequestPath: '/', userAgent: 'curl/8.7.1' } },
                { count: 3, dimensions: { clientRequestPath: '/b', userAgent: 'GPTBot/1.2' } },
              ]
            : [
                { count: 4, dimensions: { clientRequestPath: '/', userAgent: 'curl/8.7.1' } },
                { count: 3, dimensions: { clientRequestPath: '/a', userAgent: 'GPTBot/1.2' } },
                { count: 1, dimensions: { clientRequestPath: '/c', userAgent: '' } },
              ],
      }),
    );
    const body = await readCloudflareBreakdown({
      ...input({ customDomains: ['www.example.com', 'shop.dev'], fetchImpl: api.fetchImpl }),
      by: ['path', 'userAgent'],
      limit: 3,
    });
    const graphql = api.requests.filter((request) => request.method === 'POST');
    expect(graphql).toHaveLength(2);
    // Each zone sends more rows than --limit, so a pair split across zones can still lead.
    expect(graphql[0].body?.query).toContain('breakdown: httpRequestsAdaptiveGroups(limit: 1000,');
    expect(body.rows).toEqual([
      { path: '/', userAgent: 'curl/8.7.1', views: 9 },
      { path: '/a', userAgent: 'GPTBot/1.2', views: 3 },
      { path: '/b', userAgent: 'GPTBot/1.2', views: 3 },
    ]);
    expect(body).toMatchObject({
      source: 'cloudflare',
      range: '7d',
      by: ['path', 'userAgent'],
      limit: 3,
      estimated: true,
      pageLoadsOnly: true,
      filter: { host: null, path: null, traffic: 'human' },
    });
    // No zone filled its list of 1,000, so the merge saw every group.
    expect(body).not.toHaveProperty('partial');
  });

  it('marks a merge partial when a zone fills its top 1,000', async () => {
    // Each zone lists 1,000 paths it alone serves, 3 page loads each. /leader has 2 page loads in
    // each zone, just below both cuts, so it leads with 4 overall yet neither zone lists it.
    const api = cloudflare(({ variables }) =>
      zoneData({
        breakdown: Array.from({ length: 1000 }, (_, index) => ({
          count: 3,
          dimensions: { clientRequestPath: `/${variables.zone}/${index}` },
        })),
      }),
    );
    const body = await readCloudflareBreakdown({
      ...input({ customDomains: ['www.example.com', 'shop.dev'], fetchImpl: api.fetchImpl }),
      by: ['path'],
      limit: 5,
    });
    expect(body.rows).toHaveLength(5);
    expect(body.rows.some((row) => row.path === '/leader')).toBe(false);
    expect(body.partial).toBe(true);
    const lines = cloudflareBreakdownLines(body, { columns: 200 }).map((line) =>
      stripVTControlCharacters(line),
    );
    expect(lines.at(-2)).toBe(
      "Note: counts merge each domain's top 1,000; a path or user agent outside one domain's top 1,000 may be missing or undercounted.",
    );
  });

  it('does not mark one zone partial when it fills --limit', async () => {
    const api = cloudflare(() =>
      zoneData({ breakdown: [{ count: 2, dimensions: { clientRequestPath: '/' } }] }),
    );
    const body = await readCloudflareBreakdown({
      ...input({ fetchImpl: api.fetchImpl }),
      by: ['path'],
      limit: 1,
    });
    expect(body.rows).toEqual([{ path: '/', views: 2 }]);
    expect(body).not.toHaveProperty('partial');
  });

  it('asks one zone for --limit rows and keeps only the --by columns', async () => {
    const api = cloudflare(() =>
      zoneData({ breakdown: [{ count: 2, dimensions: { userAgent: 'curl/8.7.1' } }] }),
    );
    const body = await readCloudflareBreakdown({
      ...input({ fetchImpl: api.fetchImpl }),
      by: ['userAgent'],
      limit: 50,
    });
    const graphql = api.requests.find((request) => request.method === 'POST');
    expect(graphql?.body?.query).toContain('breakdown: httpRequestsAdaptiveGroups(limit: 50,');
    expect(body.rows).toEqual([{ userAgent: 'curl/8.7.1', views: 2 }]);
  });

  it('names the token permission when an API token is refused', async () => {
    const api = cloudflare(() => ({
      data: null,
      errors: [{ message: 'not authorized for that zone', extensions: { code: 'authz' } }],
    }));
    await expect(
      readCloudflareBreakdown({
        ...input({ runWrangler: runner({ authType: 'API Token' }).run, fetchImpl: api.fetchImpl }),
        by: ['path'],
        limit: 10,
      }),
    ).rejects.toThrow('for zone example.com. To read analytics, add Zone → Analytics → Read');
  });
});

describe('folding', () => {
  it('sums hours into 6h buckets for 7d and drops rows outside the window', () => {
    const window = cloudflareWindow('7d', NOW);
    expect(window.buckets).toHaveLength(28);
    const series = foldSeries(
      [
        rows({
          series: [
            { count: 3, dimensions: { datetimeHour: '2026-12-06T12:00:00Z' } },
            { count: 4, dimensions: { datetimeHour: '2026-12-06T13:00:00Z' } },
            { count: 5, dimensions: { datetimeHour: '2026-12-06T11:00:00Z' } },
            { count: 9, dimensions: { datetimeHour: '2026-11-01T00:00:00Z' } },
          ],
        }),
        rows({ series: [{ count: 1, dimensions: { datetimeHour: '2026-12-06T17:00:00Z' } }] }),
      ],
      window,
    );
    expect(series.at(-1)).toEqual({ t: '2026-12-06T12:00:00Z', views: 7 + 1 });
    expect(series.at(-2)).toEqual({ t: '2026-12-06T06:00:00Z', views: 5 });
    expect(series.reduce((sum, point) => sum + point.views, 0)).toBe(13);
    expect(series[0].t).toBe('2026-11-29T18:00:00Z');
  });

  it('places 30d `date` rows on UTC days', () => {
    const series = foldSeries(
      [rows({ series: [{ count: 20, dimensions: { date: '2026-12-05' } }] })],
      cloudflareWindow('30d', NOW),
    );
    expect(series).toHaveLength(30);
    expect(series.at(-2)).toEqual({ t: '2026-12-05T00:00:00Z', views: 20 });
  });

  it('labels bots with the shared parser and Cloudflare verification', () => {
    const gpt = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2)';
    const google = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
    const chrome =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
    const folded = foldAgents([
      rows({
        agents: [
          { count: 40, dimensions: { userAgent: chrome, verifiedBotCategory: '' } },
          { count: 9, dimensions: { userAgent: gpt, verifiedBotCategory: '' } },
          {
            count: 7,
            dimensions: { userAgent: google, verifiedBotCategory: 'Search Engine Crawler' },
          },
          { count: 5, dimensions: { userAgent: chrome, verifiedBotCategory: 'AI Crawler' } },
          { count: 3, dimensions: { userAgent: 'curl/8.7.1', verifiedBotCategory: '' } },
        ],
      }),
      rows({ agents: [{ count: 1, dimensions: { userAgent: gpt, verifiedBotCategory: '' } }] }),
    ]);
    expect(parseUserAgent(gpt).botLabel).toBe('GPTBot');
    expect(folded.botViews).toBe(25);
    expect(folded.labels).toEqual([
      { key: 'GPTBot', name: 'GPTBot', category: 'ai', views: 10 },
      { key: 'Googlebot', name: 'Googlebot', category: 'search', views: 7 },
      { key: 'AI Crawler', name: 'AI Crawler', category: 'ai', views: 5 },
      { key: 'curl', name: 'curl', category: 'tool', views: 3 },
    ]);
  });

  it('keeps six bot labels and folds the rest into other', () => {
    const agents = [
      'GPTBot/1.0',
      'ClaudeBot/1.0',
      'Googlebot/2.1',
      'bingbot/2.0',
      'AhrefsBot/7.0',
      'Twitterbot/1.0',
      'PetalBot',
      'DotBot/1.0',
    ].map((userAgent, index) => ({
      count: 10 - index,
      dimensions: { userAgent, verifiedBotCategory: '' },
    }));
    const { labels } = foldAgents([rows({ agents })]);
    expect(labels).toHaveLength(7);
    expect(labels.at(-1)).toEqual({
      key: 'other',
      name: 'Other bots',
      category: 'other',
      views: 7,
    });
  });

  it('counts every verified bot and flags unchecked page loads when the user agents are cut', () => {
    // Cloudflare returns only the 1,000 most common user agents: here all human.
    const agents = Array.from({ length: 1000 }, (_, index) => ({
      count: 11,
      dimensions: { userAgent: `Mozilla/5.0 Browser/${index}`, verifiedBotCategory: '' },
    }));
    agents[0] = {
      count: 11,
      dimensions: {
        userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)',
        verifiedBotCategory: 'Search Engine Crawler',
      },
    };
    const folded = foldAgents([
      rows({
        agents,
        categories: [
          { count: 12_000, dimensions: { verifiedBotCategory: '' } },
          { count: 9000, dimensions: { verifiedBotCategory: 'Search Engine Crawler' } },
          { count: 1000, dimensions: { verifiedBotCategory: 'AI Crawler' } },
        ],
      }),
    ]);
    expect(folded.botViews).toBe(10_000);
    expect(folded.uncheckedViews).toBe(12_000 - 999 * 11);
    expect(folded.labels).toEqual([
      {
        key: 'Search Engine Crawler',
        name: 'Search Engine Crawler',
        category: 'search',
        views: 8989,
      },
      { key: 'AI Crawler', name: 'AI Crawler', category: 'ai', views: 1000 },
      { key: 'Googlebot', name: 'Googlebot', category: 'search', views: 11 },
    ]);
  });

  it('flags no unchecked page loads when every user agent was read', () => {
    const folded = foldAgents([
      rows({
        agents: [
          { count: 5, dimensions: { userAgent: 'Mozilla/5.0 Browser/1', verifiedBotCategory: '' } },
        ],
        categories: [{ count: 6, dimensions: { verifiedBotCategory: '' } }],
      }),
    ]);
    expect(folded).toEqual({ botViews: 0, labels: [], uncheckedViews: 0 });
  });
});

describe('readCloudflareAnalytics', () => {
  it('sends CLOUDFLARE_API_HEADERS on the zone lookup and the GraphQL query', async () => {
    vi.stubEnv('CLOUDFLARE_API_HEADERS', JSON.stringify({ 'X-Gateway': 'gateway' }));
    try {
      const api = cloudflare(() => zoneData({}));
      await readCloudflareAnalytics(input({ fetchImpl: api.fetchImpl }));
      const sent = vi
        .mocked(api.fetchImpl)
        .mock.calls.map(([, init]) => new Headers(init?.headers).get('X-Gateway'));
      // Zone lookups by name, then the query.
      expect(sent.length).toBeGreaterThan(1);
      expect(new Set(sent)).toEqual(new Set(['gateway']));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('sends one request per zone with only that zone’s hosts, and merges the replies', async () => {
    const api = cloudflare(({ variables }) =>
      variables.zone === 'zone_example'
        ? zoneData({
            series: [{ count: 30, dimensions: { datetimeHour: '2026-12-06T12:00:00Z' } }],
            pages: [{ count: 30, dimensions: { clientRequestPath: '/' } }],
            countries: [{ count: 30, dimensions: { clientCountryName: 'DE' } }],
            agents: [
              { count: 4, dimensions: { userAgent: 'curl/8.7.1', verifiedBotCategory: '' } },
            ],
          })
        : zoneData({
            series: [{ count: 10, dimensions: { datetimeHour: '2026-12-06T01:00:00Z' } }],
            pages: [
              { count: 6, dimensions: { clientRequestPath: '/' } },
              { count: 4, dimensions: { clientRequestPath: '/cart' } },
            ],
            countries: [{ count: 10, dimensions: { clientCountryName: 'US' } }],
          }),
    );
    const body = await readCloudflareAnalytics(
      input({
        customDomains: ['www.example.com', 'shop.dev'],
        routeHosts: ['example.com', 'www.example.com'],
        fetchImpl: api.fetchImpl,
      }),
    );
    const graphql = api.requests.filter((request) => request.method === 'POST');
    expect(graphql).toHaveLength(2);
    expect(graphql.map((request) => request.body?.variables.zone)).toEqual([
      'zone_example',
      'zone_shop',
    ]);
    expect(graphql[0].body?.variables.filter.clientRequestHTTPHost_in).toEqual([
      'www.example.com',
      'www.example.com:443',
      'www.example.com:80',
      'example.com',
      'example.com:443',
      'example.com:80',
    ]);
    expect(body.zones).toEqual([
      { id: 'zone_example', name: 'example.com', hosts: ['www.example.com', 'example.com'] },
      { id: 'zone_shop', name: 'shop.dev', hosts: ['shop.dev'] },
    ]);
    expect(body.totals).toEqual({ views: 40, humanViews: 36, botViews: 4 });
    expect(body.bots.uncheckedViews).toBe(0);
    expect(body.topPages).toEqual([
      { path: '/', views: 36 },
      { path: '/cart', views: 4 },
    ]);
    expect(body).toMatchObject({
      source: 'cloudflare',
      range: '7d',
      bucketSeconds: 21_600,
      estimated: true,
      pageLoadsOnly: true,
      from: '2026-11-29T18:00:00Z',
      to: '2026-12-06T13:20:00Z',
    });
    expect(body).not.toHaveProperty('referrers');
  });

  it('asks each zone for more top rows when it merges zones, so a page split across them leads', async () => {
    // Each zone has ten pages of 100 views of its own; `/leader` has 99 in each, 198 in all.
    const zonePages = (zone: string) => [
      ...Array.from({ length: 10 }, (_, index) => ({
        count: 100,
        dimensions: { clientRequestPath: `/${zone}-${index}` },
      })),
      { count: 99, dimensions: { clientRequestPath: '/leader' } },
    ];
    const limits: Array<number> = [];
    const api = cloudflare(({ query, variables }) => {
      const start = query.indexOf('pages: httpRequestsAdaptiveGroups(limit: ');
      const rest = query.slice(start + 'pages: httpRequestsAdaptiveGroups(limit: '.length);
      const limit = Number(rest.slice(0, rest.indexOf(',')));
      limits.push(limit);
      return zoneData({ pages: zonePages(variables.zone).slice(0, limit) });
    });
    const body = await readCloudflareAnalytics(
      input({ customDomains: ['www.example.com', 'shop.dev'], fetchImpl: api.fetchImpl }),
    );
    expect(limits).toEqual([1000, 1000]);
    expect(body.topPages).toHaveLength(10);
    expect(body.topPages[0]).toEqual({ path: '/leader', views: 198 });

    // One zone's own top ten is already the answer, so it asks for ten.
    limits.length = 0;
    await readCloudflareAnalytics(input({ fetchImpl: api.fetchImpl }));
    expect(limits).toEqual([10]);
  });

  it('keeps verified bots out of the human count when the user agents are cut', async () => {
    // 11,000 human page loads fill the 1,000 most common user agents; 10,000 verified bot page
    // loads spread over rarer user agents that the reply leaves out.
    const api = cloudflare(() =>
      zoneData({
        series: [{ count: 21_000, dimensions: { datetimeHour: '2026-12-06T12:00:00Z' } }],
        categories: [
          { count: 11_000, dimensions: { verifiedBotCategory: '' } },
          { count: 10_000, dimensions: { verifiedBotCategory: 'Monitoring & Analytics' } },
        ],
        agents: Array.from({ length: 1000 }, (_, index) => ({
          count: 11,
          dimensions: { userAgent: `Mozilla/5.0 Browser/${index}`, verifiedBotCategory: '' },
        })),
      }),
    );
    const body = await readCloudflareAnalytics(input({ fetchImpl: api.fetchImpl }));
    expect(body.totals).toEqual({ views: 21_000, humanViews: 11_000, botViews: 10_000 });
    expect(body.bots).toEqual({
      labels: [
        {
          key: 'Monitoring & Analytics',
          name: 'Monitoring & Analytics',
          category: 'monitor',
          views: 10_000,
        },
      ],
      uncheckedViews: 0,
    });
  });

  it('includes route-pattern hosts and skips partial and foreign zones with a note', async () => {
    const api = cloudflare(() => zoneData({}));
    const body = await readCloudflareAnalytics(
      input({
        customDomains: [],
        routeHosts: ['www.example.com', 'app.partial.dev', 'foreign.dev'],
        wildcardRoutes: ['*.example.com/*'],
        fetchImpl: api.fetchImpl,
      }),
    );
    expect(body.hosts).toEqual(['www.example.com']);
    expect(body.skipped).toEqual([
      { host: '*.example.com/*', reason: 'a wildcard route names no single host' },
      { host: 'app.partial.dev', reason: 'zone partial.dev is a partial zone, not a full one' },
      { host: 'foreign.dev', reason: 'zone foreign.dev belongs to another account' },
    ]);
  });

  it('skips a route limited to a path unless another route or domain covers its host', async () => {
    const api = cloudflare(() => zoneData({}));
    const body = await readCloudflareAnalytics(
      input({
        customDomains: ['www.example.com'],
        routeHosts: [],
        partialRoutes: [
          { pattern: 'example.com/blog/*', host: 'example.com', path: '/blog/*' },
          { pattern: 'www.example.com/app/*', host: 'www.example.com', path: '/app/*' },
        ],
        fetchImpl: api.fetchImpl,
      }),
    );
    expect(body.hosts).toEqual(['www.example.com']);
    expect(body.skipped).toEqual([
      {
        host: 'example.com/blog/*',
        reason: 'the route covers only /blog/*, and zone analytics count the whole host',
      },
    ]);

    const session = runner({ authType: 'OAuth Token' });
    await expect(
      readCloudflareAnalytics(
        input({
          customDomains: [],
          routeHosts: [],
          partialRoutes: [{ pattern: 'example.com/blog/*', host: 'example.com', path: '/blog/*' }],
          runWrangler: session.run,
        }),
      ),
    ).rejects.toThrow(
      'Every zone route of this app covers only part of a host (example.com/blog/*).',
    );
    expect(session.calls).toHaveLength(0);
  });

  it('filters to one host with --host and refuses a host the app does not serve', async () => {
    const api = cloudflare(() => zoneData({}));
    const body = await readCloudflareAnalytics(
      input({
        customDomains: ['www.example.com', 'shop.dev'],
        host: 'SHOP.dev',
        fetchImpl: api.fetchImpl,
      }),
    );
    expect(body.filter.host).toBe('shop.dev');
    expect(api.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    await expect(readCloudflareAnalytics(input({ host: 'other.dev' }))).rejects.toThrow(
      "--host 'other.dev' is not one of this app's hosts: www.example.com.",
    );
  });

  it('says a workers.dev-only app needs a custom domain or zone route, before any auth', async () => {
    const session = runner({ authType: 'OAuth Token' });
    await expect(
      readCloudflareAnalytics(
        input({ customDomains: [], routeHosts: [], runWrangler: session.run }),
      ),
    ).rejects.toThrow('Analytics needs a custom domain or a zone route.');
    expect(session.calls).toHaveLength(0);
  });

  it('asks an OAuth login without analytics.read to log in again, before borrowing a token', async () => {
    const session = runner({ authType: 'OAuth Token', scopes: ['zone:read'] });
    const api = cloudflare(() => zoneData({}));
    await expect(
      readCloudflareAnalytics(input({ runWrangler: session.run, fetchImpl: api.fetchImpl })),
    ).rejects.toThrow(
      'The Cloudflare login lacks analytics.read. To read analytics, run `void cloudflare logout`, then `void cloudflare login`.',
    );
    expect(session.calls.map((call) => call.operation.type)).toEqual(['auth.whoami']);
    expect(api.requests).toHaveLength(0);
  });

  it('names the token permission when an API token is refused', async () => {
    const api = cloudflare(() => ({
      data: null,
      errors: [{ message: 'not authorized for that account', extensions: { code: 'authz' } }],
    }));
    await expect(
      readCloudflareAnalytics(
        input({ runWrangler: runner({ authType: 'API Token' }).run, fetchImpl: api.fetchImpl }),
      ),
    ).rejects.toThrow(
      'Cloudflare refused the analytics query: not authorized for that account for zone example.com. To read analytics, add Zone → Analytics → Read to the token.',
    );
  });

  it('asks an OAuth login to log in again when Cloudflare still refuses the query', async () => {
    const api = cloudflare(() => ({
      data: null,
      errors: [{ message: 'no', extensions: { code: 'authz' } }],
    }));
    await expect(readCloudflareAnalytics(input({ fetchImpl: api.fetchImpl }))).rejects.toThrow(
      'run `void cloudflare logout`, then `void cloudflare login`',
    );
  });

  it('refuses a Global API Key by name without borrowing a token or calling the API', async () => {
    const session = runner({ authType: 'Global API Key' });
    const api = cloudflare(() => zoneData({}));
    await expect(
      readCloudflareAnalytics(input({ runWrangler: session.run, fetchImpl: api.fetchImpl })),
    ).rejects.toThrow('The Cloudflare session is a Global API Key (CLOUDFLARE_API_KEY)');
    expect(session.calls.map((call) => call.operation.type)).toEqual(['auth.whoami']);
    expect(api.requests).toHaveLength(0);
  });

  it('never puts the token in an error', async () => {
    const echoing = cloudflare(() => ({
      data: null,
      errors: [{ message: `bad header Bearer ${TOKEN}` }],
    }));
    const failure = await readCloudflareAnalytics(input({ fetchImpl: echoing.fetchImpl })).catch(
      String,
    );
    expect(failure).toContain('[redacted]');
    expect(failure).not.toContain(TOKEN);

    const transport = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith('/zones?name=example.com')) {
        return Response.json({
          success: true,
          result: [
            { id: 'zone_example', name: 'example.com', type: 'full', account: { id: ACCOUNT } },
          ],
        });
      }
      if (String(url).includes('/zones?name=')) {
        return Response.json({ success: true, result: [] });
      }
      throw new Error(`socket closed while sending ${TOKEN}`);
    });
    const thrown = await readCloudflareAnalytics(
      input({ fetchImpl: transport as unknown as typeof fetch }),
    ).catch(String);
    expect(thrown).toContain('Cloudflare analytics request failed');
    expect(thrown).not.toContain(TOKEN);

    const lookup = vi.fn(async () =>
      Response.json(
        { success: false, errors: [{ code: 9109, message: `invalid token ${TOKEN}` }] },
        { status: 403 },
      ),
    );
    const zoneError = await readCloudflareAnalytics(
      input({ fetchImpl: lookup as unknown as typeof fetch }),
    ).catch(String);
    expect(zoneError).toContain('Could not look up the Cloudflare zone of www.example.com');
    expect(zoneError).not.toContain(TOKEN);
  });
});

describe('readWranglerZoneRouteHosts', () => {
  const roots: Array<string> = [];
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('reads whole-host route hosts and sets path-limited, wildcard and custom-domain routes apart', async () => {
    const root = await createPackageFixtureDir(PACKAGE_DIR, 'analytics-routes-');
    roots.push(root);
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'shop',
        route: 'legacy.example.com/*',
        routes: [
          'shop.example.com/*',
          { pattern: 'api.example.com/v1/*', zone_name: 'example.com' },
          { pattern: 'www.example.com', custom_domain: true },
          '*.example.com/*',
          'https://Blog.Example.com:443/posts*',
          'shop.example.com/cart*',
        ],
      }),
    );
    expect(readWranglerZoneRouteHosts(root)).toEqual({
      hosts: ['legacy.example.com', 'shop.example.com'],
      partial: [
        { pattern: 'api.example.com/v1/*', host: 'api.example.com', path: '/v1/*' },
        {
          pattern: 'https://Blog.Example.com:443/posts*',
          host: 'blog.example.com',
          path: '/posts*',
        },
        { pattern: 'shop.example.com/cart*', host: 'shop.example.com', path: '/cart*' },
      ],
      wildcards: ['*.example.com/*'],
      customDomains: [],
    });
  });

  it('reads a custom domain set as the singular route, and a route with no path as root-only', async () => {
    const root = await createPackageFixtureDir(PACKAGE_DIR, 'analytics-routes-');
    roots.push(root);
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'shop',
        route: { pattern: 'www.example.com', custom_domain: true },
        routes: ['bare.example.com'],
      }),
    );
    expect(readWranglerZoneRouteHosts(root)).toEqual({
      hosts: [],
      partial: [{ pattern: 'bare.example.com', host: 'bare.example.com', path: '/' }],
      wildcards: [],
      customDomains: ['www.example.com'],
    });
  });

  // Cloudflare matches a route with no path at the root only, and a route with a scheme only on
  // that scheme: developers.cloudflare.com/workers/configuration/routing/routes/
  it('counts only <host>/* routes as the whole host, with or without https://', async () => {
    const root = await createPackageFixtureDir(PACKAGE_DIR, 'analytics-routes-');
    roots.push(root);
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'shop',
        routes: [
          'all.example.com/*',
          'https://secure.example.com/*',
          'HTTPS://Upper.Example.com/*',
          'root.example.com',
          'slash.example.com/',
          { pattern: 'https://zone.example.com', zone_name: 'example.com' },
          'http://plain.example.com/*',
          'docs.example.com/guide/*',
          'http://old.example.com/blog/*',
          '*.example.com/*',
          '*.example.com',
        ],
      }),
    );
    expect(readWranglerZoneRouteHosts(root)).toEqual({
      hosts: ['all.example.com', 'secure.example.com', 'upper.example.com'],
      partial: [
        { pattern: 'root.example.com', host: 'root.example.com', path: '/' },
        { pattern: 'slash.example.com/', host: 'slash.example.com', path: '/' },
        { pattern: 'https://zone.example.com', host: 'zone.example.com', path: '/' },
        {
          pattern: 'http://plain.example.com/*',
          host: 'plain.example.com',
          path: 'http:// requests',
        },
        { pattern: 'docs.example.com/guide/*', host: 'docs.example.com', path: '/guide/*' },
        { pattern: 'http://old.example.com/blog/*', host: 'old.example.com', path: '/blog/*' },
      ],
      wildcards: ['*.example.com/*', '*.example.com'],
      customDomains: [],
    });
  });

  it('skips root-only and http:// routes in analytics with a reason', async () => {
    const root = await createPackageFixtureDir(PACKAGE_DIR, 'analytics-routes-');
    roots.push(root);
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'shop',
        routes: ['example.com', 'http://www.example.com/*', 'shop.example.com/*'],
      }),
    );
    const routes = readWranglerZoneRouteHosts(root);
    const fromRoutes = {
      customDomains: [],
      routeHosts: routes.hosts,
      partialRoutes: routes.partial,
      wildcardRoutes: routes.wildcards,
    };
    const api = cloudflare(() => zoneData({}));
    const body = await readCloudflareAnalytics(input({ ...fromRoutes, fetchImpl: api.fetchImpl }));
    expect(body.hosts).toEqual(['shop.example.com']);
    expect(body.skipped).toEqual([
      {
        host: 'example.com',
        reason: 'the route covers only /, and zone analytics count the whole host',
      },
      {
        host: 'http://www.example.com/*',
        reason: 'the route covers only http:// requests, and zone analytics count the whole host',
      },
    ]);

    const session = runner({ authType: 'OAuth Token' });
    await expect(
      readCloudflareAnalytics(input({ ...fromRoutes, routeHosts: [], runWrangler: session.run })),
    ).rejects.toThrow(
      'Every zone route of this app covers only part of a host (example.com, http://www.example.com/*).',
    );
    expect(session.calls).toHaveLength(0);
  });
});

describe('void project analytics on a direct Cloudflare deploy', () => {
  const roots: Array<string> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      roots.splice(0).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  async function project(cloudflareConfig: Record<string, unknown>): Promise<string> {
    const root = await createPackageFixtureDir(PACKAGE_DIR, 'analytics-native-');
    roots.push(root);
    await mkdir(join(root, '.void'), { recursive: true });
    await writeFile(join(root, '.void/project.json'), JSON.stringify({ platform: 'cloudflare' }));
    await writeFile(
      join(root, 'void.config.ts'),
      `export default { cloudflare: ${JSON.stringify(cloudflareConfig)} };\n`,
    );
    return root;
  }

  const show: ProjectAnalyticsArgs = {
    subcommand: 'analytics',
    action: 'show',
    projectSlug: '',
    range: '7d',
    host: '',
    path: '',
    traffic: 'human',
    by: [],
    limit: 100,
    report: null,
    json: true,
  };

  it('reads --by from the zone and prints the JSON body', async () => {
    const root = await project({
      name: 'shop',
      account_id: ACCOUNT,
      routes: [{ pattern: 'www.example.com', custom_domain: true }],
    });
    vi.stubEnv('CLOUDFLARE_API_BASE_URL', API);
    const session = runner({ authType: 'OAuth Token' });
    const api = cloudflare(() =>
      zoneData({
        breakdown: [{ count: 7, dimensions: { clientRequestPath: '/docs', userAgent: 'curl/8' } }],
      }),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runAnalyticsCommand(
        root,
        { ...show, by: ['path', 'userAgent'], limit: 5 },
        { runner: session.run, fetchImpl: api.fetchImpl, now: () => NOW },
      );
    } finally {
      vi.unstubAllEnvs();
    }
    const body = JSON.parse(String(log.mock.calls[0][0])) as CloudflareBreakdownBody;
    expect(body.rows).toEqual([{ path: '/docs', userAgent: 'curl/8', views: 7 }]);
    expect(body.hosts).toEqual(['www.example.com']);
    const graphql = api.requests.filter((request) => request.method === 'POST');
    expect(graphql).toHaveLength(1);
    expect(graphql[0].body?.query).toContain('limit: 5,');
  });

  it('prints the --by table from the zone', async () => {
    const root = await project({
      name: 'shop',
      account_id: ACCOUNT,
      routes: [{ pattern: 'www.example.com', custom_domain: true }],
    });
    vi.stubEnv('CLOUDFLARE_API_BASE_URL', API);
    const session = runner({ authType: 'OAuth Token' });
    const api = cloudflare(() =>
      zoneData({
        breakdown: [
          { count: 7, dimensions: { clientRequestPath: '/docs', userAgent: 'curl/8' } },
          { count: 2, dimensions: { clientRequestPath: '/', userAgent: '' } },
        ],
      }),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runAnalyticsCommand(
        root,
        { ...show, by: ['path', 'userAgent'], json: false },
        { runner: session.run, fetchImpl: api.fetchImpl, now: () => NOW },
      );
    } finally {
      vi.unstubAllEnvs();
    }
    const lines = stripVTControlCharacters(String(log.mock.calls[0][0])).split('\n');
    expect(lines).toContain(
      'Views by path and user agent (7d, all hosts)   (Cloudflare zone data, page loads only)',
    );
    expect(lines.find((line) => line.includes('/docs'))).toContain('≈7');
    expect(lines.find((line) => line.includes('curl/8'))).toContain('/docs');
    expect(lines.find((line) => line.includes('(none)'))).toContain('≈2  /');
    expect(lines.some((line) => line.startsWith('Note: counts every page load'))).toBe(true);
  });

  it('has no switch, refuses --project and 90d before reading anything', async () => {
    const root = await project({ name: 'shop', account_id: ACCOUNT });
    const session = runner({ authType: 'OAuth Token' });
    await expect(
      runAnalyticsCommand(
        root,
        { subcommand: 'analytics', action: 'off', projectSlug: '', json: false },
        { runner: session.run },
      ),
    ).rejects.toThrow(
      'No switch for direct Cloudflare deploys: Cloudflare zone analytics are always on.',
    );
    await expect(
      runAnalyticsCommand(root, { ...show, projectSlug: 'shop' }, { runner: session.run }),
    ).rejects.toThrow('--project is not used with direct Cloudflare deploys.');
    await expect(
      runAnalyticsCommand(root, { ...show, range: '90d' }, { runner: session.run }),
    ).rejects.toThrow('Cloudflare keeps 31 days of zone analytics. Use 24h, 7d or 30d.');
    expect(session.calls).toHaveLength(0);
  });

  it('only reads: the generated Cloudflare config is unchanged and no probe or binding is added', async () => {
    const root = await project({
      name: 'shop',
      account_id: ACCOUNT,
      routes: [{ pattern: 'www.example.com', custom_domain: true }, 'example.com/*'],
    });
    const configPath = materializeCloudflareConfig(root);
    const before = await readFile(configPath, 'utf8');
    const lockBefore = (await pathExists(join(root, 'void.lock.json')))
      ? await readFile(join(root, 'void.lock.json'), 'utf8')
      : null;
    vi.stubEnv('CLOUDFLARE_API_BASE_URL', API);
    const session = runner({ authType: 'OAuth Token' });
    const api = cloudflare(() =>
      zoneData({ series: [{ count: 12, dimensions: { datetimeHour: '2026-12-06T12:00:00Z' } }] }),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runAnalyticsCommand(root, show, {
        runner: session.run,
        fetchImpl: api.fetchImpl,
        now: () => NOW,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const body = JSON.parse(String(log.mock.calls[0][0])) as CloudflareAnalyticsBody;
    expect(body.totals.views).toBe(12);
    expect(body.hosts).toEqual(['www.example.com', 'example.com']);

    expect(await readFile(configPath, 'utf8')).toBe(before);
    expect(before).not.toContain('analytics');
    expect(JSON.parse(before)).toEqual({
      name: 'shop',
      account_id: ACCOUNT,
      routes: [{ pattern: 'www.example.com', custom_domain: true }, 'example.com/*'],
    });
    expect(
      (await pathExists(join(root, 'void.lock.json')))
        ? await readFile(join(root, 'void.lock.json'), 'utf8')
        : null,
    ).toBe(lockBefore);
    expect(session.calls.map((call) => call.operation.type)).toEqual(['auth.whoami', 'auth.token']);
    expect(
      api.requests.map((request) => `${request.method} ${request.url.slice(API.length)}`),
    ).toEqual(['GET /zones?name=www.example.com', 'GET /zones?name=example.com', 'POST /graphql']);
  });
});

describe('cloudflareAnalyticsLines', () => {
  const body: CloudflareAnalyticsBody = {
    source: 'cloudflare',
    workerName: 'shop',
    range: '7d',
    from: '2026-11-29T18:00:00Z',
    to: '2026-12-06T13:20:00Z',
    bucketSeconds: 21_600,
    estimated: true,
    pageLoadsOnly: true,
    hosts: ['shop.example.com'],
    zones: [{ id: 'zone_example', name: 'example.com', hosts: ['shop.example.com'] }],
    skipped: [{ host: '*.example.com/*', reason: 'a wildcard route names no single host' }],
    filter: { host: null, path: null, traffic: 'human' },
    totals: { views: 3120, humanViews: 2900, botViews: 220 },
    series: [10, 20, 40].map((views, index) => ({ t: `2026-12-0${index + 1}T00:00:00Z`, views })),
    bots: {
      labels: [{ key: 'GPTBot', name: 'GPTBot', category: 'ai', views: 220 }],
      uncheckedViews: 0,
    },
    topPages: [{ path: '/', views: 2000 }],
    countries: [{ code: 'DE', views: 1500 }],
    devices: [{ device: 'desktop', views: 2500 }],
    browsers: [{ browser: 'Chrome', views: 1800 }],
  };

  it('marks zone data and page loads only, with no referrers column', () => {
    const lines = cloudflareAnalyticsLines(body, { columns: 120 }).map((line) =>
      stripVTControlCharacters(line),
    );
    expect(lines[0]).toBe(
      'Views (7d, all hosts)  ≈3,120   human ≈2,900   AI & bots ≈220   (Cloudflare zone data, page loads only)',
    );
    expect(lines).toContain(
      'The lists below leave out bots Cloudflare verified; other bots can still show.',
    );
    expect(lines.join('\n')).not.toContain('Referrers');
    // Native output keeps reading zone GraphQL: no Insights freshness line.
    expect(lines.join('\n')).not.toContain('refreshes every');
    expect(lines).toContain('Top pages  Views   Countries  Views');
    expect(lines.slice(-2)).toEqual([
      'Skipped *.example.com/*: a wildcard route names no single host.',
      'Note: counts every page load on these hosts, also paths another Worker serves; numbers are not comparable with Void hosting.',
    ]);
  });

  it('says how many page loads were not checked for bots', () => {
    const lines = cloudflareAnalyticsLines(
      { ...body, skipped: [], bots: { ...body.bots, uncheckedViews: 1200 } },
      { columns: 120 },
    ).map((line) => stripVTControlCharacters(line));
    expect(lines.slice(-2)).toEqual([
      'Note: ≈1,200 page loads from less common user agents were not checked for bots and count as human.',
      'Note: counts every page load on these hosts, also paths another Worker serves; numbers are not comparable with Void hosting.',
    ]);
  });

  it('prints the --by table marked as zone data, with skipped hosts and the host note', () => {
    const breakdown: CloudflareBreakdownBody = {
      source: 'cloudflare',
      workerName: 'shop',
      range: '7d',
      from: body.from,
      to: body.to,
      estimated: true,
      pageLoadsOnly: true,
      hosts: body.hosts,
      zones: body.zones,
      skipped: body.skipped,
      filter: body.filter,
      by: ['userAgent'],
      limit: 100,
      rows: [
        { userAgent: 'curl/8.7.1', views: 20 },
        { userAgent: '', views: 3 },
      ],
    };
    const lines = cloudflareBreakdownLines(breakdown, { columns: 120 }).map((line) =>
      stripVTControlCharacters(line),
    );
    expect(lines).toEqual([
      'Views by user agent (7d, all hosts)   (Cloudflare zone data, page loads only)',
      'The table below leaves out bots Cloudflare verified; other bots can still show.',
      'Views  User agent',
      '  ≈20  curl/8.7.1',
      '   ≈3  (none)',
      'Skipped *.example.com/*: a wildcard route names no single host.',
      'Note: counts every page load on these hosts, also paths another Worker serves; numbers are not comparable with Void hosting.',
    ]);
  });

  it('keeps the note when there are no page loads', () => {
    const lines = cloudflareAnalyticsLines(
      { ...body, skipped: [], totals: { views: 0, humanViews: 0, botViews: 0 } },
      { columns: 80 },
    ).map((line) => stripVTControlCharacters(line));
    expect(lines.slice(-2)).toEqual([
      'No page views in the last 7 days.',
      'Note: counts every page load on these hosts, also paths another Worker serves; numbers are not comparable with Void hosting.',
    ]);
  });
});
