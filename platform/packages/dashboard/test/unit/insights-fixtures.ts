// Seeded report bodies for the Insights page tests, shaped like the API's
// `GET /projects/:id/analytics?report=<name>` answers.
import type {
  AudienceReportBody,
  BotsReportBody,
  DeploysReportBody,
  ErrorsReportBody,
  InsightsReportBody,
  PagesReportBody,
  PeopleReportBody,
  PerformanceReportBody,
  SourcesReportBody,
  TrafficReportBody,
} from '../../lib/api.ts';

const T0 = '2026-12-07T12:00:00Z';
const T1 = '2026-12-07T18:00:00Z';

export const LISTS: NonNullable<InsightsReportBody['lists']> = {
  tier: '1h',
  dataThrough: '2026-12-08T11:00:00Z',
  nextUpdateAt: '2026-12-08T12:04:00Z',
  complete: true,
  provisional: false,
  prebuilt: false,
};

export function base() {
  return {
    projectId: 'proj_1',
    range: '7d' as const,
    from: '2026-12-01T12:00:00Z',
    to: '2026-12-08T12:00:00Z',
    bucketSeconds: 21_600,
    enabled: true,
    settingPending: false,
    pathsHidden: false,
    hosts: ['acme-web.void.app', 'docs.example.com'],
    filter: { host: null, path: null, traffic: 'human' as const },
    generatedAt: '2026-12-08T11:57:00Z',
    dataThrough: '2026-12-08T11:55:00Z',
    tier: '5m' as const,
    estimated: true,
    gaps: [],
    nextUpdateAt: '2026-12-08T12:02:00Z',
    markers: [{ id: 'dep_live', deployedAt: '2026-12-07T13:10:00Z' }],
  };
}

export function traffic(overrides: Partial<TrafficReportBody> = {}): TrafficReportBody {
  const point = (t: string, requests: number) => ({
    t,
    requests,
    bytes: requests * 1000,
    views: requests / 2,
    botViews: requests / 10,
    visits: requests / 4,
    byType: {
      static: { requests: requests / 2, bytes: 0 },
      ssr: { requests: requests / 2, bytes: 0 },
    },
    cache: { hit: requests / 4, stale: 0, miss: requests / 4, bypass: 0, storage: 0 },
  });
  return {
    ...base(),
    report: 'traffic',
    requestsWholeProject: false,
    viewsHidden: false,
    totals: {
      requests: 4000,
      bytes: 4_000_000,
      views: 2000,
      visits: 1000,
      botRequests: 800,
      botViews: 400,
      apiRequests: 120,
      botShare: 0.2,
      cachedShare: 0.5,
      change: { requests: 0.12, bytes: null, views: -0.05, visits: null },
    },
    series: [point(T0, 2400), point(T1, 1600)],
    ...overrides,
  };
}

export function pages(overrides: Partial<PagesReportBody> = {}): PagesReportBody {
  return {
    ...base(),
    tier: '5m',
    lists: LISTS,
    report: 'pages',
    hidden: null,
    pages: [{ host: 'docs.example.com', path: '/guide/intro', views: 80, visits: 30 }],
    landing: [{ host: 'docs.example.com', path: '/guide/start', views: 40, visits: 25 }],
    kinds: { document: 70, nav: 50 },
    other: { views: 10, visits: 2 },
    ...overrides,
  };
}

export function sources(overrides: Partial<SourcesReportBody> = {}): SourcesReportBody {
  return {
    ...base(),
    lists: LISTS,
    report: 'sources',
    hidden: null,
    referrers: [
      { referrer: 'chatgpt.com', group: 'ai', views: 30, visits: 12 },
      { referrer: '', group: 'direct', views: 20, visits: 20 },
    ],
    groups: {
      direct: { views: 20, visits: 20 },
      search: { views: 0, visits: 0 },
      social: { views: 0, visits: 0 },
      ai: { views: 30, visits: 12 },
      other: { views: 0, visits: 0 },
    },
    directShare: 0.6,
    refPages: [{ referrer: 'chatgpt.com', path: '/guide/intro', views: 30, visits: 12 }],
    ...overrides,
  };
}

export function audience(overrides: Partial<AudienceReportBody> = {}): AudienceReportBody {
  return {
    ...base(),
    lists: LISTS,
    report: 'audience',
    countries: [{ code: 'DE', views: 40, requests: 90 }],
    devices: [{ device: 'desktop', views: 40, requests: 90 }],
    browsers: [{ browser: 'Firefox', views: 40, requests: 90 }],
    ...overrides,
  };
}

export function bots(overrides: Partial<BotsReportBody> = {}): BotsReportBody {
  return {
    ...base(),
    lists: LISTS,
    report: 'bots',
    hidden: null,
    crawlers: [
      {
        label: 'GPTBot',
        group: 'ai',
        requests: 300,
        views: 120,
        bytes: 2_000_000,
        lastSeen: '2026-12-08T11:40:00Z',
        status: { s2xx: 290, s3xx: 0, s4xx: 10, s5xx: 0 },
        classes: { llms: 3, markdown: 200 },
      },
    ],
    groups: [{ group: 'ai', requests: 300, views: 120 }],
    series: [
      { t: T0, byGroup: { ai: 200 } },
      { t: T1, byGroup: { ai: 100 } },
    ],
    files: [
      {
        host: 'docs.example.com',
        label: 'GPTBot',
        path: '/llms.txt',
        class: 'llms',
        statusClass: '2',
        requests: 3,
        views: 0,
        bytes: 9000,
        lastSeen: '2026-12-08T11:40:00Z',
      },
    ],
    cards: { llms: { requests: 3 }, robots: { requests: 7 } },
    ...overrides,
  };
}

