import { eq } from 'drizzle-orm';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vite-plus/test';
import { FAST_MAINTENANCE_KEY } from '../../src/fast-maintenance.ts';
import { FAST_CRON, scheduled } from '../../src/index.ts';
import { platformSettings, projects, users } from '../../src/schema.ts';
import { REASON_REQUESTS_EXCEEDED } from '../../src/suspension.ts';
import { setupEnv, teardownEnv, clearTables } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { createUsageCounterFixture } from './usage-counter-fixture.ts';

// Cloudflare rejects KV operations and subrequests past these per-invocation
// limits. KV operations count as subrequests too.
const KV_LIMIT = 1000;
const SUBREQUEST_LIMIT = 1000;

// Enough single-project users that one hourly pass over all of them needs more
// than the invocation's KV operations (two per user before this change).
const MANY_USERS = 550;
// Seeding and visiting that many users takes several seconds.
const SCALE_TIMEOUT_MS = 60_000;

const mockCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
});

type Usage = { kv: number; subrequests: number; writes: Array<string> };

type KvOperation = 'get' | 'getWithMetadata' | 'put' | 'delete' | 'list';

/** The routing namespace, reporting each operation before it runs. */
function observedRouting(observe: (operation: KvOperation, key: string) => void): KVNamespace {
  const kv = env.ROUTING;
  return {
    get: async (key: string, type?: 'text' | 'json') => {
      observe('get', key);
      return type === 'json' ? kv.get(key, 'json') : kv.get(key);
    },
    getWithMetadata: async (key: string) => {
      observe('getWithMetadata', key);
      return kv.getWithMetadata(key);
    },
    put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
      observe('put', key);
      await kv.put(key, value, options);
    },
    delete: async (key: string) => {
      observe('delete', key);
      await kv.delete(key);
    },
    list: async (options?: KVNamespaceListOptions) => {
      observe('list', options?.prefix ?? '');
      return kv.list(options);
    },
  } as unknown as KVNamespace;
}

/** Bindings for one invocation, which fail like Cloudflare once a limit is spent. */
function limitedBindings(usageCounter: DurableObjectNamespace): {
  bindings: Parameters<typeof scheduled>[1];
  usage: Usage;
} {
  const usage: Usage = { kv: 0, subrequests: 0, writes: [] };
  const spendSubrequest = () => {
    if (++usage.subrequests > SUBREQUEST_LIMIT) {
      throw new Error('Too many subrequests by single Worker invocation.');
    }
  };
  const routing = observedRouting((operation, key) => {
    if (++usage.kv > KV_LIMIT) {
      throw new Error('Too many API requests by single Worker invocation.');
    }
    spendSubrequest();
    if (operation === 'put' || operation === 'delete') {
      usage.writes.push(`${operation} ${key}`);
    }
  });
  const counter = {
    idFromName: (name: string) => usageCounter.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = usageCounter.get(id);
      return {
        fetch: async (request: Request) => {
          spendSubrequest();
          return stub.fetch(request);
        },
      };
    },
  } as unknown as DurableObjectNamespace;
  return {
    bindings: {
      HYPERDRIVE: env.HYPERDRIVE as unknown as Hyperdrive,
      ISR_CACHE: env.ISR_CACHE,
      ROUTING: routing,
      STATIC_ASSETS: env.STATIC_ASSETS,
      STATIC_ASSETS_R2: env.STATIC_ASSETS_R2,
      DISPATCH: env.DISPATCH,
      CF_API_TOKEN: env.CF_API_TOKEN,
      CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
      CF_ZONE_ID: env.CF_ZONE_ID,
      JWT_SECRET: env.JWT_SECRET,
      EMAIL_SIGNING_SECRET: env.EMAIL_SIGNING_SECRET,
      PROJECT_SECRET_KEYS_JSON: env.PROJECT_SECRET_KEYS_JSON,
      PROJECT_SECRET_ACTIVE_KEY_VERSION: env.PROJECT_SECRET_ACTIVE_KEY_VERSION,
      USAGE_COUNTER: counter,
      CRON_SCHEDULER: env.CRON_SCHEDULER,
      ERROR_ALERT_MONITOR: env.ERROR_ALERT_MONITOR,
      SANDBOX_CONCURRENCY_COUNTER: env.SANDBOX_CONCURRENCY_COUNTER,
      SECURITY_SCAN_SCHEDULER: env.SECURITY_SCAN_SCHEDULER,
      BUILD_SCHEDULER: env.BUILD_SCHEDULER,
      BUILD_MANAGER: env.BUILD_MANAGER,
      BUILD_MANAGER_LARGE: env.BUILD_MANAGER_LARGE,
      CRON_FIRES_QUEUE: { send: async () => {}, sendBatch: async () => {} },
    } as unknown as Parameters<typeof scheduled>[1],
    usage,
  };
}

