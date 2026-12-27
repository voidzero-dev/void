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
import type { ApiEnv } from '../../src/env.ts';
import app, { FAST_CRON, scheduled } from '../../src/index.ts';
import { domains, projectCleanupJobs } from '../../src/schema.ts';
import { configurePlatformZeroTrust } from '../../src/zero-trust/installation.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

type WorkerRoute = { id: string; pattern: string; script: string };

const HOSTNAME = 'wiki.corp.test';
const ROUTE = `${HOSTNAME}/*`;
const ROUTER = 'void-team-dispatch';
const PLATFORM = {
  AUTH_REDIRECT_URI: 'https://void.example.com/auth/callback',
  DISPATCH_WORKER_NAME: ROUTER,
  PLATFORM_INSTALLATION_ID: 'team-a1b2c3d4',
  PROXY_URL: 'https://proxy.platform.test',
  SITE_DOMAIN: 'apps.example.com',
  PLATFORM_ZONE: JSON.stringify({ name: 'example.com', dedicated: false }),
};

let database: TestEnv;
let env: TestEnv;
let routes: Array<WorkerRoute>;
/** Every change to Cloudflare or the routing entry, in order. */
let changes: Array<string>;
let hostname: Record<string, unknown>;
/** Answers a request to the routes API in place of the zone. */
let answerRoutes: ((method: string) => Response | Promise<Response> | undefined) | undefined;
let accessApplications: Map<string, Record<string, unknown>>;

const verified = { status: 'active', ssl: { status: 'active', method: 'http', type: 'dv' } };

async function serveCloudflare(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input));
  const method = init?.method ?? 'GET';
  const body = () => JSON.parse(String(init?.body)) as Record<string, unknown>;
  if (pathname.includes('/custom_hostnames')) {
    if (method !== 'GET') {
      changes.push(`${method} custom hostname`);
    }
    return cfSuccess({ id: 'ch-1', hostname: HOSTNAME, ...hostname });
  }
  if (pathname.includes('/workers/routes')) {
    const answer = await answerRoutes?.(method);
    if (answer) {
      return answer;
    }
    if (method === 'GET') {
      return cfSuccess(routes);
    }
    if (method === 'POST') {
      return cfSuccess(addRoute(String(body().pattern), String(body().script)));
    }
    const id = pathname.split('/').at(-1);
    changes.push(`DELETE route ${routes.find((route) => route.id === id)?.pattern}`);
    routes = routes.filter((route) => route.id !== id);
    return cfSuccess({ id });
  }
  const access = pathname.split('/access/')[1] ?? '';
  if (access === 'organizations') {
    return cfSuccess({ auth_domain: 'company.cloudflareaccess.com' });
  }
  if (access === 'identity_providers/idp-1') {
    return cfSuccess({ id: 'idp-1', name: 'Company SSO' });
  }
  if (access === 'policies/policy-1') {
    return cfSuccess({
      id: 'policy-1',
      decision: 'allow',
      include: [{ email_domain: { domain: 'example.com' } }],
    });
  }
  if (access.startsWith('apps')) {
    const id = access.split('/')[1] ?? `app-${accessApplications.size + 1}`;
    if (method === 'DELETE') {
      accessApplications.delete(id);
      return cfSuccess({ id });
    }
    if (method === 'GET') {
      return cfSuccess(
        access === 'apps' ? [...accessApplications.values()] : accessApplications.get(id),
      );
    }
    const application = { ...body(), id, aud: `aud-${id}` };
    accessApplications.set(id, application);
    return cfSuccess(application);
  }
  return cfSuccess({});
}

function addRoute(pattern: string, script: string): WorkerRoute {
  const route = { id: `route-${routes.length + 1}`, pattern, script };
  changes.push(`POST route ${pattern} ${script}`);
  routes.push(route);
  return route;
}

