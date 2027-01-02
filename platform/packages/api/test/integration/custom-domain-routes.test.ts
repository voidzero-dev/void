import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { eq, isNotNull, lte } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vite-plus/test';
import { runDomainCommand } from '../../../../../packages/void/src/cli/domain.ts';
import { savePlatformConnection } from '../../../../../packages/void/src/cli/platform-registry.ts';
import type { ApiEnv } from '../../src/env.ts';
import { FAST_MAINTENANCE_KEY } from '../../src/fast-maintenance.ts';
import app, { FAST_CRON, scheduled } from '../../src/index.ts';
import { domains, projectCleanupJobs, projects, users } from '../../src/schema.ts';
import { configurePlatformZeroTrust } from '../../src/zero-trust/installation.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createTestPreviewProject,
  createTestProject,
  createTestUser,
  readBudgetNamespace,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

type WorkerRoute = { id: string; pattern: string; script?: string };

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
/** Answers a request to the routes API in place of the zone. `id` is missing for the whole list. */
let answerRoutes:
  | ((method: string, id?: string) => Response | undefined | Promise<Response | undefined>)
  | undefined;
/** Requests to the routes API, by method. `GET one` reads a single route. */
let routeCalls: Record<string, number>;
/** Delays Cloudflare's answer about a custom hostname. */
let holdHostname: (() => Promise<void>) | undefined;
/** Answers the deletion of a custom hostname. */
let answerHostnameDeletion: (() => Response) | undefined;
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
    if (method === 'GET') {
      await holdHostname?.();
    } else {
      changes.push(`${method} custom hostname`);
    }
    if (method === 'DELETE' && answerHostnameDeletion) {
      return answerHostnameDeletion();
    }
    return cfSuccess({ id: 'ch-1', hostname: HOSTNAME, ...hostname });
  }
  if (pathname.includes('/workers/routes')) {
    const id = pathname.split('/workers/routes/')[1];
    const call = method === 'GET' && id ? 'GET one' : method;
    routeCalls[call] = (routeCalls[call] ?? 0) + 1;
    const answer = await answerRoutes?.(method, id);
    if (answer) {
      return answer;
    }
    if (method === 'GET') {
      if (!id) {
        return cfSuccess(routes);
      }
      const route = routes.find((candidate) => candidate.id === id);
      return route ? cfSuccess(route) : cfError('Route not found', 404, 10_009);
    }
    if (method === 'POST') {
      return cfSuccess(addRoute(String(body().pattern), String(body().script)));
    }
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

/** Stops a request until the test releases it. */
function holdRequest() {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reach = () => {};
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return {
    reached,
    release: () => release(),
    async hold() {
      reach();
      await released;
    },
  };
}

/** Holds the first request to the routes API with this method. */
function holdRoutes(method: string) {
  const held = holdRequest();
  answerRoutes = async (current) => {
    if (current === method) {
      answerRoutes = undefined;
      await held.hold();
    }
    return undefined;
  };
  return held;
}

const routesOfDomain = () => routes.filter(({ pattern }) => pattern === ROUTE);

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
    token: user.jwt,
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
  for (const tier of ['hourly', 'fast']) {
    await env.ROUTING.delete(`__void/platform/custom-domain-maintenance/v1/${tier}`);
  }
  routes = [{ id: 'route-1', pattern: '*.apps.example.com/*', script: ROUTER }];
  changes = [];
  hostname = verified;
  answerRoutes = undefined;
  routeCalls = {};
  holdHostname = undefined;
  answerHostnameDeletion = undefined;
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
  it.each(addresses)("can't be added to a project: %s", async (_label, name, bindings = {}) => {
    env = { ...env, ...bindings };
    const { add } = await liveProject();

    expect(await add(name)).toMatchObject({ status: 400, body: { error: 'invalid_hostname' } });
    expect(changes).toEqual([]);
  });

  it.each([
    [
      'void.example.com',
      'void.example.com is a subdomain of example.com, which this platform uses. Choose a domain outside example.com.',
    ],
    ['example.com', 'This platform uses example.com itself. Choose another domain.'],
    [
      'proxy.platform.test',
      'This platform uses proxy.platform.test itself. Choose another domain.',
    ],
  ])('says why %s is not possible', async (name, message) => {
    const { add } = await liveProject();
    expect((await add(name)).body.message).toBe(message);
  });

  it("leaves other domains free when the API's own address isn't set", async () => {
    env = { ...env, AUTH_REDIRECT_URI: undefined };
    const { add } = await liveProject();

    expect(await add('void.example.com')).toMatchObject({ status: 400 });
    expect(await add()).toMatchObject({ status: 200, body: { status: 'pending' } });
  });

  it('never get a route, even when the domain was saved before', async () => {
    const { project, status } = await liveProject();
    await env.db.insert(domains).values({
      id: 'dom_api',
      project_id: project.id,
      hostname: 'void.example.com',
      cf_hostname_id: 'ch-1',
    });

    expect(await status('dom_api')).toMatchObject({
      status: 'pending',
      route_problem: expect.stringContaining('This platform uses void.example.com itself'),
    });
    expect(changes).toEqual([]);
  });
});