/** The routing namespace a counter sees, recording its writes. */
function recordingRouting(writes: Array<string>): KVNamespace {
  return observedRouting((operation, key) => {
    if (operation === 'put' || operation === 'delete') {
      writes.push(`${operation} ${key}`);
    }
  });
}

type RolloverReply = Readonly<{
  rolled: boolean;
  unsuspendRequests: boolean;
  requestsSuspended: boolean;
}>;

/** A counter that records `/init` per user and answers `/rollover` per user. */
function recordingCounter(replies: ReadonlyMap<string, RolloverReply> = new Map()): {
  namespace: DurableObjectNamespace;
  inits: Map<string, number>;
} {
  const inits = new Map<string, number>();
  const namespace = {
    idFromName: (name: string) => ({ toString: () => name }),
    get: (id: { toString(): string }) => ({
      fetch: async (request: Request) => {
        const userId = id.toString();
        if (new URL(request.url).pathname === '/init') {
          inits.set(userId, (inits.get(userId) ?? 0) + 1);
          return Response.json({ ok: true });
        }
        return Response.json(
          replies.get(userId) ?? {
            rolled: false,
            unsuspendRequests: false,
            requestsSuspended: false,
          },
        );
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { namespace, inits };
}

/** Bulk-insert single-project users whose routes already carry their owner. */
async function seedUsers(count: number, prefix = 'roll'): Promise<Array<string>> {
  const ids = Array.from(
    { length: count },
    (_, i) => `user_${prefix}${String(i).padStart(5, '0')}`,
  );
  for (let start = 0; start < count; start += 500) {
    const chunk = ids.slice(start, start + 500);
    await env.db
      .insert(users)
      .values(
        chunk.map((id) => ({ id, provider: 'github', provider_id: id, login: id, plan: 'free' })),
      );
    await env.db
      .insert(projects)
      .values(chunk.map((id) => ({ id: projectIdFor(id), user_id: id, slug: slugFor(id) })));
  }
  for (const id of ids) {
    await env.ROUTING.put(
      slugFor(id),
      JSON.stringify({ workerName: 'w', projectId: projectIdFor(id), userId: id, version: 'd' }),
    );
  }
  return ids;
}

function slugFor(userId: string): string {
  return userId.replace('user_', '').replaceAll('_', '-');
}

/** Same shape as generateId('proj'): `proj_` and twelve characters. */
function projectIdFor(userId: string): string {
  return `proj_${userId.slice(-12).replaceAll('_', 'x').padStart(12, 'x')}`;
}

function hourly(): ScheduledController {
  return { cron: '0 * * * *', scheduledTime: Date.now() } as ScheduledController;
}

function fast(): ScheduledController {
  return { cron: FAST_CRON, scheduledTime: Date.now() } as ScheduledController;
}

describe('scheduled() usage rollover at scale', () => {
  it(
    'reaches every user within the invocation limits, continuing on the fast tier',
    async () => {
      const ids = await seedUsers(MANY_USERS);
      const { namespace, inits } = recordingCounter();
      const peak = { kv: 0, subrequests: 0 };
      const run = async (controller: ScheduledController) => {
        const { bindings, usage } = limitedBindings(namespace);
        await scheduled(controller, bindings, mockCtx);
        peak.kv = Math.max(peak.kv, usage.kv);
        peak.subrequests = Math.max(peak.subrequests, usage.subrequests);
      };

      await run(hourly());
      let fastTicks = 0;
      while ((await env.ROUTING.get(FAST_MAINTENANCE_KEY)) !== null && fastTicks < 20) {
        await run(fast());
        fastTicks++;
      }
      // The next hour must not repeat or skip anyone either.
      await run(hourly());

      const missed = ids.filter((id) => !inits.has(id));
      expect(missed.length, `first missed user: ${missed[0]}`).toBe(0);
      expect([...inits.values()].every((count) => count === 1)).toBe(true);
      expect(peak.kv).toBeLessThanOrEqual(KV_LIMIT);
      expect(peak.subrequests).toBeLessThanOrEqual(SUBREQUEST_LIMIT);
      expect(fastTicks).toBeGreaterThan(0);
    },
    SCALE_TIMEOUT_MS,
  );

  it(
    'lifts a request suspension after the period resets, even for the last user by id',
    async () => {
      await seedUsers(MANY_USERS);
      const [late] = await seedUsers(1, 'zzzz');
      await env.db
        .update(users)
        .set({ suspended_reason: REASON_REQUESTS_EXCEEDED })
        .where(eq(users.id, late));
      await env.ROUTING.put(
        slugFor(late),
        JSON.stringify({
          workerName: 'w',
          projectId: projectIdFor(late),
          userId: late,
          version: 'd',
          suspended: REASON_REQUESTS_EXCEEDED,
        }),
      );
      const { namespace } = recordingCounter(
        new Map([[late, { rolled: true, unsuspendRequests: true, requestsSuspended: false }]]),
      );

      const { bindings } = limitedBindings(namespace);
      await scheduled(hourly(), bindings, mockCtx);

      const route = (await env.ROUTING.get(slugFor(late), 'json')) as Record<string, unknown>;
      expect(route.suspended).toBeUndefined();
      const [row] = await env.db
        .select({ reason: users.suspended_reason })
        .from(users)
        .where(eq(users.id, late));
      expect(row?.reason).toBeNull();
    },
    SCALE_TIMEOUT_MS,
  );

  it('retries a failed route unsuspension on the next hourly pass', async () => {
    const [id] = await seedUsers(1, 'retry');
    const slug = slugFor(id);
    const period = '2026-01-01T00:00:00.000Z';
    await env.db
      .update(users)
      .set({ billing_cycle_start: period, suspended_reason: REASON_REQUESTS_EXCEEDED })
      .where(eq(users.id, id));
    const counter = createUsageCounterFixture(
      limitedBindings(recordingCounter().namespace).bindings,
      {
        [id]: {
          ownerUserId: id,
          billingPeriodStart: period,
          requestsSuspended: true,
          projectSlugs: { [projectIdFor(id)]: slug },
        },
      },
    );
    const { bindings } = limitedBindings(counter);
    const route = () => env.ROUTING.get<{ suspended?: string }>(slug, 'json');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-01-31T23:00:00Z');
      await scheduled(hourly(), bindings, mockCtx);
      expect((await route())?.suspended).toBe(REASON_REQUESTS_EXCEEDED);

      vi.setSystemTime('2026-02-01T00:00:00Z');
      const unavailable = observedRouting((op, key) => {
        if (op === 'put' && key === slug) {
          throw new Error('KV unavailable');
        }
      });
      await scheduled(hourly(), { ...bindings, ROUTING: unavailable }, mockCtx);
      expect((await route())?.suspended).toBe(REASON_REQUESTS_EXCEEDED);

      vi.setSystemTime('2026-02-01T01:00:00Z');
      await scheduled(hourly(), bindings, mockCtx);
      const recovered = await route();
      expect(recovered).toMatchObject({ projectId: projectIdFor(id) });
      expect(recovered).not.toHaveProperty('suspended');
      const [owner] = await env.db.select().from(users).where(eq(users.id, id));
      expect(owner.suspended_reason).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not rewrite routing or policy keys on the first run after an upgrade', async () => {
    const ids = await seedUsers(4);
    // Routing and usage-policy keys of the seeded projects, not other maintenance markers.
    const projectKeys = new Set(ids.flatMap((id) => [slugFor(id), projectIdFor(id)]));
    const ofProjects = (writes: ReadonlyArray<string>) =>
      writes.filter((write) => [...projectKeys].some((key) => write.endsWith(key)));
    const counterWrites: Array<string> = [];
    const counter = createUsageCounterFixture({
      ...limitedBindings(recordingCounter().namespace).bindings,
      ROUTING: recordingRouting(counterWrites),
    });
    // Converge KV as an existing installation's earlier hourly runs did.
    await scheduled(hourly(), limitedBindings(counter).bindings, mockCtx);

    // An upgraded installation has no saved sweep state yet.
    await env.db.delete(platformSettings);
    counterWrites.length = 0;
    const { bindings, usage } = limitedBindings(counter);
    await scheduled(hourly(), bindings, mockCtx);

    // The pass still ran: each user's counter was initialized again.
    expect(usage.subrequests).toBeGreaterThanOrEqual(8);
    expect(ofProjects(usage.writes)).toEqual([]);
    expect(ofProjects(counterWrites)).toEqual([]);
  });

  it('visits suspended users hourly and everyone else daily', async () => {
    const [active, suspended] = await seedUsers(2);
    await env.db
      .update(users)
      .set({ suspended_reason: REASON_REQUESTS_EXCEEDED })
      .where(eq(users.id, suspended));
    const { namespace, inits } = recordingCounter(
      new Map([[suspended, { rolled: false, unsuspendRequests: false, requestsSuspended: true }]]),
    );
    const run = () => scheduled(hourly(), limitedBindings(namespace).bindings, mockCtx);
    /** Move the saved pass starts back, as if that much time had passed. */
    const rewind = async (pass: 'suspended' | 'full', ms: number) => {
      const [row] = await env.db
        .select({ value: platformSettings.value })
        .from(platformSettings)
        .where(eq(platformSettings.key, 'usage_rollover'));
      const state = row.value as Record<string, { startedAt: string }>;
      state[pass].startedAt = new Date(Date.parse(state[pass].startedAt) - ms).toISOString();
      await env.db
        .update(platformSettings)
        .set({ value: state })
        .where(eq(platformSettings.key, 'usage_rollover'));
    };

    // The first run starts both passes; the suspended user is in both.
    await run();
    expect(Object.fromEntries(inits)).toEqual({ [active]: 1, [suspended]: 2 });

    // Within the hour, neither pass starts again.
    await run();
    expect(Object.fromEntries(inits)).toEqual({ [active]: 1, [suspended]: 2 });

    // An hour later only the suspended pass runs.
    await rewind('suspended', 60 * 60 * 1000);
    await run();
    expect(Object.fromEntries(inits)).toEqual({ [active]: 1, [suspended]: 3 });

    // A day later the full pass runs again.
    await rewind('full', 24 * 60 * 60 * 1000);
    // Routing KV outlives each test; drop a marker an earlier one armed.
    await env.ROUTING.delete(FAST_MAINTENANCE_KEY);
    await run();
    expect(inits.get(active)).toBe(2);
    // A completed pass leaves the two-minute tier idle.
    expect(await env.ROUTING.get(FAST_MAINTENANCE_KEY)).toBeNull();
  });
});
