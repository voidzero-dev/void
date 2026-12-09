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

function readUsage(counters: DurableObjectNamespace, user: { jwt: string }, path: string) {
  return app.fetch(
    new Request(`http://localhost${path}`, { headers: { Authorization: `Bearer ${user.jwt}` } }),
    { ...env, USAGE_COUNTER: counters },
  );
}

function stubEmptyAnalytics(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/analytics_engine/sql')) {
        return Response.json({ data: [] });
      }
      if (url.includes('/graphql')) {
        // Project usage queries `aiGatewayRequests`; account usage batches as `t0`, `t1`, ...
        return Response.json({
          data: { viewer: { accounts: [{ aiGatewayRequests: [], t0: [] }] } },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

const MONTH = new Date().toISOString().slice(0, 7);

describe('internal image usage', () => {
  it("counts a project's transformations against its owner's plan", async () => {
    await limitFreePlan(1);
    const user = await createTestUser(env.db, 'image-owner', 'github', undefined, 'free');
    const first = await createTestProject(env.db, user.id, 'images-one');
    const second = await createTestProject(env.db, user.id, 'images-two');
    const counters = createUsageCounterFixture(env as unknown as ApiEnv['Bindings']);
    const call = async (projectId: string, action: string, fingerprint: string) =>
      (await usage(counters)(projectId, action, { fingerprint })).json();

    expect(await call(first.id, 'check', A)).toEqual({ status: 'ok' });
    expect(await call(first.id, 'commit', A)).toEqual({ counted: true });
    // The owner's other project shares the unit, and a new image is over the limit.
    expect(await call(second.id, 'check', A)).toEqual({ status: 'counted' });
    expect(await call(second.id, 'commit', A)).toEqual({ counted: false });
    expect(await call(second.id, 'check', B)).toEqual({ status: 'limited' });

    const state = await counters
      .get(counters.idFromName(user.id))
      .fetch(new Request('https://do/images/usage'));
    expect(await state.json()).toEqual({ month: MONTH, total: 1, projects: { [first.id]: 1 } });
  });

  it('reports the units in project and account usage', async () => {
    const user = await createTestUser(env.db, 'image-reader');
    const project = await createTestProject(env.db, user.id, 'images-usage');
    const counters = createUsageCounterFixture(env as unknown as ApiEnv['Bindings']);
    await usage(counters)(project.id, 'commit', { fingerprint: A });
    stubEmptyAnalytics();

    expect(
      await (await readUsage(counters, user, `/projects/${project.id}/usage`)).json(),
    ).toMatchObject({
      requests: 0,
      imageTransformations: 1,
      imageTransformationsMonth: MONTH,
    });
    expect(await (await readUsage(counters, user, '/usage')).json()).toMatchObject({
      imageTransformations: 1,
      imageTransformationsMonth: MONTH,
      projects: [{ projectId: project.id, imageTransformations: 1 }],
    });
  });

  it('reports image usage as unavailable without failing the other readings', async () => {
    const user = await createTestUser(env.db, 'image-unavailable');
    const project = await createTestProject(env.db, user.id, 'images-unavailable');
    const counters = {
      idFromName: (id: string) => id,
      get: () => ({ fetch: async () => new Response(null, { status: 500 }) }),
    } as unknown as DurableObjectNamespace;
    stubEmptyAnalytics();

    const projectUsage = await readUsage(counters, user, `/projects/${project.id}/usage`);
    expect(projectUsage.status).toBe(200);
    expect(await projectUsage.json()).toMatchObject({
      requests: 0,
      imageTransformations: null,
      imageTransformationsMonth: null,
    });
    const accountUsage = await readUsage(counters, user, '/usage');
    expect(accountUsage.status).toBe(200);
    expect(await accountUsage.json()).toMatchObject({
      requests: 0,
      imageTransformations: null,
      imageTransformationsMonth: null,
      projects: [{ projectId: project.id, imageTransformations: null }],
    });
  });

  it('refuses callers without the proxy credential for that project', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const other = await createTestProject(env.db, user.id, 'other-images');
    const call = usage(createUsageCounterFixture(env as unknown as ApiEnv['Bindings']));
    const response = await call(
      project.id,
      'check',
      { fingerprint: A },
      await deriveProxyInternalAuth(JWT_SECRET, 'image-usage', other.id),
    );
    expect(response.status).toBe(403);
  });

  it.each([
    ['a malformed fingerprint', 'check', { fingerprint: 'abc' }, 400],
    ['a commit without a fingerprint', 'commit', {}, 400],
    ['an unknown action', 'reserve', { fingerprint: A }, 404],
  ])('rejects %s', async (_name, action, body, status) => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const call = usage(createUsageCounterFixture(env as unknown as ApiEnv['Bindings']));
    expect((await call(project.id, action, body)).status).toBe(status);
  });
});
