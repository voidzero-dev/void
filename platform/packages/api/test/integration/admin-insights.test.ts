// The Insights admin pages (/admin/insights, /admin/insights/reports), the Plans
// "Insights caps" section and the project Insights section: SSR through the API
// app with an admin cookie, against real Postgres and an in-memory scheduler.
import { eq } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { INSIGHTS_CAPS_SETTING } from '../../src/analytics/custom-reports/caps.ts';
import { emptyTier2Counts } from '../../src/analytics/custom-reports/runner.ts';
import { INSIGHTS_CAPACITY_SETTING } from '../../src/analytics/insights/capacity.ts';
import { HOUR_MS, MINUTE_MS, newShard } from '../../src/analytics/insights/plan.ts';
import { InsightsScheduler, emptyInsightsState } from '../../src/analytics/insights/scheduler.ts';
import type { InsightsState, InsightsTickReport } from '../../src/analytics/insights/scheduler.ts';
import { app } from '../../src/index.ts';
import { getPlatformSetting } from '../../src/platform-settings.ts';
import {
  customReportRevisions,
  customReportRuns,
  customReports,
  insightCore,
  operatorEvents,
} from '../../src/schema.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let cookie: string;

const HOUR = Date.UTC(2026, 11, 14, 10);
const NOW = HOUR + 4 * MINUTE_MS;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const admin = await createTestUser(
    env.db,
    'insights-admin',
    'github',
    undefined,
    'free',
    'admin',
  );
  cookie = admin.adminJwt;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** SSR text without React's text separators. */
function text(html: string): string {
  return html.replaceAll('<!-- -->', '').replaceAll('&#x27;', "'");
}

/** The value attribute of the input named `name` (hand-parsed, first match). */
function inputValue(html: string, name: string): string | null {
  const at = html.indexOf(`name="${name}"`);
  if (at === -1) {
    return null;
  }
  const start = html.lastIndexOf('<input', at);
  const end = html.indexOf('>', at);
  const tag = html.slice(start, end);
  const key = 'value="';
  const from = tag.indexOf(key);
  return from === -1 ? null : tag.slice(from + key.length, tag.indexOf('"', from + key.length));
}

async function get(path: string, bindings: Record<string, unknown> = env): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      headers: { Cookie: `admin_token=${cookie}` },
      redirect: 'manual',
    }),
    bindings,
  );
}

async function page(path: string, bindings: Record<string, unknown> = env): Promise<string> {
  const response = await get(path, bindings);
  expect([path, response.status]).toEqual([path, 200]);
  return text(await response.text());
}

async function post(
  path: string,
  fields: Record<string, string>,
  bindings: Record<string, unknown> = env,
): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        Cookie: `admin_token=${cookie}`,
        Origin: 'http://localhost',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields).toString(),
      redirect: 'manual',
    }),
    bindings,
  );
}

function lane(ok: number, failed = 0) {
  return { ok, failed };
}

function tick(overrides: Partial<InsightsTickReport> = {}): InsightsTickReport {
  return {
    at: HOUR + 2 * MINUTE_MS,
    boundary: HOUR,
    calls: 9,
    windowCalls: 12,
    plannedPeak: 31,
    overSoftCap: false,
    held: null,
    core: lane(2),
    settle: lane(1),
    dims: lane(5, 1),
    daily: lane(0),
    provisional: lane(0),
    newProjects: lane(1),
    boost: lane(0),
    catchUp: lane(3),
    tier2: { ...emptyTier2Counts(), ok: 2, calls: 2 },
    rowsWritten: 140,
    splits: 1,
    degradeStep: 0,
    tiers: { core: '5m', d1d4: '1h', d5: '30m', bundleSlots: 10 },
    ...overrides,
  };
}