export function errors(overrides: Partial<ErrorsReportBody> = {}): ErrorsReportBody {
  return {
    ...base(),
    tier: '5m',
    lists: { ...LISTS, tier: '30m' },
    report: 'errors',
    totalsAllTraffic: true,
    totals: { requests: 1000, s4xx: 60, s404: 40, s5xx: 5, botS4xx: 45, platformFailures: 1 },
    rate5xx: 0.005,
    rate4xxExcl404: 0.02,
    count404: 40,
    bot4xxShare: 0.75,
    series: [
      { t: T0, requests: 600, s4xx: 40, s404: 30, s5xx: 5 },
      { t: T1, requests: 400, s4xx: 20, s404: 10, s5xx: 0 },
    ],
    topPaths: {
      s5xx: [{ path: '/api/checkout', type: 'api', status: '502', requests: 5, lastSeen: T1 }],
      s404: [{ path: '/wp-login.php', type: 'static', status: '404', requests: 30, lastSeen: T1 }],
    },
    ...overrides,
  };
}

export function performance(overrides: Partial<PerformanceReportBody> = {}): PerformanceReportBody {
  return {
    ...base(),
    lists: { ...LISTS, tier: '30m' },
    report: 'performance',
    byType: [{ type: 'ssr', requests: 500, p50: 42, p95: 380 }],
    series: [
      { t: T0, byType: { ssr: { p50: 40, p95: 350, exact: true } } },
      { t: T1, byType: { ssr: { p50: 44, p95: 410, exact: false } } },
    ],
    slowPaths: [{ path: '/search', type: 'ssr', requests: 40, p50: 300, p95: 1800 }],
    ...overrides,
  };
}

export function deploys(overrides: Partial<DeploysReportBody> = {}): DeploysReportBody {
  return {
    ...base(),
    report: 'deploys',
    deploys: [
      {
        id: 'dep_live',
        deployedAt: '2026-12-07T13:10:00Z',
        commit: 'abc1234def5678',
        firstSeen: '2026-12-07T13:10:00Z',
        lastSeen: '2026-12-08T11:55:00Z',
        requests: 4000,
        requestsPerHour: 180,
        rate4xx: 0.01,
        rate5xx: 0.001,
        p50Approx: 40,
        p95Approx: 380,
        vsPrevious: {
          window: '60m',
          enoughTraffic: true,
          before: { requests: 210, rate4xx: 0.01, rate5xx: 0, p95: 350 },
          after: { requests: 230, rate4xx: 0.01, rate5xx: 0.004, p95: 390 },
        },
      },
    ],
    series48h: [
      { t: '2026-12-07T12:00:00Z', byDeploy: { dep_old: 100 } },
      { t: '2026-12-07T13:00:00Z', byDeploy: { dep_old: 40, dep_live: 60 } },
    ],
    rollbacks: [],
    ...overrides,
  };
}

/** The People tab: counts per UTC day from Postgres, exact, refreshed hourly with daily lists. */
export function people(overrides: Partial<PeopleReportBody> = {}): PeopleReportBody {
  const point = (day: string, daily: number) => ({
    day,
    daily,
    weekly: daily * 3,
    monthly: daily * 6,
    new: 2,
  });
  return {
    ...base(),
    report: 'people',
    range: '30d',
    from: '2026-11-08T00:00:00Z',
    to: '2026-12-08T12:00:00Z',
    bucketSeconds: 86_400,
    hosts: [],
    markers: [],
    tier: '1h',
    estimated: false,
    nextUpdateAt: '2026-12-08T13:01:00Z',
    lists: {
      ...LISTS,
      tier: '1d',
      dataThrough: '2026-12-07',
      nextUpdateAt: '2026-12-09T01:05:00Z',
      prebuilt: true,
    },
    people: { enabled: true, startedAt: '2026-11-20T09:30:00Z' },
    active: { day: '2026-12-07', daily: 14, weekly: 52, monthly: 1234 },
    series: [point('2026-12-06', 9), point('2026-12-07', 14)],
    newByWeek: [
      { week: '2026-11-23', people: 12 },
      { week: '2026-11-30', people: 7 },
    ],
    cohorts: [
      { week: '2026-11-23', people: 12, weeks: [9, null] },
      { week: '2026-11-30', people: 7, weeks: [6] },
    ],
    areas: [
      { area: '/docs', people: 40 },
      { area: '/settings/[id]', people: 6 },
    ],
    areasHidden: 3,
    ...overrides,
  };
}

export const ALL_REPORTS: ReadonlyArray<InsightsReportBody> = [
  traffic(),
  pages(),
  sources(),
  audience(),
  bots(),
  errors(),
  performance(),
  deploys(),
];