describe('a custom domain on a platform without a dedicated zone', () => {
  it('gets one route before it becomes active, and none on later reads', async () => {
    const { add, status } = await liveProject();
    const { body } = await add();

    expect(body.cname_target).toBe('cname.apps.example.com');
    expect(body).not.toHaveProperty('zone_setup');
    const active = await status(body.id);
    expect(active).toMatchObject({ status: 'active' });
    expect(active).not.toHaveProperty('zone_setup');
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
      "already has a route for wiki.corp.test/* that doesn't go to this platform",
    ],
    [
      'a route without a Worker has the pattern',
      () => {
        routes.push({ id: 'off', pattern: ROUTE });
      },
      "already has a route for wiki.corp.test/* that doesn't go to this platform",
    ],
    [
      'the token lacks the permission',
      () => {
        answerRoutes = () => cfError('Authentication error', 403, 10_000);
      },
      'Workers Routes: Edit on the zone example.com',
    ],
    [
      'the zone is full',
      () => {
        routes = Array.from({ length: 1000 }, (_, index) => ({
          id: `r${index}`,
          pattern: `d${index}.test/*`,
          script: ROUTER,
        }));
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
    expect(changes).not.toContain(`POST route ${ROUTE} ${ROUTER}`);

    // Once an administrator fixed it, the scheduled check finishes on its own.
    answerRoutes = undefined;
    routes = [];
    await add();
    await run(FAST_CRON);
    expect(routes).toMatchObject([{ pattern: ROUTE, script: ROUTER }]);
    expect(await env.db.select().from(domains)).toMatchObject([{ status: 'active' }]);
  });

  it('uses a route that exists already, and deletes it with the domain', async () => {
    addRoute(ROUTE, ROUTER);
    const { add, status, remove } = await liveProject();
    const { body } = await add();

    expect(await status(body.id)).toMatchObject({ status: 'active' });
    await remove(body.id);
    expect(routes.map(({ pattern }) => pattern)).not.toContain(ROUTE);
  });

  it('activates when the response to the create request was lost', async () => {
    const { add, status, remove } = await liveProject();
    const { body } = await add();
    answerRoutes = (method) => {
      if (method !== 'POST') {
        return undefined;
      }
      addRoute(ROUTE, ROUTER);
      return cfError('Internal error', 500);
    };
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

  it.each(['void domain status', 'the scheduled check'])(
    'has no route left after a slow check by %s and the removal',
    async (slowCheck) => {
      const { add, status, remove } = await liveProject();
      const { body } = await add();
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        holdHostname = async () => {
          holdHostname = undefined;
          resolve();
          await released;
        };
      });
      const slow = slowCheck === 'void domain status' ? status(body.id) : run(FAST_CRON);
      await reached;
      expect(await status(body.id)).toMatchObject({ status: 'active' });
      release();
      await slow;

      expect(await remove(body.id)).toEqual({ ok: true });
      await makeJobsDue();
      await run(FAST_CRON);
      expect(routes.map(({ pattern }) => pattern)).not.toContain(ROUTE);
      expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
    },
  );

  it('lists the routes once in a job, and creates none in a full zone', async () => {
    const { project } = await liveProject();
    const add = (status: 'pending' | 'active') =>
      env.db.insert(domains).values(
        Array.from({ length: 21 }, (_, index) => ({
          id: `dom_${index}`,
          project_id: project.id,
          hostname: `d${index}.corp.test`,
          cf_hostname_id: `ch-${index}`,
          status,
        })),
      );
    const callsOf = async (cron: string) => {
      routeCalls = {};
      await run(cron);
      return routeCalls;
    };
    await add('pending');
    const free = routes;
    routes = Array.from({ length: 1000 }, (_, index) => ({
      id: `r${index}`,
      pattern: `x${index}.test/*`,
      script: ROUTER,
    }));
    expect(await callsOf(FAST_CRON)).toEqual({ GET: 1 });

    routes = free;
    answerRoutes = (method) =>
      method === 'POST' ? cfError('Authentication error', 403, 10_000) : undefined;
    expect(await callsOf(FAST_CRON)).toEqual({ GET: 1, POST: 1 });

    answerRoutes = undefined;
    // After the activation, each route is read once more.
    expect(await callsOf(FAST_CRON)).toEqual({ GET: 1, POST: 21, 'GET one': 21 });
    expect(await callsOf('0 * * * *')).toEqual({ GET: 1 });

    await env.db.delete(domains);
    routes = [];
    await add('active');
    expect(await callsOf('0 * * * *')).toEqual({ GET: 1, POST: 21 });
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

    const caa = 'SERVFAIL looking up CAA for wiki.corp.test';
    hostname = {
      status: 'active',
      ssl: { status: 'validation_timed_out', validation_errors: [{ message: caa }] },
    };
    const waiting = await status(body.id);
    expect(waiting).toMatchObject({ status: 'pending', certificate_errors: [caa] });
    expect(waiting.verification_errors).toBeUndefined();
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
      'The domain was deleted, but not its Workers route. The platform will retry automatically.',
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

  it('happens when the response to the create request is lost while the domain is removed', async () => {
    const { add, status, remove } = await liveProject();
    const { body } = await add();
    answerRoutes = async (method) => {
      if (method !== 'POST') {
        return undefined;
      }
      // The removal finds no route yet, because Cloudflare is still creating it.
      answerRoutes = undefined;
      expect(await remove(body.id)).toEqual({ ok: true });
      addRoute(ROUTE, ROUTER);
      return cfError('Internal error', 500);
    };
    await status(body.id);
    expect(changes).toContain(`POST route ${ROUTE} ${ROUTER}`);
    expect(routesOfDomain()).toEqual([]);
  });

  it('keeps the route of a domain that another project added meanwhile', async () => {
    const first = await liveProject();
    const old = await first.add();
    await first.status(old.body.id);
    answerRoutes = (method) => (method === 'DELETE' ? cfError('Unavailable', 503) : undefined);
    await first.remove(old.body.id);
    answerRoutes = undefined;

    const second = await liveProject('docs');
    const { body } = await second.add();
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

describe('a domain that an administrator assigned to a project', () => {
  const assign = (project_id: string) =>
    env.db.insert(domains).values({
      id: 'dom_assigned',
      project_id,
      hostname: HOSTNAME,
      cf_hostname_id: 'zone-of-the-domain',
      status: 'active',
      zone_setup: { revision: 1, step: 'https', error: null, activatedAt: null },
    });

  it("gets no route in the platform's zone from the hourly job", async () => {
    const { project } = await liveProject();
    await assign(project.id);

    await run('0 * * * *');

    expect(routeCalls).toEqual({});
    expect(routesOfDomain()).toEqual([]);
  });

  it("loses the route in the platform's zone that it had as a custom domain", async () => {
    const { project, add, status, remove } = await liveProject();
    const { body } = await add();
    await status(body.id);
    answerRoutes = (method) => (method === 'DELETE' ? cfError('Unavailable', 503) : undefined);
    await remove(body.id);
    answerRoutes = undefined;
    expect(routesOfDomain()).toHaveLength(1);

    await assign(project.id);
    await makeJobsDue();
    await run(FAST_CRON);

    expect(routesOfDomain()).toEqual([]);
  });
});

describe('a domain that is added again while its route is being deleted', () => {
  it('has a route after a slow `void domain delete`', async () => {
    const first = await liveProject();
    const old = await first.add();
    await first.status(old.body.id);
    const held = holdRoutes('DELETE');
    const removal = first.remove(old.body.id);
    await held.reached;

    const second = await liveProject('docs');
    const { body } = await second.add();
    expect(await second.status(body.id)).toMatchObject({ status: 'active' });
    held.release();
    expect(await removal).toEqual({ ok: true });

    expect(routesOfDomain()).toHaveLength(1);
  });

  it('has a route after the cleanup job', async () => {
    const first = await liveProject();
    const old = await first.add();
    await first.status(old.body.id);
    answerRoutes = (method) => (method === 'DELETE' ? cfError('Unavailable', 503) : undefined);
    await first.remove(old.body.id);
    await makeJobsDue();
    const held = holdRoutes('DELETE');
    const job = run(FAST_CRON);
    await held.reached;

    const second = await liveProject('docs');
    const { body } = await second.add();
    expect(await second.status(body.id)).toMatchObject({ status: 'active' });
    held.release();
    await job;

    expect(routesOfDomain()).toHaveLength(1);
  });

  it('leaves no route when it is deleted again while the first cleanup job runs', async () => {
    const { add, status, remove } = await liveProject();
    const old = await add();
    await status(old.body.id);
    await remove(old.body.id);
    await makeJobsDue();
    const list = holdRoutes('GET');
    const job = run(FAST_CRON);
    await list.reached;

    const { body } = await add();
    const create = holdRoutes('POST');
    const check = status(body.id);
    await create.reached;
    await remove(body.id);
    list.release();
    await job;
    expect(await env.db.select().from(projectCleanupJobs)).toHaveLength(1);

    // The check stops before it can delete the route that it created.
    answerRoutes = (method) => (method === 'DELETE' ? cfError('Unavailable', 503) : undefined);
    create.release();
    await check;
    answerRoutes = undefined;
    expect(routesOfDomain()).toHaveLength(1);
    await makeJobsDue();
    await run(FAST_CRON);
    expect(routesOfDomain()).toEqual([]);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  });

  it('has a route when the hourly run listed the routes before', async () => {
    const { project, add, status, remove } = await liveProject();
    const old = await add();
    await status(old.body.id);
    // The job of another domain lists the routes, and a slow job keeps the run from continuing.
    await env.db.insert(projectCleanupJobs).values([
      {
        project_id: project.id,
        kind: 'custom-domain-route',
        target: 'custom-domain-route:other.corp.test',
        payload: { hostname: 'other.corp.test' },
      },
      {
        project_id: project.id,
        kind: 'routing-key',
        target: 'routing-key:slow',
        payload: { key: 'slow' },
      },
    ]);
    await makeJobsDue();
    const slow = holdRequest();
    const deleteKey = vi.mocked(env.ROUTING.delete);
    const deleteNow = deleteKey.getMockImplementation()!;
    deleteKey.mockImplementation(async (key: string) => {
      if (key === 'slow') {
        await slow.hold();
      }
      await deleteNow(key);
    });
    const job = run('0 * * * *');
    await slow.reached;
    await vi.waitFor(async () => {
      expect(await env.db.select().from(projectCleanupJobs)).toHaveLength(1);
    });
    await remove(old.body.id);
    await add();
    expect(routesOfDomain()).toEqual([]);
    slow.release();
    await job;

    expect(await env.db.select().from(domains)).toMatchObject([{ status: 'active' }]);
    expect(routesOfDomain()).toHaveLength(1);
  });
});

it('reports no warning when Cloudflare deleted the custom hostname before', async () => {
  const { add, remove } = await liveProject();
  const { body } = await add();
  answerHostnameDeletion = () => cfError('The custom hostname was not found.', 404, 1436);

  expect(await remove(body.id)).toEqual({ ok: true });
});

it('creates missing routes past 100 domains whose pattern goes to another Worker', async () => {
  const { project } = await liveProject();
  await env.db.insert(domains).values(
    Array.from({ length: 101 }, (_, index) => ({
      id: `dom_${index}`,
      project_id: project.id,
      hostname: `d${index}.corp.test`,
      cf_hostname_id: `ch-${index}`,
      status: 'active' as const,
      created_at: new Date(index).toISOString(),
    })),
  );
  routes = Array.from({ length: 100 }, (_, index) => ({
    id: `theirs-${index}`,
    pattern: `d${index}.corp.test/*`,
    script: 'their-worker',
  }));

  await run('0 * * * *');
  expect(routes.at(-1)).toMatchObject({ pattern: 'd100.corp.test/*', script: ROUTER });
  expect(routes).toHaveLength(101);
});

it.each([
  [429, 1, 1],
  // Each of these failures can hide a created route, so the list is read again.
  [408, 3, 4],
  [500, 3, 4],
  [400, 101, 1],
  // Another request can have created the route, so the list is read again.
  [409, 101, 102],
])(
  'stops or continues the hourly run when Cloudflare returns %i for each new route',
  async (code, creates, lists) => {
    const { project } = await liveProject();
    await env.db.insert(domains).values(
      Array.from({ length: 101 }, (_, index) => ({
        id: `dom_${index}`,
        project_id: project.id,
        hostname: `d${index}.corp.test`,
        cf_hostname_id: `ch-${index}`,
        status: 'active' as const,
      })),
    );
    answerRoutes = (method) => (method === 'POST' ? cfError('Failed', code) : undefined);

    await run('0 * * * *');
    expect(routeCalls).toEqual({ GET: lists, POST: creates });
  },
);

it('leaves the route of a domain that is added again, but not verified, to its activation', async () => {
  const { add, status, remove } = await liveProject();
  const old = await add();
  await status(old.body.id);
  await remove(old.body.id);
  hostname = { status: 'pending', ssl: { status: 'initializing', method: 'http', type: 'dv' } };
  const { body } = await add();
  await makeJobsDue();
  await run(FAST_CRON);
  expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  expect(routesOfDomain()).toEqual([]);

  hostname = verified;
  expect(await status(body.id)).toMatchObject({ status: 'active' });
  expect(routesOfDomain()).toHaveLength(1);
});

it.each(['GET', 'POST'])(
  '`void domain status` of an active domain says so when Cloudflare fails to %s routes',
  async (failing) => {
    const { add, request, status } = await liveProject();
    const { body } = await add();
    await status(body.id);
    routes = [];
    env.SANDBOX_CONCURRENCY_COUNTER = readBudgetNamespace().namespace;
    let code = 503;
    answerRoutes = (method) => (method === failing ? cfError('Unavailable', code) : undefined);

    const answer = await status(body.id);
    expect(answer).toMatchObject({ status: 'active' });
    expect(answer).not.toHaveProperty('route_problem');

    code = 429;
    expect((await request(`/domains/${body.id}`)).status).toBe(503);
  },
);

it('`void domain status` of an active domain creates its missing route, or returns why it cannot', async () => {
  const { add, status } = await liveProject();
  const { body } = await add();
  await status(body.id);
  routes = [];
  answerRoutes = (method) =>
    method === 'POST' ? cfError('Authentication error', 403, 10_000) : undefined;
  expect(await status(body.id)).toMatchObject({
    status: 'active',
    awaiting_deployment: false,
    route_problem: expect.stringContaining('Workers Routes: Edit on the zone example.com'),
  });

  answerRoutes = undefined;
  expect(await status(body.id)).not.toHaveProperty('route_problem');
  expect(routesOfDomain()).toHaveLength(1);
});

/** `void domain status`, sent to this API. Returns what it prints. */
async function domainStatusInCli(token: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-domain-status-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  vi.stubEnv('VOID_API_URL', 'http://localhost');
  vi.stubEnv('VOID_TOKEN', token);
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', root);
  onTestFinished(() => void vi.unstubAllEnvs());
  savePlatformConnection({
    accountId: null,
    apiUrl: 'http://localhost',
    applicationDomain: PLATFORM.SITE_DOMAIN,
    displayName: 'Test platform',
    installationId: null,
    kind: 'connected',
    proxyUrl: null,
  });
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    return new URL(request.url).hostname === 'localhost'
      ? app.fetch(request, env)
      : serveCloudflare(input, init);
  });
  let printed = '';
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  try {
    await runDomainCommand(root, {
      subcommand: 'status',
      hostname: HOSTNAME,
      projectSlug: 'wiki',
    });
  } finally {
    stdout.mockRestore();
  }
  return stripVTControlCharacters(printed).replaceAll('│', ' ').replaceAll(/\s+/g, ' ');
}

describe('a route that Cloudflare rejects', () => {
  /** Another Worker gets the pattern after the API read the list. */
  const takenAfterTheList = () => {
    routes.push({ id: 'theirs', pattern: ROUTE, script: 'their-worker' });
    return cfError('A route with the same pattern already exists.', 409, 10_020);
  };
  const REJECTED = `Cloudflare didn't accept the Workers route ${ROUTE} in the zone example.com (HTTP 400: Invalid route pattern). A platform administrator has to fix this in Cloudflare. The platform then tries again automatically.`;
  const TAKEN = `already has a route for ${ROUTE} that doesn't go to this platform`;

  describe.each<[name: string, reject: () => Response, reason: string]>([
    ['with a 400', () => cfError('Invalid route pattern.', 400, 10_022), REJECTED],
    ['with a 409, because another Worker has it', takenAfterTheList, TAKEN],
  ])('%s', (_name, reject, reason) => {
    it.each(['pending', 'active'] as const)(
      'is the reason in the status of a domain that is %s',
      async (state) => {
        const { add, request, status, token } = await liveProject();
        const { body } = await add();
        if (state === 'active') {
          await status(body.id);
          routes = [];
        }
        answerRoutes = (method) => (method === 'POST' ? reject() : undefined);

        const printed = await domainStatusInCli(token);
        const response = await request(`/domains/${body.id}`);

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          status: state,
          route_problem: expect.stringContaining(reason),
        });
        expect(printed).toContain(
          state === 'pending'
            ? 'Status: awaiting_platform — '
            : 'Status: active — Live. Workers route: ',
        );
        expect(printed).toContain(reason);
      },
    );

    it('leaves the domain pending in the scheduled check, until Cloudflare accepts it', async () => {
      const { add } = await liveProject();
      await add();
      answerRoutes = (method) => (method === 'POST' ? reject() : undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await run(FAST_CRON);

      expect(await env.db.select().from(domains)).toMatchObject([{ status: 'pending' }]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(reason));

      answerRoutes = undefined;
      routes = [];
      await run(FAST_CRON);
      expect(await env.db.select().from(domains)).toMatchObject([{ status: 'active' }]);
      expect(routesOfDomain()).toHaveLength(1);
    });
  });

  it('is no problem after a 409 if another request of this platform created it', async () => {
    const { add, status } = await liveProject();
    const { body } = await add();
    answerRoutes = (method) => {
      if (method !== 'POST') {
        return undefined;
      }
      addRoute(ROUTE, ROUTER);
      return cfError('A route with the same pattern already exists.', 409, 10_020);
    };

    const answer = await status(body.id);
    expect(answer).toMatchObject({ status: 'active' });
    expect(answer).not.toHaveProperty('route_problem');
    expect(routesOfDomain()).toHaveLength(1);
  });

  it.each([408, 500])('is not the reason after a %i, which can be temporary', async (code) => {
    const { add, request } = await liveProject();
    const { body } = await add();
    answerRoutes = (method) => (method === 'POST' ? cfError('Try again', code) : undefined);

    const response = await request(`/domains/${body.id}`);
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(await env.db.select().from(domains)).toMatchObject([{ status: 'pending' }]);
  });
});

it.each([
  ['the domain became active on an older version of the platform', false],
  ['someone deleted the route in Cloudflare', true],
])('creates the missing route within an hour when %s', async (_label, hadRoute) => {
  const { project } = await liveProject();
  await env.db.insert(domains).values({
    id: 'dom_old',
    project_id: project.id,
    hostname: HOSTNAME,
    cf_hostname_id: 'ch-1',
    status: 'active',
  });

  if (hadRoute) {
    await run('0 * * * *');
    routes = routes.filter(({ pattern }) => pattern !== ROUTE);
  }

  await run('0 * * * *');

  expect(routes).toContainEqual(expect.objectContaining({ pattern: ROUTE, script: ROUTER }));
});

/** Domains of one project, each with its own custom hostname. */
async function addDomains(
  count: number,
  values: Readonly<{ status: 'pending' | 'active'; created_at?: string }>,
) {
  const { project } = await liveProject();
  await env.db.insert(domains).values(
    Array.from({ length: count }, (_, index) => ({
      id: `dom_${String(index).padStart(3, '0')}`,
      project_id: project.id,
      hostname: `d${index}.corp.test`,
      cf_hostname_id: `ch-${index}`,
      ...values,
    })),
  );
}

it.each<[string, Partial<WorkerRoute>]>([
  ['destination', { script: 'their-worker' }],
  ['pattern', { pattern: 'theirs.corp.test/*' }],
])(
  'leaves a route that got another %s while a project with two domains is deleted',
  async (_label, change) => {
    const { add, status, request } = await liveProject();
    for (const name of ['a.corp.test', 'b.corp.test']) {
      const { body } = await add(name);
      expect(await status(body.id)).toMatchObject({ status: 'active' });
    }
    answerRoutes = (method, id) => {
      if (method === 'DELETE') {
        answerRoutes = undefined;
        routes = routes.map((route) =>
          route.id !== id && route.pattern !== '*.apps.example.com/*'
            ? { ...route, ...change }
            : route,
        );
      }
      return undefined;
    };

    expect((await request('', { method: 'DELETE' })).status).toBe(200);
    await makeJobsDue();
    await run(FAST_CRON);
    expect(routes).toEqual([
      expect.objectContaining({ pattern: '*.apps.example.com/*' }),
      expect.objectContaining(change),
    ]);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  },
);

// Some of these handle hundreds of domains, which is slow on a busy machine.
describe('the hourly run', { timeout: 20_000 }, () => {
  const requests = () => vi.mocked(fetch).mock.calls.length;
  const eightDaysAgo = () => new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();

  // Each domain takes two requests, so one run gets to at most 150 of them.
  it('makes at most 300 requests for 160 old domains whose route Cloudflare rejects', async () => {
    await addDomains(160, { status: 'pending', created_at: eightDaysAgo() });
    const read = new Set<string>();
    // The rate limit ends the second run after the last domain, so it doesn't start over.
    answerRoutes = (method) =>
      method === 'POST' ? cfError('Failed', read.size === 160 ? 429 : 400) : undefined;
    let twice = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input.includes('/custom_hostnames/')) {
          twice += read.has(input) ? 1 : 0;
          read.add(input);
        }
        return serveCloudflare(input, init);
      }),
    );

    await run('0 * * * *');
    expect(requests()).toBeLessThanOrEqual(300);
    expect(twice).toBe(0);
    await run('0 * * * *');
    expect(read.size).toBe(160);
  });

  // Cloudflare's documentation has no pages for this list.
  it('reads the other pages when Cloudflare splits the list of routes', async () => {
    await addDomains(2, { status: 'active' });
    const rows = await env.db.select().from(domains);
    const listed = rows.map(({ hostname: name }, index) => ({
      id: `listed-${index}`,
      pattern: `${name}/*`,
      script: ROUTER,
    }));
    const pages: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const { pathname, search, searchParams } = new URL(input);
        if (!pathname.endsWith('/workers/routes') || init?.method !== 'GET') {
          return serveCloudflare(input, init);
        }
        pages.push(search);
        const page = Number(searchParams.get('page') ?? 1);
        return Response.json({
          success: true,
          errors: [],
          result: [listed[page - 1]],
          result_info: { page, per_page: 1, total_pages: 2 },
        });
      }),
    );

    await run('0 * * * *');
    expect(pages).toEqual(['', '?page=2']);
    expect(routeCalls.POST).toBeUndefined();
  });

  it('stops at the first rate limit', async () => {
    await addDomains(200, { status: 'pending', created_at: eightDaysAgo() });
    answerRoutes = (method) => (method === 'POST' ? cfError('Slow down', 429) : undefined);

    await run('0 * * * *');
    // The custom hostname, the zone's routes, and the new route.
    expect(requests()).toBe(3);
  });

  it('stops after three failures of Cloudflare in a row', async () => {
    await addDomains(10, { status: 'pending' });
    answerRoutes = (method) => (method === 'POST' ? cfError('Unavailable', 503) : undefined);

    await run('0 * * * *');
    expect(routeCalls.POST).toBe(3);
  });

  it('gets to every domain when many of them fail each time', async () => {
    await addDomains(310, { status: 'active' });
    const tried = new Set<string>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (init?.method === 'POST' && input.endsWith('/workers/routes')) {
          const { pattern } = JSON.parse(String(init.body)) as { pattern: string };
          tried.add(pattern);
          // The rate limit ends the second run after the last domain, so it doesn't start over.
          return cfError('Failed', tried.size === 310 ? 429 : 400);
        }
        return serveCloudflare(input, init);
      }),
    );

    await run('0 * * * *');
    await run('0 * * * *');
    expect(tried.size).toBe(310);
  });

  it('gets to every domain when each run ends at a rate limit', async () => {
    await addDomains(3, { status: 'active' });
    const tried = new Set<string>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (init?.method === 'POST' && input.endsWith('/workers/routes')) {
          tried.add((JSON.parse(String(init.body)) as { pattern: string }).pattern);
          return cfError('Slow down', 429);
        }
        return serveCloudflare(input, init);
      }),
    );

    await run('0 * * * *');
    await run('0 * * * *');
    await run('0 * * * *');
    expect(tried.size).toBe(3);
  });

  const unverified = {
    status: 'pending',
    ssl: { status: 'initializing', method: 'http', type: 'dv' },
  };
  /** Answers the requests for custom hostnames with this method in place of Cloudflare. */
  function answerHostnames(method: string, answer: () => Response) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) =>
        input.includes('/custom_hostnames/') && (init?.method ?? 'GET') === method
          ? answer()
          : serveCloudflare(input, init),
      ),
    );
  }
  const hostnameCalls = (method: string) =>
    vi
      .mocked(fetch)
      .mock.calls.filter(
        ([input, init]) =>
          String(input).includes('/custom_hostnames/') && (init?.method ?? 'GET') === method,
      ).length;
  /** Deleted domains whose cleanup is due. */
  async function dueCleanups(count: number, kind: 'custom-domain-route' | 'custom-hostname') {
    const { project } = await liveProject('gone');
    const names = Array.from({ length: count }, (_, index) => `gone${index}.corp.test`);
    await env.db.insert(projectCleanupJobs).values(
      names.map((name) => ({
        project_id: project.id,
        kind,
        target: `${kind}:${name}`,
        payload: { zoneId: 'zone', hostnameId: name, hostname: name },
        next_attempt_at: new Date(0).toISOString(),
      })),
    );
    routes.push(...names.map((name) => ({ id: name, pattern: `${name}/*`, script: ROUTER })));
  }

  it('keeps the fast tier idle when a full batch finishes the last route check', async () => {
    await dueCleanups(50, 'custom-domain-route');
    await env.ROUTING.delete(FAST_MAINTENANCE_KEY);

    await run('0 * * * *');
    expect(await env.db.select().from(projectCleanupJobs)).toHaveLength(0);
    expect(await env.ROUTING.get(FAST_MAINTENANCE_KEY)).toBeNull();
  });

  it('continues a backlog of route checks on the next fast tick on an idle platform', async () => {
    await dueCleanups(51, 'custom-domain-route');
    await env.ROUTING.delete(FAST_MAINTENANCE_KEY);

    await run('0 * * * *');
    expect(await env.db.select().from(projectCleanupJobs)).toHaveLength(1);
    await run(FAST_CRON);
    expect(await env.db.select().from(projectCleanupJobs)).toHaveLength(0);
  });

  it.each(['DELETE', 'PATCH'])(
    'stops when Cloudflare fails three times to %s a custom hostname',
    async (method) => {
      hostname = unverified;
      await addDomains(10, {
        status: 'pending',
        ...(method === 'DELETE' ? { created_at: eightDaysAgo() } : {}),
      });
      answerHostnames(method, () => cfError('Unavailable', 503));

      await run('0 * * * *');
      expect(hostnameCalls(method)).toBe(3);
      expect(await env.db.select().from(domains)).toHaveLength(10);
    },
  );

  it('counts failures in a row past domains that need no request', async () => {
    const suspended = await createTestUser(env.db, 'suspended-owner');
    await env.db
      .update(users)
      .set({ suspended_reason: 'tos_violation' })
      .where(eq(users.id, suspended.id));
    const theirs = await createTestProject(env.db, suspended.id, 'suspended');
    await addDomains(10, { status: 'pending' });
    // Each second domain belongs to the suspended owner, so the run skips it.
    for (let index = 1; index < 10; index += 2) {
      await env.db
        .update(domains)
        .set({ project_id: theirs.id })
        .where(eq(domains.id, `dom_00${index}`));
    }
    answerHostnames('GET', () => cfError('Unavailable', 503));

    await run('0 * * * *');
    expect(hostnameCalls('GET')).toBe(3);
  });

  it('counts the cleanup of deleted domains toward its 300 requests', async () => {
    hostname = unverified;
    await dueCleanups(50, 'custom-domain-route');
    await addDomains(200, { status: 'pending' });

    await run('0 * * * *');
    expect(requests()).toBeLessThanOrEqual(300);
    expect(routes).toHaveLength(1);
    expect(hostnameCalls('GET')).toBeGreaterThan(50);
  });

  const dueJobs = () =>
    env.db
      .select()
      .from(projectCleanupJobs)
      .where(lte(projectCleanupJobs.next_attempt_at, new Date().toISOString()));

  it.each(['custom-domain-route', 'custom-hostname'] as const)(
    'does nothing more for domains after a cleanup (%s) got a 429',
    async (kind) => {
      await dueCleanups(20, kind);
      await addDomains(5, { status: 'pending' });
      if (kind === 'custom-hostname') {
        answerHostnames('DELETE', () => cfError('Slow down', 429));
      } else {
        answerRoutes = (method) => (method === 'DELETE' ? cfError('Slow down', 429) : undefined);
      }

      await run('0 * * * *');
      expect(hostnameCalls('GET')).toBe(0);
      // Five jobs run at once. The others were not started, so the next run can take them.
      expect((await dueJobs()).length).toBeGreaterThanOrEqual(10);
    },
  );

  describe.each(['0 * * * *', FAST_CRON])('in a run at %s', (cron) => {
    it.each<['custom-domain-route' | 'custom-hostname', 408 | 500 | 'timeout']>([
      ['custom-domain-route', 408],
      ['custom-domain-route', 500],
      ['custom-domain-route', 'timeout'],
      ['custom-hostname', 408],
      ['custom-hostname', 500],
      ['custom-hostname', 'timeout'],
    ])('activates verified domains when every cleanup (%s) fails (%s)', async (kind, failure) => {
      await dueCleanups(20, kind);
      await addDomains(5, { status: 'pending', created_at: new Date().toISOString() });
      const fail = () => {
        if (failure === 'timeout') {
          throw new DOMException('The request timed out', 'TimeoutError');
        }
        return cfError('Failed', failure);
      };
      if (kind === 'custom-hostname') {
        answerHostnames('DELETE', fail);
      } else {
        answerRoutes = (method) => (method === 'DELETE' ? fail() : undefined);
      }

      await run(cron);
      const rows = await env.db.select().from(domains);
      expect(rows.map(({ status }) => status)).toEqual(Array(5).fill('active'));
      // The cleanups themselves still end after three failures in a row.
      expect((await dueJobs()).length).toBeGreaterThanOrEqual(10);
    });
  });

  it('does nothing more for domains after the deletion of an expired preview got a 429', async () => {
    const owner = await createTestUser(env.db, 'preview-owner');
    const project = await createTestPreviewProject(env.db, owner.id, 'preview-old');
    await env.db
      .update(projects)
      .set({ preview_expires_at: new Date(0).toISOString() })
      .where(eq(projects.id, project.id));
    await env.db.insert(domains).values({
      id: 'dom_preview',
      project_id: project.id,
      hostname: HOSTNAME,
      cf_hostname_id: 'ch-preview',
      status: 'active',
    });
    await addDomains(5, { status: 'pending' });
    answerHostnames('DELETE', () => cfError('Slow down', 429));

    await run('0 * * * *');
    expect(hostnameCalls('DELETE')).toBe(1);
    expect(hostnameCalls('GET')).toBe(0);
    // The cleanup jobs keep what is left of the preview's domain.
    const jobs = await env.db.select().from(projectCleanupJobs);
    expect(jobs.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(['custom-domain-route', 'custom-hostname']),
    );
  });

  it('starts no other cleanup after three failures when one that started earlier succeeds', async () => {
    await dueCleanups(20, 'custom-hostname');
    const first = holdRequest();
    let deletions = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (!input.includes('/custom_hostnames/') || init?.method !== 'DELETE') {
          return serveCloudflare(input, init);
        }
        deletions += 1;
        if (deletions === 1) {
          await first.hold();
          return cfSuccess({});
        }
        return cfError('Unavailable', 503);
      }),
    );

    const ended = run('0 * * * *');
    await first.reached;
    // The other four of the five jobs that run at once have failed.
    await vi.waitFor(async () => {
      const failed = await env.db
        .select()
        .from(projectCleanupJobs)
        .where(isNotNull(projectCleanupJobs.last_error));
      expect(failed.length).toBeGreaterThanOrEqual(4);
    });
    first.release();
    await ended;
    expect((await dueJobs()).length).toBeGreaterThanOrEqual(10);
  });

  /** A clock that only moves when the test moves it. */
  function stubClock() {
    const start = Date.now();
    let passed = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => start + passed);
    return {
      seconds: () => passed / 1000,
      pass(seconds: number) {
        passed += seconds * 1000;
      },
    };
  }

  it('starts no request after its minute in the middle of a slow domain', async () => {
    await addDomains(2, { status: 'pending' });
    const clock = stubClock();
    const startedAt: Array<number> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        startedAt.push(clock.seconds());
        clock.pass(35);
        return serveCloudflare(input, init);
      }),
    );

    // One domain takes three requests: its custom hostname, the zone's routes, and the new route.
    await run(FAST_CRON);
    expect(startedAt).toEqual([0, 35]);
  });

  type FailedCall =
    | 'GET hostname'
    | 'PATCH hostname'
    | 'DELETE hostname'
    | 'GET routes'
    | 'GET route'
    | 'POST route'
    | 'DELETE route';
  type Failure = 400 | 408 | 429 | 500 | 'timeout';
  const FAILURES: ReadonlyArray<Failure> = [400, 408, 429, 500, 'timeout'];

  /** Calls `fail` for each request of this kind. The other requests get Cloudflare's answer. */
  function interceptCall(
    call: FailedCall,
    fail: (input: string, init?: RequestInit) => Response | Promise<Response>,
  ) {
    const [method, resource] = call.split(' ');
    const paths = {
      hostname: /\/custom_hostnames\/[^/]+$/,
      routes: /\/workers\/routes$/,
      route: method === 'POST' ? /\/workers\/routes$/ : /\/workers\/routes\/[^/]+$/,
    };
    const path = paths[resource as keyof typeof paths];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) =>
        (init?.method ?? 'GET') === method && path.test(new URL(input).pathname)
          ? fail(input, init)
          : serveCloudflare(input, init),
      ),
    );
  }
  function failWith(failure: Failure): Response {
    if (failure === 'timeout') {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    }
    return cfError('Failed', failure);
  }

  it.each(
    (
      ['GET hostname', 'PATCH hostname', 'DELETE hostname', 'GET routes', 'POST route'] as const
    ).flatMap((call) => FAILURES.map((failure) => [call, failure] as const)),
  )('goes on or ends as it should when %s fails with %s', async (call, failure) => {
    hostname = call === 'GET routes' || call === 'POST route' ? verified : unverified;
    await addDomains(4, {
      status: 'pending',
      ...(call === 'DELETE hostname' && { created_at: eightDaysAgo() }),
    });
    let failed = 0;
    interceptCall(call, () => {
      failed += 1;
      return failWith(failure);
    });
    await run('0 * * * *');
    // A 4xx is about one domain, so all four have their turn. The list of the routes is the same
    // for all, so a 4xx for it isn't repeated. A rate limit ends the run, and so do three failures.
    const turns = { 400: 4, 408: 3, 429: 1, 500: 3, timeout: 3 }[failure];
    expect(failed).toBe(call === 'GET routes' && failure === 400 ? 1 : turns);
    expect(await env.db.select().from(domains)).toHaveLength(4);

    // The next run starts after the last domain tried, or with the second one after a whole pass.
    vi.stubGlobal('fetch', vi.fn(serveCloudflare));
    await run('0 * * * *');
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toMatch(
      new RegExp(`/ch-${turns === 4 ? 1 : turns}$`),
    );
    const left = await env.db.select().from(domains);
    expect(left.map(({ status }) => status)).toEqual(
      call === 'DELETE hostname' ? [] : Array(4).fill(hostname === verified ? 'active' : 'pending'),
    );
  });

  it.each(
    (['GET routes', 'GET route', 'DELETE route'] as const).flatMap((call) =>
      [...FAILURES, 'time'].map((failure) => [call, failure] as [typeof call, Failure | 'time']),
    ),
  )('keeps a cleanup job when %s fails with %s', async (call, failure) => {
    hostname = unverified;
    await dueCleanups(1, 'custom-domain-route');
    await addDomains(1, { status: 'pending' });
    const clock = stubClock();
    interceptCall(call, (input, init) => {
      if (failure !== 'time') {
        return failWith(failure);
      }
      clock.pass(301);
      return serveCloudflare(input, init);
    });

    await run('0 * * * *');
    const jobs = await env.db.select().from(projectCleanupJobs);
    // The deletion is the last request, so its time over leaves nothing to do.
    const finished = call === 'DELETE route' && failure === 'time';
    expect(jobs.map(({ last_error }) => typeof last_error)).toEqual(finished ? [] : ['string']);
    expect(hostnameCalls('GET')).toBe(failure === 429 || failure === 'time' ? 0 : 1);

    vi.stubGlobal('fetch', vi.fn(serveCloudflare));
    await makeJobsDue();
    await run('0 * * * *');
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
    expect(routes).toHaveLength(1);
    expect(hostnameCalls('GET')).toBe(1);
  });

  it('gets to the other domains when one is always too slow, and then to that one again', async () => {
    hostname = unverified;
    await addDomains(3, { status: 'pending' });
    const clock = stubClock();
    let read: Array<string> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const id = input.split('/custom_hostnames/')[1];
        if (!id) {
          return serveCloudflare(input, init);
        }
        read.push(id);
        if (id !== 'ch-0') {
          return serveCloudflare(input, init);
        }
        // Its minute is over before the request for the zone's routes.
        clock.pass(61);
        return cfSuccess({ id, ...verified });
      }),
    );
    const readInRun = async () => {
      read = [];
      await run(FAST_CRON);
      return read;
    };

    expect(await readInRun()).toEqual(['ch-0']);
    expect(await readInRun()).toEqual(['ch-1', 'ch-2', 'ch-0']);
    // The other domains had used a part of the time, so it gets a whole minute once.
    expect(await readInRun()).toEqual(['ch-0']);
    expect(await readInRun()).toEqual(['ch-1', 'ch-2', 'ch-0']);
  });

  it('starts with another domain after a run that was stopped in the middle', async () => {
    hostname = unverified;
    await addDomains(2, { status: 'pending' });
    const held = holdRequest();
    holdHostname = held.hold;
    const stopped = run(FAST_CRON);
    await held.reached;
    holdHostname = undefined;
    vi.mocked(fetch).mockClear();

    await run(FAST_CRON);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toMatch(/\/ch-1$/);
    held.release();
    await stopped;
  });

  it('lists the routes again after a failure, and still deletes expired domains', async () => {
    await addDomains(4, { status: 'pending' });
    await env.db.update(domains).set({ status: 'active' }).where(eq(domains.id, 'dom_000'));
    await env.db
      .update(domains)
      .set({ created_at: eightDaysAgo() })
      .where(eq(domains.id, 'dom_003'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) =>
        input.endsWith('/custom_hostnames/ch-3') && (init?.method ?? 'GET') === 'GET'
          ? cfSuccess({ id: 'ch-3', ...unverified })
          : serveCloudflare(input, init),
      ),
    );
    let lists = 0;
    answerRoutes = (method, id) => {
      lists += method === 'GET' && !id ? 1 : 0;
      return lists === 1 ? cfError('Bad gateway', 502) : undefined;
    };

    await run('0 * * * *');
    expect(lists).toBe(2);
    const left = await env.db.select().from(domains).orderBy(domains.id);
    expect(left.map(({ id, status }) => `${id} ${status}`)).toEqual([
      'dom_000 active',
      'dom_001 active',
      'dom_002 active',
    ]);
  });

  it('counts a failed list once when several cleanups wait for it', async () => {
    hostname = unverified;
    await dueCleanups(5, 'custom-domain-route');
    await addDomains(1, { status: 'pending' });
    answerRoutes = async (method, id) => {
      if (method !== 'GET' || id) {
        return undefined;
      }
      answerRoutes = undefined;
      // All five jobs have started, so they wait for this list.
      await vi.waitFor(async () => {
        const jobs = await env.db.select().from(projectCleanupJobs);
        expect(jobs.map(({ attempts }) => attempts)).toEqual([1, 1, 1, 1, 1]);
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      return cfError('Bad gateway', 502);
    };

    await run('0 * * * *');
    expect(hostnameCalls('GET')).toBe(1);
    await makeJobsDue();
    await run('0 * * * *');
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
    expect(routes).toHaveLength(1);
  });

  it('counts the time of cleanups that run at once only once', async () => {
    hostname = unverified;
    await dueCleanups(10, 'custom-hostname');
    await addDomains(1, { status: 'pending' });
    const clock = stubClock();
    let waiting: Array<() => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
            // Five jobs run at once, and all five take the same 40 seconds.
            if (waiting.length === 5) {
              clock.pass(40);
              waiting.forEach((finish) => finish());
              waiting = [];
            }
          });
        }
        return serveCloudflare(input, init);
      }),
    );

    await run('0 * * * *');
    expect(clock.seconds()).toBe(80);
    expect(hostnameCalls('DELETE')).toBe(10);
    expect(hostnameCalls('GET')).toBe(1);
  });

  it('ends after five minutes, and the next run goes on from there', async () => {
    hostname = unverified;
    await addDomains(20, { status: 'pending' });
    const now = Date.now.bind(Date);
    let passed = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + passed);
    const read = new Set<string>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input.includes('/custom_hostnames/') && (init?.method ?? 'GET') === 'GET') {
          read.add(input);
        }
        passed += 30_000;
        return serveCloudflare(input, init);
      }),
    );

    // Each domain takes two requests, so one minute.
    await run('0 * * * *');
    expect(read.size).toBe(5);
    await run('0 * * * *');
    await run('0 * * * *');
    await run('0 * * * *');
    expect(read.size).toBe(20);
  });

  it('keeps an old domain when Cloudflare limits the deletion of its custom hostname', async () => {
    await addDomains(1, { status: 'pending', created_at: eightDaysAgo() });
    hostname = { status: 'pending', ssl: { status: 'initializing', method: 'http', type: 'dv' } };
    answerHostnameDeletion = () => cfError('Slow down', 429);
    await run('0 * * * *');
    expect(await env.db.select().from(domains)).toHaveLength(1);

    answerHostnameDeletion = undefined;
    await run('0 * * * *');
    expect(await env.db.select().from(domains)).toEqual([]);
  });
});

