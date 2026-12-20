import { sql } from 'drizzle-orm';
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
import { FAST_MAINTENANCE_KEY } from '../../src/fast-maintenance.ts';
import app, { FAST_CRON, scheduled } from '../../src/index.ts';
import { resources } from '../../src/schema.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createMockExecutionContext,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  skipOrphanSweepDelay,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const PLATFORM_BUCKET = 'void-platform-assets';
const OTHER_PROJECT_BUCKET = 'proj-other000000-storage';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  skipOrphanSweepDelay();
  await clearTables(env.db);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type FakeBucket = { objects: Set<string>; unfinishedUploads: number };

/**
 * Cloudflare's R2 REST API for the routes the platform calls. Like Cloudflare, it lists and
 * deletes at most 1,000 objects a call, and refuses to delete a bucket that holds an object or
 * an unfinished multipart upload, which its object list does not show.
 */
function fakeR2Api() {
  const buckets = new Map<string, FakeBucket>();
  const calls: Array<string> = [];
  const hooks: { afterList?: (bucket: FakeBucket) => void } = {};
  const handle = (url: URL, init: RequestInit | undefined): Response => {
    const method = init?.method ?? 'GET';
    const match = /\/r2\/buckets\/([^/]+)(\/objects)?$/.exec(url.pathname);
    if (!match) {
      return cfError('unknown route', 404);
    }
    const [, name, objectsPath] = match;
    calls.push(`${method} ${name}${objectsPath ?? ''}`);
    const bucket = buckets.get(name);
    if (!bucket) {
      return cfError('The specified bucket does not exist.', 404, 10_006);
    }
    if (!objectsPath && method === 'DELETE') {
      if (bucket.objects.size > 0 || bucket.unfinishedUploads > 0) {
        return cfError('The bucket you tried to delete is not empty.', 409, 10_008);
      }
      buckets.delete(name);
      return cfSuccess({});
    }
    if (objectsPath && method === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('per_page') ?? 20), 1000);
      const page = [...bucket.objects].slice(0, limit).map((key) => ({ key }));
      hooks.afterList?.(bucket);
      return cfSuccess(page);
    }
    if (objectsPath && method === 'DELETE') {
      const keys = JSON.parse(String(init?.body)) as Array<string>;
      if (keys.length === 0 || keys.length > 1000) {
        return cfError('Expected 1 to 1000 keys.', 400);
      }
      for (const key of keys) {
        bucket.objects.delete(key);
      }
      return cfSuccess(keys.map((key) => ({ key })));
    }
    return cfError('method not allowed', 405);
  };
  return {
    buckets,
    calls,
    hooks,
    seed(name: string, objects: number, unfinishedUploads = 0) {
      buckets.set(name, {
        objects: new Set(Array.from({ length: objects }, (_, index) => `uploads/${index}.jpg`)),
        unfinishedUploads,
      });
    },
    install() {
      mockCfApi();
      const forward = globalThis.fetch;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          return url.pathname.includes('/r2/buckets') ? handle(url, init) : forward(input, init);
        }),
      );
    },
  };
}

async function createProjectWithBucket(slug: string) {
  const user = await createTestUser(env.db, `${slug}-owner`);
  const project = await createTestProject(env.db, user.id, slug);
  const bucket = `${project.id}-storage`.toLowerCase().replaceAll('_', '-');
  await env.db.insert(resources).values({
    id: `res_${slug}`,
    project_id: project.id,
    type: 'r2',
    cf_id: bucket,
    binding_name: 'STORAGE',
  });
  return { user, project, bucket };
}

async function deleteProject(project: { id: string }, user: { jwt: string }) {
  const response = await app.fetch(
    new Request(`http://localhost/projects/${project.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${user.jwt}` },
    }),
    env,
  );
  return { status: response.status, body: await response.json<{ warnings?: Array<string> }>() };
}

async function bucketJobs() {
  const { rows } = await env.db.execute<{
    target: string;
    attempts: number;
    last_error: string | null;
  }>(sql`
    SELECT target, attempts, last_error FROM project_cleanup_jobs
    WHERE payload->>'type' = 'r2' ORDER BY target
  `);
  return rows;
}

function runScheduledCleanup() {
  return scheduled(
    { cron: FAST_CRON, scheduledTime: Date.now() } as ScheduledController,
    env as unknown as Parameters<typeof scheduled>[1],
    createMockExecutionContext(),
  );
}

/** Makes every waiting cleanup job due, as the next scheduled run after its delay would. */
async function makeJobsDue(): Promise<void> {
  await env.db.execute(sql`UPDATE project_cleanup_jobs SET next_attempt_at = now()`);
}