/** The InsightsScheduler with in-memory storage, bound as INSIGHTS_SCHEDULER. */
function scheduler(state: InsightsState): Record<string, unknown> {
  const storage = new Map<string, unknown>([['insights:state', state]]);
  const ctx = {
    storage: {
      get: async <T>(key: string) => structuredClone(storage.get(key)) as T | undefined,
      put: async (key: string, value: unknown) => {
        storage.set(key, structuredClone(value));
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
  };
  const bindings: Record<string, unknown> = { ...env };
  const instance = new InsightsScheduler(ctx as unknown as DurableObjectState, bindings as never);
  bindings.INSIGHTS_SCHEDULER = {
    idFromName: (name: string) => ({ name }),
    get: () => ({
      fetch: async (input: string, init?: RequestInit) => instance.fetch(new Request(input, init)),
    }),
  };
  return bindings;
}

function stateWithTick(overrides: Partial<InsightsState> = {}): InsightsState {
  const state = emptyInsightsState();
  state.shards = [
    { ...newShard({ lo: null, hi: 'proj_5' }), coreThrough: HOUR - 5 * MINUTE_MS },
    { ...newShard({ lo: 'proj_5', hi: null }), coreThrough: HOUR - 5 * MINUTE_MS },
  ];
  state.lastTick = tick();
  state.drift = [[HOUR - 2 * HOUR_MS, 0.004]];
  return { ...state, ...overrides };
}

async function seedReport(
  projectId: string,
  options: Readonly<{
    name: string;
    state: 'pending' | 'active';
    paused?: 'admin' | 'owner';
    approved?: boolean;
  }>,
): Promise<{ id: string; revisionId: string }> {
  const id = `crp_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const revisionId = `crv_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const approved = options.approved ?? options.state === 'active';
  await env.db.insert(customReports).values({
    id,
    project_id: projectId,
    name: options.name,
    state: options.state,
    tier: '1h',
    window_seconds: 7 * 86_400,
    row_cap: 10_000,
    paused_reason: options.paused ?? null,
    next_run_at: new Date(HOUR + HOUR_MS).toISOString(),
  });
  await env.db.insert(customReportRevisions).values({
    id: revisionId,
    project_id: projectId,
    report_id: id,
    void_sql: 'SELECT status, count() AS hits FROM requests GROUP BY status',
    compiled_sql: 'SELECT blob5 AS c1 , SUM ( _sample_interval ) AS c2 FROM void_requests',
    columns: [],
    sensitive_columns: [],
    tier: '1h',
    window_seconds: 7 * 86_400,
    submitted_at: new Date(NOW - 30 * MINUTE_MS).toISOString(),
    estimate:
      options.state === 'pending'
        ? {
            at: new Date(NOW - 20 * MINUTE_MS).toISOString(),
            runsPerDay: 24,
            windowSeconds: 7 * 86_400,
            storedRows: 1200,
            represented: 2400,
            elapsedMs: 310,
            previewRows: 12,
            previewElapsedMs: 120,
          }
        : null,
    decision: approved ? 'auto' : null,
  });
  await env.db
    .update(customReports)
    .set({
      current_revision_id: revisionId,
      ...(approved ? { approved_revision_id: revisionId } : {}),
    })
    .where(eq(customReports.id, id));
  return { id, revisionId };
}

describe('/admin/insights', () => {
  it('shows the saved settings and an upgrade note when the runtime has no scheduler', async () => {
    const html = await page('/admin/insights');
    expect(html).toContain('This runtime has no Insights scheduler');
    expect(html).toContain('void platform upgrade');
    // The capacity form holds the hosted defaults.
    expect(html).toContain('action="/admin/insights/settings"');
    expect(inputValue(html, 'scheduledWindow')).toBe('150');
    expect(inputValue(html, 'insightsSoftCap')).toBe('80');
    // The nav links the page next to Security.
    expect(html).toContain('href="/admin/insights"');
  });

  it('shows the last tick, lag, shards, drift and the capacity meter from the scheduler', async () => {
    const html = await page('/admin/insights', scheduler(stateWithTick()));
    expect(html).toContain('Last tick');
    expect(html).toContain('9 calls · 140 rows written');
    // CORE watermark 09:55 against 10:04: 9 minutes behind.
    expect(html).toContain('Requests 9 min behind');
    expect(html).toContain('2 · 10 bundle slots · 1 splits in the last tick');
    expect(html).toContain('0.40% for the hour from 08:00 UTC');
    expect(html).toContain('Degrade step');
    expect(html).toContain('none');
    // The meter: planned peak and actual calls against the 150 window, by lane.
    expect(html).toContain('Planned peak 31 of a 80-call soft cap');
    expect(html).toContain('actual 12 (12 Insights, 0 custom reports)');
    expect(html).toContain('No Ratelimit headers; fixed cap of 75 calls per tick.');
    expect(html).toContain('Hourly bundle (SETTLE and lists)');
    expect(html).toContain('Catch-up and backfill');
  });

  it('names the degrade steps, the ratelimit header and a rate-limit pause', async () => {
    const state = stateWithTick({
      degradeStep: 2,
      pausedUntil: NOW + 20 * MINUTE_MS,
      ratelimit: { header: '"default";r=1180;t=1', remaining: 1180, at: NOW },
    });
    state.lastTick = tick({ overSoftCap: true, held: 'budget', degradeStep: 2 });
    const html = await page('/admin/insights', scheduler(state));
    expect(html).toContain('step 2 of 4: lists every 1h, requests every 15m');
    expect(html).toContain('Ratelimit remaining: 1180');
    expect(html).toContain('rate limited by Cloudflare until 10:24 UTC');
    expect(html).toContain('Over soft cap');
    expect(html).toContain('the 5-minute scheduled window was full');
  });

  it('saves the capacity form, and the page and the scheduler read the new values', async () => {
    const bindings = scheduler(stateWithTick());
    const fields = {
      scheduledWindow: '120',
      insightsSoftCap: '60',
      boostCap: '10',
      tier2Per5Min: '30',
      tier2PerDay: '5000',
      catchupPer5Min: '10',
      bundleSlots: '11',
      coreDailyRetentionDays: '91',
      coreTier: '15m',
      d1d4Tier: '1h',
      d5Tier: '1h',
      shardSize: '',
      deployBoost: 'yes',
    };
    const response = await post('/admin/insights/settings', fields, bindings);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/insights');
    expect(await getPlatformSetting(env.db, INSIGHTS_CAPACITY_SETTING)).toMatchObject({
      scheduledWindow: 120,
      coreTier: '15m',
      bundleSlots: 11,
      autoApprove: false,
      paused: false,
    });
    const html = await page('/admin/insights', bindings);
    expect(inputValue(html, 'scheduledWindow')).toBe('120');
    // The poke handed the capacity to the scheduler, so its meter uses the new window.
    expect(html).toContain('against the 120-call scheduled window');
    expect(html).toContain('fixed cap of 60 calls per tick');
  });
});

describe('/admin/insights/reports', () => {
  it('lists pending revisions with their SQL, estimate and owner usage, and approved reports', async () => {
    const owner = await createTestUser(env.db, 'report-owner', 'github', undefined, 'free');
    const project = await createTestProject(env.db, owner.id, 'docs-site');
    const pending = await seedReport(project.id, { name: 'status codes', state: 'pending' });
    const running = await seedReport(project.id, { name: 'by host', state: 'active' });

    const html = await page('/admin/insights/reports');
    expect(html).toContain('Waiting for review (1)');
    expect(html).toContain('docs-site / status codes');
    expect(html).toContain(pending.revisionId);
    expect(html).toContain('SELECT status, count() AS hits FROM requests GROUP BY status');
    expect(html).toContain('Compiled SQL');
    expect(html).toContain('24 runs a day · 1,200 stored rows read (2,400 requests) · 310 ms');
    // The hosted free plan allows 2 running reports at 1h or 1d.
    expect(html).toContain('report-owner (free): 1 of 2 running reports');
    expect(html).toContain('tiers 1h, 1d');
    expect(html).toContain(
      `action="/admin/insights/reports/${pending.id}/revisions/${pending.revisionId}/approve"`,
    );
    expect(html).toContain(
      `action="/admin/insights/reports/${pending.id}/revisions/${pending.revisionId}/reject"`,
    );
    expect(html).toContain('Approved reports (1)');
    expect(html).toContain(`action="/admin/insights/reports/${running.id}/pause"`);
  });

  it('approves from the queue form and the report leaves the queue', async () => {
    const owner = await createTestUser(env.db, 'report-owner', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, owner.id, 'docs-site');
    const pending = await seedReport(project.id, { name: 'status codes', state: 'pending' });
    const response = await post(
      `/admin/insights/reports/${pending.id}/revisions/${pending.revisionId}/approve`,
      { tier: '1h', window: '7d', rowCap: '10000' },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/insights/reports');
    const html = await page('/admin/insights/reports');
    expect(html).toContain('Waiting for review (0)');
    expect(html).toContain('No reports are waiting.');
    expect(html).toContain('Approved reports (1)');
  });
});

describe('Plans: Insights caps', () => {
  it('shows each plan’s caps and saves an unticked deploy boost', async () => {
    const html = await page('/admin/config/plans');
    expect(html).toContain('id="plans:insights-caps"');
    expect(html).toContain('Insights caps');
    expect(html).toContain('action="/admin/insights/caps"');
    expect(html).toContain('name="planId" value="free"');

    const response = await post('/admin/insights/caps', {
      planId: 'free',
      boostField: 'yes',
      reports: '3',
      runsPerDay: '72',
      previewsPerHour: '10',
      submitsPerHour: '5',
      'tier:1h': 'yes',
      'tier:1d': 'yes',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      `/admin/config/plans#${encodeURIComponent(INSIGHTS_CAPS_SETTING)}`,
    );
    expect(await getPlatformSetting(env.db, INSIGHTS_CAPS_SETTING)).toMatchObject({
      free: { reports: 3, runsPerDay: 72, tiers: ['1h', '1d'], boost: false },
    });
  });
});

describe('project Insights section', () => {
  it('shows stored rows, the reports and owner usage, and pauses back to the project', async () => {
    const owner = await createTestUser(env.db, 'report-owner', 'github', undefined, 'free');
    const project = await createTestProject(env.db, owner.id, 'docs-site');
    await env.db.insert(insightCore).values(
      [HOUR - 10 * MINUTE_MS, HOUR - 5 * MINUTE_MS].map((at) => ({
        project_id: project.id,
        grain: '5m' as const,
        bucket_start: new Date(at).toISOString(),
        type: 'ssr',
        deploy_id: 'dpl_live',
        requests: 10,
        latency_bins: [],
      })),
    );
    const report = await seedReport(project.id, { name: 'status codes', state: 'active' });
    await env.db.insert(customReportRuns).values({
      id: `crr_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`,
      project_id: project.id,
      report_id: report.id,
      revision_id: report.revisionId,
      kind: 'scheduled',
      window_from: new Date(HOUR - 7 * 86_400_000).toISOString(),
      window_to: new Date(HOUR).toISOString(),
      started_at: new Date(HOUR + MINUTE_MS).toISOString(),
      status: 'ok',
    });

    const html = await page(`/admin/projects/${project.id}`);
    expect(html).toContain('id="insights"');
    expect(html).toContain('2 request rows · 0 list rows · 0 30d/90d lists');
    expect(html).toContain('status codes');
    expect(html).toContain('ok · ');
    expect(html).toContain('report-owner (free): 1 of 2 running reports');
    expect(html).toContain(`action="/admin/insights/reports/${report.id}/pause"`);
    expect(html).toContain('name="back" value="project"');

    const paused = await post(`/admin/insights/reports/${report.id}/pause`, { back: 'project' });
    expect(paused.status).toBe(302);
    expect(paused.headers.get('location')).toBe(`/admin/projects/${project.id}#insights`);
    const [row] = await env.db.select().from(customReports).where(eq(customReports.id, report.id));
    expect(row?.paused_reason).toBe('admin');
    expect((await env.db.select().from(operatorEvents)).map((event) => event.action)).toContain(
      `insights/reports/${report.id}/pause`,
    );
    expect(await page(`/admin/projects/${project.id}`)).toContain(
      `action="/admin/insights/reports/${report.id}/resume"`,
    );
  });
});