it.each([
  ['null', null],
  ['a list', [{ id: 'route-2', pattern: ROUTE, script: ROUTER }]],
  ['a route without a Worker', { id: 'route-2', pattern: ROUTE }],
  ['a route without a pattern', { id: 'route-2', script: ROUTER }],
])('tries again when Cloudflare returns %s for one route', async (_label, result) => {
  const { add, status, remove } = await liveProject();
  const { body } = await add();
  await status(body.id);
  answerRoutes = (method, id) => (method === 'GET' && id ? cfSuccess(result) : undefined);

  expect((await remove(body.id)).warnings).toHaveLength(1);
  await makeJobsDue();
  await run(FAST_CRON);
  expect(await env.db.select().from(projectCleanupJobs)).toHaveLength(1);

  answerRoutes = undefined;
  await makeJobsDue();
  await run(FAST_CRON);
  expect(routesOfDomain()).toEqual([]);
  expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
});

describe('`void domain status` at a rate limit', () => {
  const rateLimit = () =>
    new Response('Slow down', { status: 429, headers: { 'Retry-After': '600' } });

  it.each(['GET', 'POST'])(
    'waits as long as Cloudflare says for a route request (%s)',
    async (limited) => {
      const { add, request, status } = await liveProject();
      const { body } = await add();
      await status(body.id);
      routes = [];
      // The custom hostname, the zone's routes, and the new route.
      env.SANDBOX_CONCURRENCY_COUNTER = readBudgetNamespace({ limit: 3 }).namespace;
      answerRoutes = (method) => (method === limited ? rateLimit() : undefined);

      const response = await request(`/domains/${body.id}`);
      expect(response.status).toBe(503);
      expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(590);
      // The first one is from the activation.
      expect(routeCalls.GET).toBe(2);

      const before = vi.mocked(fetch).mock.calls.length;
      const again = await request(`/domains/${body.id}`);
      expect(again.status).toBe(503);
      expect(Number(again.headers.get('Retry-After'))).toBeGreaterThan(590);
      expect(vi.mocked(fetch).mock.calls).toHaveLength(before);
    },
  );
});