/** Runs scheduled cleanup until no bucket job is left, and returns the R2 calls of each run. */
async function runBucketJobs(r2: ReturnType<typeof fakeR2Api>, maxRuns: number) {
  const runs: Array<Array<string>> = [];
  while ((await bucketJobs()).length > 0) {
    if (runs.length === maxRuns) {
      throw new Error(`Buckets left after ${maxRuns} runs: ${JSON.stringify(await bucketJobs())}`);
    }
    r2.calls.length = 0;
    await runScheduledCleanup();
    runs.push([...r2.calls]);
    await makeJobsDue();
  }
  return runs;
}

describe('A deleted project’s R2 bucket', () => {
  it('is emptied and deleted over bounded runs, and no other bucket is touched', async () => {
    const { user, project, bucket } = await createProjectWithBucket('photos');
    const r2 = fakeR2Api();
    r2.seed(bucket, 45_500);
    r2.seed(OTHER_PROJECT_BUCKET, 3);
    r2.seed(PLATFORM_BUCKET, 3);
    r2.install();

    const deleted = await deleteProject(project, user);

    expect(deleted.status).toBe(200);
    expect(deleted.body.warnings).toBeUndefined();

    const runs = await runBucketJobs(r2, 5);

    expect(r2.buckets.has(bucket)).toBe(false);
    expect(runs.length).toBeGreaterThan(1);
    expect(Math.max(...runs.map((calls) => calls.length))).toBeLessThanOrEqual(100);
    expect(runs.flat().filter((call) => !call.includes(bucket))).toEqual([]);
    expect(r2.buckets.get(OTHER_PROJECT_BUCKET)?.objects.size).toBe(3);
    expect(r2.buckets.get(PLATFORM_BUCKET)?.objects.size).toBe(3);
  });

  it('deletes files that arrive while it is being emptied', async () => {
    const { user, project, bucket } = await createProjectWithBucket('late');
    const r2 = fakeR2Api();
    r2.seed(bucket, 3);
    r2.install();
    let late = 0;
    r2.hooks.afterList = ({ objects }) => {
      if (late < 2) {
        late += 1;
        objects.add(`late/${late}.jpg`);
      }
    };
    await deleteProject(project, user);

    await runBucketJobs(r2, 1);

    expect(r2.buckets.has(bucket)).toBe(false);
  });

  it('waits for Cloudflare to abort an unfinished multipart upload', async () => {
    const { user, project, bucket } = await createProjectWithBucket('video');
    const r2 = fakeR2Api();
    r2.seed(bucket, 3, 1);
    r2.install();
    await deleteProject(project, user);

    await runScheduledCleanup();

    // The files are gone; the bucket is retried hourly and reports no failure.
    expect(r2.buckets.get(bucket)?.objects.size).toBe(0);
    const { rows } = await env.db.execute<{ last_error: string | null; minutes: number }>(sql`
      SELECT last_error, round(extract(epoch FROM next_attempt_at - now()) / 60)::int AS minutes
      FROM project_cleanup_jobs WHERE payload->>'type' = 'r2'
    `);
    expect(rows).toEqual([{ last_error: null, minutes: 60 }]);

    r2.seed(bucket, 0);
    await makeJobsDue();
    await runBucketJobs(r2, 1);

    expect(r2.buckets.has(bucket)).toBe(false);
  });

  it('works through several buckets without waiting for the hourly run', async () => {
    const r2 = fakeR2Api();
    const buckets: Array<string> = [];
    for (const slug of ['first', 'second', 'third']) {
      const { user, project, bucket } = await createProjectWithBucket(slug);
      r2.seed(bucket, 3);
      r2.install();
      await deleteProject(project, user);
      buckets.push(bucket);
    }
    const armed: Array<boolean> = [];
    for (let run = 0; run < buckets.length; run++) {
      // Older than the refresh interval, so a run that has more to do renews it.
      await env.ROUTING.put(FAST_MAINTENANCE_KEY, new Date(0).toISOString());
      await runScheduledCleanup();
      armed.push((await env.ROUTING.get(FAST_MAINTENANCE_KEY)) !== new Date(0).toISOString());
    }

    expect(buckets.filter((bucket) => r2.buckets.has(bucket))).toEqual([]);
    expect(armed).toEqual([true, true, false]);
  });

  it('recovers a deletion that an earlier platform version left failing', async () => {
    const bucket = 'proj-old000000-storage';
    const r2 = fakeR2Api();
    r2.seed(bucket, 3);
    r2.install();
    await env.db.execute(sql`
      INSERT INTO project_cleanup_jobs (target, project_id, kind, payload, attempts, last_error)
      VALUES (
        ${`cf-resource:proj_old000000:r2:${bucket}`}, 'proj_old000000', 'cf-resource',
        ${JSON.stringify({ type: 'r2', cfId: bucket })}::jsonb, 400,
        'The bucket you tried to delete is not empty.'
      )
    `);
    await env.ROUTING.put(FAST_MAINTENANCE_KEY, new Date().toISOString());

    await runBucketJobs(r2, 1);

    expect(r2.buckets.has(bucket)).toBe(false);
  });
});
