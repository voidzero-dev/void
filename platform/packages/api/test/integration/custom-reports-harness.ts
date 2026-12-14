// Shared seeds and doubles for the Tier 2 custom report tests.
import { eq } from 'drizzle-orm';
import { vi } from 'vite-plus/test';
import { SCHEDULER_CALL_TIMEOUT_MS } from '../../src/analytics/custom-reports/scheduler-client.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../../src/analytics/insights/plan.ts';
import { InsightsScheduler } from '../../src/analytics/insights/scheduler.ts';
import { app } from '../../src/index.ts';
import { customReportRevisions, customReportRuns, customReports } from '../../src/schema.ts';
import type { TestEnv } from './helpers.ts';

type Db = TestEnv['db'];
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type SeededReport = { id: string; revisionId: string; projectId: string };

export const STATUS_SQL =
  'SELECT status, count() AS hits FROM requests GROUP BY status ORDER BY hits DESC';

function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

/** A revision of `reportId`; no decision unless one is given. */
export async function seedRevision(
  db: Db,
  projectId: string,
  reportId: string,
  options: Readonly<{
    sql?: string;
    tier?: string;
    windowSeconds?: number;
    sensitive?: Array<string>;
    decision?: 'auto';
    estimate?: Record<string, unknown>;
  }> = {},
): Promise<string> {
  const id = randomId('crv');
  await db.insert(customReportRevisions).values({
    id,
    project_id: projectId,
    report_id: reportId,
    void_sql: options.sql ?? STATUS_SQL,
    compiled_sql: '(seeded)',
    columns: [],
    sensitive_columns: options.sensitive ?? [],
    tier: options.tier ?? '1h',
    window_seconds: options.windowSeconds ?? 86_400,
    submitted_at: new Date(Date.now() - 30 * MINUTE_MS).toISOString(),
    estimate: options.estimate ?? null,
    decision: options.decision ?? null,
  });
  return id;
}

/**
 * A report seeded without the routes: active and approved (approved now, next
 * run at the next whole hour), or pending review with an estimate.
 */
export async function seedReport(
  db: Db,
  projectId: string,
  options: Readonly<{
    name?: string;
    state?: 'active' | 'pending';
    sql?: string;
    tier?: string;
    windowSeconds?: number;
    nextRunAt?: number;
    approvedAt?: number;
    sensitive?: Array<string>;
  }> = {},
): Promise<SeededReport> {
  const id = randomId('crp');
  const active = options.state !== 'pending';
  const tier = options.tier ?? '1h';
  const windowSeconds = options.windowSeconds ?? 86_400;
  await db.insert(customReports).values({
    id,
    project_id: projectId,
    name: options.name ?? id,
    state: active ? 'active' : 'pending',
    tier,
    window_seconds: windowSeconds,
    row_cap: 10_000,
    approved_at: active ? new Date(options.approvedAt ?? Date.now()).toISOString() : null,
    next_run_at: new Date(
      options.nextRunAt ?? Math.ceil(Date.now() / HOUR_MS) * HOUR_MS,
    ).toISOString(),
  });
  const estimate = {
    at: new Date(Date.now() - 20 * MINUTE_MS).toISOString(),
    runsPerDay: 24,
    windowSeconds,
    storedRows: 1200,
    represented: 2400,
    elapsedMs: 310,
    previewRows: 12,
    previewElapsedMs: 120,
  };
  const revisionId = await seedRevision(db, projectId, id, {
    ...options,
    tier,
    windowSeconds,
    ...(active ? { decision: 'auto' } : { estimate }),
  });
  await db
    .update(customReports)
    .set({
      current_revision_id: revisionId,
      ...(active ? { approved_revision_id: revisionId } : {}),
    })
    .where(eq(customReports.id, id));
  return { id, revisionId, projectId };
}

/** A finished run with one stored row of `/private/page`. */
export async function seedRun(
  db: Db,
  report: SeededReport,
  options: Readonly<{
    kind?: 'scheduled' | 'preview';
    windowTo?: number;
    sensitive?: boolean;
    startedAt?: number;
  }> = {},
): Promise<string> {
  const id = randomId('crr');
  const to = options.windowTo ?? Date.now();
  const started = new Date(options.startedAt ?? to).toISOString();
  await db.insert(customReportRuns).values({
    id,
    project_id: report.projectId,
    report_id: report.id,
    revision_id: report.revisionId,
    kind: options.kind ?? 'scheduled',
    window_from: new Date(to - DAY_MS).toISOString(),
    window_to: new Date(to).toISOString(),
    started_at: started,
    finished_at: started,
    status: 'ok',
    rows: 1,
    bytes: 40,
    sensitive: options.sensitive ?? false,
    estimated: true,
    result: {
      columns: [
        { name: 'path', type: 'string' },
        { name: 'hits', type: 'number' },
      ],
      rows: [['/private/page', 3]],
    },
  });
  return id;
}

/** An `INSIGHTS_SCHEDULER` binding whose stub answers with `fetch`. */
export function schedulerNamespace(fetch: Fetch) {
  return { idFromName: (name: string) => ({ name }), get: () => ({ fetch }) };
}

/**
 * The InsightsScheduler over in-memory `storage`, bound as
 * `bindings.INSIGHTS_SCHEDULER`.
 */
export function memoryScheduler(
  bindings: Record<string, unknown>,
  storage: Map<string, unknown>,
): InsightsScheduler {
  let alarm: number | null = null;
  const ctx = {
    storage: {
      get: async <T>(key: string) => structuredClone(storage.get(key)) as T | undefined,
      put: async (key: string, value: unknown) => {
        storage.set(key, structuredClone(value));
      },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        alarm = at;
      },
    },
  };
  const scheduler = new InsightsScheduler(ctx as unknown as DurableObjectState, bindings as never);
  bindings.INSIGHTS_SCHEDULER = schedulerNamespace(async (url, init) =>
    scheduler.fetch(new Request(url, init)),
  );
  return scheduler;
}

/** An admin dashboard request: a form POST when `fields` is given, else a GET. */
export async function adminFetch(
  bindings: Record<string, unknown>,
  cookie: string,
  path: string,
  fields?: Record<string, string>,
): Promise<Response> {
  const post =
    fields === undefined
      ? {}
      : {
          method: 'POST',
          headers: {
            Cookie: `admin_token=${cookie}`,
            Origin: 'http://localhost',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams(fields).toString(),
        };
  return app.fetch(
    new Request(`http://localhost${path}`, {
      headers: { Cookie: `admin_token=${cookie}` },
      redirect: 'manual',
      ...post,
    }),
    bindings,
  );
}

/**
 * Makes the 2 s scheduler call limit fire at once, so a test of a stalled
 * scheduler does not wait it out. `vi.restoreAllMocks` undoes it.
 */
export function fastSchedulerTimeout(): void {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    run: () => void,
    ms?: number,
    ...args: Array<unknown>
  ) => real(run, ms === SCHEDULER_CALL_TIMEOUT_MS ? 0 : ms, ...args)) as typeof setTimeout);
}