describe('a hostname that another project adds while its old route is being deleted', () => {
  it.each(['void domain delete', 'the cleanup job'])(
    'gets no route from %s before it is verified',
    async (cleanup) => {
      const first = await liveProject();
      const old = await first.add();
      await first.status(old.body.id);
      if (cleanup === 'the cleanup job') {
        answerRoutes = (method) => (method === 'DELETE' ? cfError('Unavailable', 503) : undefined);
        await first.remove(old.body.id);
        await makeJobsDue();
      }
      const held = holdRoutes('DELETE');
      const removal = cleanup === 'the cleanup job' ? run(FAST_CRON) : first.remove(old.body.id);
      await held.reached;
      hostname = {
        status: 'pending',
        ssl: { status: 'initializing', method: 'http', type: 'dv' },
      };
      const second = await liveProject('docs');
      const { body } = await second.add();
      held.release();
      await removal;
      expect(routesOfDomain()).toEqual([]);

      await makeJobsDue();
      await run(FAST_CRON);
      expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
      expect(routesOfDomain()).toEqual([]);

      hostname = verified;
      expect(await second.status(body.id)).toMatchObject({ status: 'active' });
      expect(routesOfDomain()).toHaveLength(1);
    },
  );

  it('loses the old route with the cleanup job', async () => {
    const first = await liveProject();
    const old = await first.add();
    await first.status(old.body.id);
    answerRoutes = (method) => (method === 'DELETE' ? cfError('Unavailable', 503) : undefined);
    await first.remove(old.body.id);
    answerRoutes = undefined;
    hostname = { status: 'pending', ssl: { status: 'initializing', method: 'http', type: 'dv' } };
    await (await liveProject('docs')).add();

    await makeJobsDue();
    await run(FAST_CRON);
    expect(routesOfDomain()).toEqual([]);
  });

  it('keeps its routing entry when a second deletion for the old project overlaps', async () => {
    const first = await liveProject();
    const old = await first.add();
    await first.status(old.body.id);
    const second = await liveProject('docs');
    let next: Awaited<ReturnType<typeof second.add>> | undefined;
    // The second request has read the domain. Before it has the lock, the first one ends and the
    // other project gets the hostname.
    const transaction = env.db.transaction.bind(env.db);
    vi.spyOn(env.db, 'transaction').mockImplementationOnce(async (...args) => {
      expect(await first.remove(old.body.id)).toMatchObject({ ok: true });
      next = await second.add();
      expect(await second.status(next.body.id)).toMatchObject({ status: 'active' });
      return transaction(...args);
    });

    const overlapping = await first.request(`/domains/${old.body.id}`, { method: 'DELETE' });
    expect(JSON.parse(String(await env.ROUTING.get(`domain:${HOSTNAME}`)))).toMatchObject({
      projectId: second.project.id,
    });
    expect(await second.status(String(next?.body.id))).toMatchObject({ status: 'active' });
    expect(routesOfDomain()).toHaveLength(1);
    expect(overlapping.status).toBe(404);
  });

  it('has a route when the deletion ends just before it becomes active', async () => {
    const first = await liveProject();
    const old = await first.add();
    await first.status(old.body.id);
    const held = holdRoutes('DELETE');
    const removal = first.remove(old.body.id);
    await held.reached;
    const second = await liveProject('docs');
    const { body } = await second.add();
    // Its activation found the old route. Let the deletion end before the domain is active.
    const transaction = env.db.transaction.bind(env.db);
    vi.spyOn(env.db, 'transaction').mockImplementationOnce(async (...args) => {
      held.release();
      await removal;
      expect(routesOfDomain()).toEqual([]);
      return transaction(...args);
    });

    expect(await second.status(body.id)).toMatchObject({ status: 'active' });
    expect(routesOfDomain()).toHaveLength(1);
  });
});