/** A project with a live deployment. */
async function liveProject(slug = 'wiki') {
  const user = await createTestUser(env.db, `${slug}-owner`);
  const project = await createTestProject(env.db, user.id, slug);
  await env.ROUTING.put(
    slug,
    JSON.stringify({ workerName: `user-${slug}`, projectId: project.id, userId: user.id }),
  );
  const request = (path: string, init: RequestInit = {}) =>
    app.fetch(
      new Request(`http://localhost/projects/${project.id}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      }),
      env,
    );
  return {
    project,
    request,
    async add(name = HOSTNAME) {
      const response = await request('/domains', {
        method: 'POST',
        body: JSON.stringify({ hostname: name }),
      });
      return { status: response.status, body: await response.json<Record<string, string>>() };
    },
    async status(id: string) {
      const response = await request(`/domains/${id}`);
      return response.json<Record<string, unknown>>();
    },
    async remove(id: string) {
      const response = await request(`/domains/${id}`, { method: 'DELETE' });
      return response.json<{ ok: boolean; warnings?: Array<string> }>();
    },
  };
}

const run = async (cron: string) =>
  scheduled(
    { scheduledTime: Date.now(), cron } as ScheduledController,
    env as unknown as ApiEnv['Bindings'],
    { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
  );
const makeJobsDue = async () =>
  env.db.update(projectCleanupJobs).set({ next_attempt_at: new Date(0).toISOString() });

beforeAll(async () => {
  database = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(database.db);
  env = { ...database, ...PLATFORM };
  await env.ROUTING.delete(`domain:${HOSTNAME}`);
  routes = [{ id: 'route-1', pattern: '*.apps.example.com/*', script: ROUTER }];
  changes = [];
  hostname = verified;
  answerRoutes = undefined;
  accessApplications = new Map();
  vi.stubGlobal('fetch', vi.fn(serveCloudflare));
  const put = env.ROUTING.put.bind(env.ROUTING);
  const remove = env.ROUTING.delete.bind(env.ROUTING);
  vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key: string, ...value) => {
    if (key.startsWith('domain:')) {
      changes.push(`put ${key}`);
    }
    await put(key, ...(value as [string]));
  });
  vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key: string) => {
    if (key.startsWith('domain:')) {
      changes.push(`delete ${key}`);
    }
    await remove(key);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the platform's own addresses", () => {
  const addresses: Array<[string, string, Record<string, string | undefined>?]> = [
    ['the zone', 'example.com'],
    ["the platform's API, above the application domain", 'void.example.com'],
    ['another name in the zone', 'www.example.com'],
    ['the application domain', 'apps.example.com'],
    ["a project's address", 'other.apps.example.com'],
    [
      'an API outside the zone',
      'api.platform.test',
      { AUTH_REDIRECT_URI: 'https://api.platform.test/auth/callback' },
    ],
    ['the dashboard', 'dash.platform.test', { DASHBOARD_URL: 'https://dash.platform.test' }],
    ['the proxy', 'proxy.platform.test'],
    ['the mail domain', 'mail.platform.test', { EMAIL_SENDER_DOMAIN: 'mail.platform.test' }],
    [
      'the application domain of a dedicated zone',
      'example.app',
      {
        SITE_DOMAIN: 'example.app',
        PLATFORM_ZONE: JSON.stringify({ name: 'example.app', dedicated: true }),
      },
    ],
    [
      'the zone of a platform that started on workers.dev',
      'void.example.com',
      {
        PLATFORM_ZONE: undefined,
        PLATFORM_APPLICATION: JSON.stringify({
          baseDomain: 'apps.example.com',
          zoneName: 'example.com',
          dedicatedZone: false,
          workersDev: { subdomain: 'team', installationId: 'team-a1b2c3d4' },
        }),
      },
    ],
  ];
  it.each(addresses)('refuses %s', async (_label, name, bindings = {}) => {
    env = { ...env, ...bindings };
    const { add } = await liveProject();

    expect(await add(name)).toMatchObject({ status: 400, body: { error: 'invalid_hostname' } });
    expect(changes).toEqual([]);
  });

  it("leaves other domains free when the API's own address isn't set", async () => {
    env = { ...env, AUTH_REDIRECT_URI: undefined };
    const { add } = await liveProject();

    expect(await add('void.example.com')).toMatchObject({ status: 400 });
    expect(await add()).toMatchObject({ status: 200, body: { status: 'pending' } });
  });

  it('never adds a route for one, even when the domain was saved before', async () => {
    const { project, status } = await liveProject();
    await env.db.insert(domains).values({
      id: 'dom_api',
      project_id: project.id,
      hostname: 'void.example.com',
      cf_hostname_id: 'ch-1',
    });

    expect(await status('dom_api')).toMatchObject({
      status: 'pending',
      route_problem: expect.stringContaining('address of the platform'),
    });
    expect(changes).toEqual([]);
  });
});

describe('a custom domain on a platform without a dedicated zone', () => {
  it('gets one route before it becomes active, and none on later reads', async () => {
    const { add, status } = await liveProject();
    const { body } = await add();

    expect(body.cname_target).toBe('cname.apps.example.com');
    expect(await status(body.id)).toMatchObject({ status: 'active' });
    expect(changes).toEqual([
      'POST custom hostname',
      `POST route ${ROUTE} ${ROUTER}`,
      `put domain:${HOSTNAME}`,
    ]);
    await status(body.id);
    await run('0 * * * *');
    expect(routes.filter(({ pattern }) => pattern === ROUTE)).toHaveLength(1);
  });

  it.each([
    [
      'a dedicated zone',
      { PLATFORM_ZONE: JSON.stringify({ name: 'example.com', dedicated: true }) },
    ],
    ['no recorded zone', { PLATFORM_ZONE: undefined }],
  ])('gets no route on a platform with %s', async (_label, bindings) => {
    env = { ...env, ...bindings };
    answerRoutes = () => {
      throw new Error('This token has no access to routes.');
    };
    const { add, status, remove } = await liveProject();
    const { body } = await add();

    expect(await status(body.id)).toMatchObject({ status: 'active' });
    await run('0 * * * *');
    expect(await remove(body.id)).toEqual({ ok: true });
  });

  it.each([
    [
      'another Worker has the route',
      () => {
        routes.push({ id: 'theirs', pattern: ROUTE, script: 'their-worker' });
      },
      'Another Worker',
    ],
    [
      'the token lacks the permission',
      () => {
        answerRoutes = () => cfError('Authentication error', 403, 10_000);
      },
      'Workers Routes → Edit on example.com',
    ],
    [
      'the zone is full',
      () => {
        routes = Array.from({ length: 1000 }, (_, index) => ({
          id: `r${index}`,
          pattern: `d${index}.test/*`,
          script: ROUTER,
        }));
        answerRoutes = (method) =>
          method === 'POST' ? cfError('Too many routes', 400) : undefined;
      },
      '1,000 Workers routes',
    ],
  ])('stays pending and says why when %s', async (_label, prepare, reason) => {
    prepare();
    const before = [...routes];
    const { add, status, remove } = await liveProject();
    const { body } = await add();

    expect(await status(body.id)).toMatchObject({
      status: 'pending',
      route_problem: expect.stringContaining(reason),
    });
    expect(await env.ROUTING.get(`domain:${HOSTNAME}`)).toBeNull();

    await remove(body.id);
    expect(routes).toEqual(before);

    // Once an administrator fixed it, the scheduled check finishes on its own.
    answerRoutes = undefined;
    routes = [];
    await add();
    await run(FAST_CRON);
    expect(routes).toMatchObject([{ pattern: ROUTE, script: ROUTER }]);
    expect(await env.db.select().from(domains)).toMatchObject([{ status: 'active' }]);
  });

  it('uses a route an administrator added, and leaves it there', async () => {
    addRoute(ROUTE, ROUTER);
    const { add, status, remove } = await liveProject();
    const { body } = await add();

    expect(await status(body.id)).toMatchObject({ status: 'active' });
    await remove(body.id);
    expect(routes.map(({ pattern }) => pattern)).toContain(ROUTE);
  });

  it('knows its own route again after a lost answer', async () => {
    const { add, status, remove } = await liveProject();
    const { body } = await add();
    answerRoutes = (method) => {
      if (method !== 'POST') {
        return undefined;
      }
      addRoute(ROUTE, ROUTER);
      return cfError('Internal error', 500);
    };
    await status(body.id);
    expect(await env.db.select().from(domains)).toMatchObject([
      { status: 'pending', route: { state: 'creating' } },
    ]);

    answerRoutes = undefined;
    expect(await status(body.id)).toMatchObject({ status: 'active' });
    expect(routes.filter(({ pattern }) => pattern === ROUTE)).toHaveLength(1);
    await remove(body.id);
    expect(routes.map(({ pattern }) => pattern)).not.toContain(ROUTE);
  });

  it('ends with one route when two checks add it at once', async () => {
    const { add, status, remove } = await liveProject();
    const { body } = await add();
    answerRoutes = (method) =>
      method === 'POST' && routes.some(({ pattern }) => pattern === ROUTE)
        ? cfError('A route with the same pattern already exists', 409, 10_020)
        : undefined;

    const answers = await Promise.all([status(body.id), status(body.id)]);
    expect(answers.map((answer) => answer.status)).toContain('active');
    expect(routes.filter(({ pattern }) => pattern === ROUTE)).toHaveLength(1);
    await remove(body.id);
    expect(routes.map(({ pattern }) => pattern)).not.toContain(ROUTE);
  });

  it("shows Cloudflare's reason and adds no route when it refuses the hostname", async () => {
    const { add, status } = await liveProject();
    const { body } = await add();

    const hold = 'The hostname is associated with a held zone.';
    hostname = {
      status: 'blocked',
      ssl: { status: 'pending_validation' },
      verification_errors: [hold],
    };
    expect(await status(body.id)).toMatchObject({ status: 'pending', verification_errors: [hold] });

    const caa = 'CAA records block issuance.';
    hostname = {
      status: 'active',
      ssl: { status: 'validation_timed_out', validation_errors: [{ message: caa }] },
    };
    expect(await status(body.id)).toMatchObject({ status: 'pending', verification_errors: [caa] });
    expect(changes).toEqual(['POST custom hostname']);
  });

  it('is closed to visitors at every step while its project is protected', async () => {
    const { project, add, status, remove } = await liveProject();
    await configurePlatformZeroTrust(env as unknown as ApiEnv['Bindings'], env.db, {
      apiToken: 'access-management-token',
      identityProviderIds: ['idp-1'],
      policyIds: ['policy-1'],
      protectNewProjects: true,
      existingProjects: 'protected',
    });
    const { body } = await add();
    changes = [];
    let protectedFirst = false;
    answerRoutes = (method) => {
      if (method === 'POST') {
        protectedFirst = JSON.stringify([...accessApplications.values()]).includes(HOSTNAME);
      }
      return undefined;
    };
    expect(await status(body.id)).toMatchObject({ status: 'active' });

    expect(protectedFirst).toBe(true);
    expect(changes).toEqual([`POST route ${ROUTE} ${ROUTER}`, `put domain:${HOSTNAME}`]);
    expect(await env.ROUTING.get(`domain:${HOSTNAME}`, 'json')).toMatchObject({
      projectId: project.id,
      zeroTrust: {
        audiences: expect.arrayContaining([expect.objectContaining({ hostname: HOSTNAME })]),
      },
    });

    changes = [];
    await remove(body.id);
    expect(changes).toEqual([
      'DELETE custom hostname',
      `delete domain:${HOSTNAME}`,
      `DELETE route ${ROUTE}`,
    ]);
  });
});

describe('removing the route', () => {
  it('tries again until Cloudflare deletes it, and spares one that was given away', async () => {
    const { add, status, remove } = await liveProject();
    const { body } = await add();
    await status(body.id);
    answerRoutes = (method) => (method === 'DELETE' ? cfError('Unavailable', 503) : undefined);

    expect((await remove(body.id)).warnings).toEqual([
      expect.stringContaining('will be deleted later'),
    ]);
    await makeJobsDue();
    await run(FAST_CRON);
    expect(routes.map(({ pattern }) => pattern)).toContain(ROUTE);

    answerRoutes = undefined;
    await makeJobsDue();
    await run(FAST_CRON);
    expect(routes.map(({ pattern }) => pattern)).not.toContain(ROUTE);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);

    const again = await add();
    await status(again.body.id);
    routes = routes.map((route) =>
      route.pattern === ROUTE ? { ...route, script: 'their-worker' } : route,
    );
    await remove(again.body.id);
    expect(routes).toContainEqual(expect.objectContaining({ script: 'their-worker' }));
  });

  it('gives the domain a new route when it returns before the old one is gone', async () => {
    const first = await liveProject();
    const old = await first.add();
    await first.status(old.body.id);
    answerRoutes = (method) => (method === 'DELETE' ? cfError('Unavailable', 503) : undefined);
    await first.remove(old.body.id);

    const second = await liveProject('docs');
    const { body } = await second.add();
    answerRoutes = undefined;
    await makeJobsDue();
    expect(await second.status(body.id)).toMatchObject({ status: 'active' });
    await makeJobsDue();
    await run(FAST_CRON);

    expect(routes.filter(({ pattern }) => pattern === ROUTE)).toHaveLength(1);
    await second.remove(body.id);
    expect(routes.map(({ pattern }) => pattern)).not.toContain(ROUTE);
  });

  it('happens when the project is deleted', async () => {
    const { add, status, request } = await liveProject();
    const { body } = await add();
    await status(body.id);

    const response = await request('', { method: 'DELETE' });
    expect(response.status, await response.text()).toBe(200);
    expect(routes.map(({ pattern }) => pattern)).not.toContain(ROUTE);
    expect(await env.db.select().from(domains)).toEqual([]);
  });
});

it('gives a route to a domain that an older version of the platform activated', async () => {
  const { project } = await liveProject();
  await env.db.insert(domains).values({
    id: 'dom_old',
    project_id: project.id,
    hostname: HOSTNAME,
    cf_hostname_id: 'ch-1',
    status: 'active',
  });

  await run('0 * * * *');

  expect(routes.map(({ pattern }) => pattern)).toContain(ROUTE);
  const [domain] = await env.db.select().from(domains).where(eq(domains.id, 'dom_old'));
  expect(domain).toMatchObject({ status: 'active', route: { state: 'created' } });
});
