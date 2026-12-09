import { createDefaultPlanCatalog } from '@void/platform/plans';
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
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { writePlanCatalog } from '../../src/plans.ts';
import { deriveProxyInternalAuth } from '../../src/proxy-token.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
  JWT_SECRET,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { createUsageCounterFixture } from './usage-counter-fixture.ts';

let env: TestEnv;
beforeAll(async () => {
  env = await setupEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
});
afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await teardownEnv();
});

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

async function limitFreePlan(limit: number): Promise<void> {
  const catalog = createDefaultPlanCatalog();
  await writePlanCatalog(env.db, {
    ...catalog,
    plans: catalog.plans.map((plan) =>
      plan.id === 'free'
        ? { ...plan, limits: { ...plan.limits, imageTransformationsPerMonth: limit } }
        : plan,
    ),
  });
}

function usage(counters: DurableObjectNamespace) {
  return async (
    projectId: string,
    action: string,
    body: Record<string, unknown>,
    auth?: string,
  ): Promise<Response> =>
    app.fetch(
      new Request(`http://localhost/internal/image-usage/${projectId}/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-void-proxy-internal':
            auth ?? (await deriveProxyInternalAuth(JWT_SECRET, 'image-usage', projectId)),
        },
        body: JSON.stringify(body),
      }),
      { ...env, USAGE_COUNTER: counters },
    );
}

describe('internal image usage', () => {
  it("counts a project's transformations against its owner's plan", async () => {
    await limitFreePlan(1);
    const user = await createTestUser(env.db, 'image-owner', 'github', undefined, 'free');
    const first = await createTestProject(env.db, user.id, 'images-one');
    const second = await createTestProject(env.db, user.id, 'images-two');
    const counters = createUsageCounterFixture(env as unknown as ApiEnv['Bindings']);
    const call = usage(counters);

    const reserved = await call(first.id, 'reserve', { fingerprint: A, reservationId: 'r1' });
    expect(reserved.status).toBe(200);
    const reservation = await reserved.json<{ status: string; month: string; userId: string }>();
    expect(reservation).toMatchObject({ status: 'reserved', userId: user.id });
    const commit = await call(first.id, 'commit', {
      fingerprint: A,
      reservationId: 'r1',
      month: reservation.month,
      userId: reservation.userId,
    });
    expect(await commit.json()).toEqual({ counted: true });

    // The owner's other project shares the unit, and a new image is over the limit.
    expect(
      await (await call(second.id, 'reserve', { fingerprint: A, reservationId: 'r2' })).json(),
    ).toMatchObject({ status: 'counted' });
    expect(
      await (await call(second.id, 'reserve', { fingerprint: B, reservationId: 'r3' })).json(),
    ).toMatchObject({ status: 'limited', retryAt: expect.any(String) });

    const state = await counters
      .get(counters.idFromName(user.id))
      .fetch(new Request('https://do/images/usage'));
    expect(await state.json()).toEqual({
      month: reservation.month,
      total: 1,
      projects: { [first.id]: 1 },
    });
  });

  it('reports the units in project and account usage', async () => {
    const user = await createTestUser(env.db, 'image-reader');
    const project = await createTestProject(env.db, user.id, 'images-usage');
    const counters = createUsageCounterFixture(env as unknown as ApiEnv['Bindings']);
    const call = usage(counters);
    const reservation = await (
      await call(project.id, 'reserve', { fingerprint: A, reservationId: 'r1' })
    ).json<{ month: string; userId: string }>();
    await call(project.id, 'commit', { fingerprint: A, reservationId: 'r1', ...reservation });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/analytics_engine/sql')) {
          return Response.json({ data: [] });
        }
        if (url.includes('/graphql')) {
          return Response.json({ data: { viewer: { accounts: [{ aiGatewayRequests: [] }] } } });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const projectUsage = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/usage`, {
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      { ...env, USAGE_COUNTER: counters },
    );
    expect(await projectUsage.json()).toMatchObject({
      requests: 0,
      imageTransformations: 1,
      imageTransformationsMonth: reservation.month,
    });
    const accountUsage = await app.fetch(
      new Request('http://localhost/usage', { headers: { Authorization: `Bearer ${user.jwt}` } }),
      { ...env, USAGE_COUNTER: counters },
    );
    expect(await accountUsage.json()).toMatchObject({
      imageTransformations: 1,
      imageTransformationsMonth: reservation.month,
      projects: [{ projectId: project.id, imageTransformations: 1 }],
    });
  });

  it('refuses callers without the proxy credential for that project', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const other = await createTestProject(env.db, user.id, 'other-images');
    const call = usage(createUsageCounterFixture(env as unknown as ApiEnv['Bindings']));
    const response = await call(
      project.id,
      'reserve',
      { fingerprint: A, reservationId: 'r1' },
      await deriveProxyInternalAuth(JWT_SECRET, 'image-usage', other.id),
    );
    expect(response.status).toBe(403);
  });

  it.each([
    ['a malformed fingerprint', 'reserve', { fingerprint: 'abc', reservationId: 'r1' }],
    ['a commit without its month', 'commit', { fingerprint: A, reservationId: 'r1' }],
    ['an unknown action', 'count', { fingerprint: A, reservationId: 'r1' }],
  ])('rejects %s', async (_name, action, body) => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const call = usage(createUsageCounterFixture(env as unknown as ApiEnv['Bindings']));
    expect((await call(project.id, action, { userId: user.id, ...body })).status).toBe(400);
  });
});
