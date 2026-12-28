import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  parsePlatformInstallationManifest,
  PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY,
  serializePlatformCapabilities,
} from '@void/platform';
import type { PlatformCapabilities, PlatformInstallationManifest } from '@void/platform';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import type { ApiEnv } from '../../src/env.ts';
import app, { FAST_CRON, scheduled } from '../../src/index.ts';
import { deployments, operatorEvents, projects } from '../../src/schema.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createMockExecutionContext,
  createOperatorToken,
  createTestDeployment,
  createTestProject,
  createTestUser,
  MemoryKVNamespace,
  readBudgetNamespace,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const INSTALLATION_ID = 'team-a1b2c3d4';
const UPDATED = '2026-10-05T00:00:00.000Z';

type InstalledEnv = TestEnv & {
  PLATFORM_CAPABILITIES?: string;
  PLATFORM_DISPLAY_NAME: string;
  PLATFORM_INSTALLATION_ID: string;
  PLATFORM_ZONE: string;
};

let env: InstalledEnv;
let operatorToken: string;
let userJwt: string;
let userId: string;
/** Paths of the requests to Cloudflare. */
let requests: Array<string>;
let answerCloudflare: (path: string, method: string) => Response;

function installation(capabilities: Partial<PlatformCapabilities>): PlatformInstallationManifest {
  const deployment = createPlatformDeploymentManifest({
    application: { baseDomain: 'example.app', zoneName: 'example.app' },
    capabilities,
    displayName: 'Example',
    installationSlug: 'example',
  });
  return {
    ...createPlatformInstallationManifest({
      account: { id: 'account', name: 'Account' },
      createdAt: UPDATED,
      deployment,
      id: INSTALLATION_ID,
      ownershipNonce: 'private-owner-nonce-0123456789abcdef',
      platformVersion: '1.22.0',
    }),
    status: 'installed',
  };
}

async function saveRecord(record: object): Promise<void> {
  await env.db.execute(sql`
    INSERT INTO __void_platform_installation (singleton, installation_id, lifecycle_manifest)
    VALUES (true, ${INSTALLATION_ID}, ${JSON.stringify(record)}::jsonb)
    ON CONFLICT (singleton) DO UPDATE SET lifecycle_manifest = excluded.lifecycle_manifest`);
}

async function savedRecord(): Promise<Record<string, unknown>> {
  const { rows } = await env.db.execute<{ lifecycle_manifest: Record<string, unknown> }>(
    sql`SELECT lifecycle_manifest FROM __void_platform_installation`,
  );
  return rows[0].lifecycle_manifest;
}

async function savedCapabilities(): Promise<PlatformCapabilities> {
  return parsePlatformInstallationManifest(await savedRecord()).deployment.capabilities;
}

/** What the Workers read. */
async function publishedCapabilities(): Promise<PlatformCapabilities | null> {
  const published = await env.ROUTING.get(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY);
  return published === null
    ? null
    : parsePlatformInstallationManifest(JSON.parse(published)).deployment.capabilities;
}

/** Another isolate, which has nothing cached. */
function otherIsolate(): void {
  const { ROUTING } = env;
  env = {
    ...env,
    ROUTING: {
      get: ROUTING.get.bind(ROUTING),
      getWithMetadata: ROUTING.getWithMetadata.bind(ROUTING),
      put: ROUTING.put.bind(ROUTING),
      delete: ROUTING.delete.bind(ROUTING),
      list: ROUTING.list.bind(ROUTING),
    },
  };
}

function fetchApi(path: string, token: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request(`http://localhost${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    ),
  );
}

async function setFeature(name: string, state: string, options: { dryRun?: boolean } = {}) {
  const response = await fetchApi(`/operator/v1/features/${name}`, operatorToken, {
    state,
    ...options,
  });
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

/** An installed platform, whose Workers were deployed with the capabilities it has now. */
async function installed(capabilities: Partial<PlatformCapabilities> = {}): Promise<void> {
  const record = installation(capabilities);
  env.PLATFORM_CAPABILITIES = serializePlatformCapabilities(record.deployment.capabilities);
  await saveRecord(record);
  await env.ROUTING.put(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY, JSON.stringify(record));
}

async function capabilities(): Promise<Record<string, unknown>> {
  otherIsolate();
  return (await fetchApi('/capabilities', userJwt)).json<Record<string, unknown>>();
}

async function runCron(): Promise<void> {
  const waits: Array<Promise<unknown>> = [];
  await scheduled(
    { cron: FAST_CRON, scheduledTime: Date.now() } as ScheduledController,
    env as unknown as ApiEnv['Bindings'],
    {
      ...createMockExecutionContext(),
      waitUntil: (promise: Promise<unknown>) => void waits.push(promise),
    },
  );
  await Promise.all(waits);
}

let base: TestEnv;
beforeAll(async () => {
  base = await setupEnv();
  await base.db.execute(sql`CREATE TABLE __void_platform_installation (
    singleton boolean PRIMARY KEY, installation_id text NOT NULL,
    ownership_nonce text NOT NULL DEFAULT 'owner', lifecycle_manifest jsonb NOT NULL)`);
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(base.db);
  await base.db.execute(sql`DELETE FROM __void_platform_installation`);
  env = {
    ...base,
    AUTH_REDIRECT_URI: 'https://void.example.com/auth/callback',
    PLATFORM_DISPLAY_NAME: 'Example',
    PLATFORM_INSTALLATION_ID: INSTALLATION_ID,
    PLATFORM_ZONE: JSON.stringify({ name: 'example.app', dedicated: false }),
    SITE_DOMAIN: 'example.app',
    ROUTING: new MemoryKVNamespace() as unknown as KVNamespace,
    SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace,
  };
  const admin = await createTestUser(env.db, 'admin', 'github', undefined, 'free', 'admin');
  operatorToken = await createOperatorToken(env.db, admin);
  const user = await createTestUser(env.db);
  userJwt = user.jwt;
  userId = user.id;
  requests = [];
  answerCloudflare = () => cfSuccess([]);
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    requests.push(pathname);
    return answerCloudflare(pathname, request.method);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('turns a feature on and off without a deploy', async () => {
  await installed();
  expect(await capabilities()).toMatchObject({ vectorize: false });

  expect(await setFeature('vectorize', 'on')).toMatchObject({
    status: 200,
    body: { changed: true, published: true, target: { feature: 'vectorize', state: 'on' } },
  });
  expect(requests).toEqual([expect.stringContaining('/vectorize/v2/indexes')]);
  // The CLI reads the record in PostgreSQL before an upgrade, a repair or a rollback.
  expect(await savedCapabilities()).toMatchObject({ vectorize: true });
  expect(await capabilities()).toMatchObject({ vectorize: true });

  expect(await setFeature('vectorize', 'off')).toMatchObject({ status: 200 });
  expect(await savedCapabilities()).toMatchObject({ vectorize: false });
  expect(await capabilities()).toMatchObject({
    vectorize: false,
    offMessages: {
      vectorize:
        'This app uses Vectorize, which is off on Example. A platform administrator can turn it on with `void platform feature vectorize on`.',
    },
  });
});

it('previews a change with the projects whose live version uses the feature', async () => {
  await installed({ images: true });
  const project = await createTestProject(env.db, userId, 'web');
  const live = await createTestDeployment(env.db, project.id, 'live');
  await env.db
    .update(deployments)
    .set({ manifest: JSON.stringify({ version: 11, bindings: { images: 'IMAGES' } }) })
    .where(eq(deployments.id, live.id));
  await env.db
    .update(projects)
    .set({ active_deployment_id: live.id })
    .where(eq(projects.id, project.id));

  answerCloudflare = (path) =>
    path.endsWith('/analytics_engine/sql')
      ? Response.json({ data: [{ project_id: project.id, images: '4120' }] })
      : cfSuccess([]);
  expect(await setFeature('images', 'off', { dryRun: true })).toMatchObject({
    status: 200,
    body: {
      dryRun: true,
      changed: true,
      title: 'Images',
      platform: { name: 'Example', domain: 'example.app' },
      projects: [{ id: project.id, slug: 'web', images: 4120 }],
      whenOff: { applies: 'now' },
    },
  });
  expect(await savedCapabilities()).toMatchObject({ images: true });
});

it.each([
  [403, 424, 'token_permission_missing', 'Add Account → Pipelines → Write to it.'],
  [500, 503, 'token_check_failed', "doesn't know if the token has Account → Pipelines → Write"],
])('changes nothing when Cloudflare answers the token check with %i', async (...cases) => {
  const [answer, status, error, message] = cases;
  await installed();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  answerCloudflare = () => cfError('Failed', answer, 10_000);

  expect(await setFeature('pipelines', 'on')).toMatchObject({
    status,
    body: {
      error,
      message: expect.stringContaining(message),
      details: { feature: 'pipelines', permission: 'Account → Pipelines → Write' },
    },
  });
  expect(await savedCapabilities()).toMatchObject({ pipelines: false });
  expect(await publishedCapabilities()).toMatchObject({ pipelines: false });

  // `void platform feature` previews first, and stops there when the token is refused.
  expect(await setFeature('pipelines', 'on', { dryRun: true })).toMatchObject({ status });
  const events = await env.db.select().from(operatorEvents).orderBy(asc(operatorEvents.created_at));
  const target = JSON.stringify({ feature: 'pipelines', state: 'on' });
  expect(events).toMatchObject([
    { action: 'features/pipelines', target, status: 'failed', http_status: status },
    { action: 'features/pipelines/check', target, status: 'failed', http_status: status },
  ]);
});

it('refuses AI Search while the account has a service token', async () => {
  await installed();
  answerCloudflare = (path) => cfSuccess(path.endsWith('/tokens') ? [{ id: 'token' }] : []);
  expect(await setFeature('ai-search', 'on')).toMatchObject({
    status: 409,
    body: { message: expect.stringContaining('AI Search service token') },
  });
  expect(await savedCapabilities()).toMatchObject({ aiSearch: false });
});

it('says that Cloudflare for SaaS is off instead of naming a permission', async () => {
  await installed();
  answerCloudflare = () => cfError('No quota has been allocated for this zone.', 403, 1404);
  expect(await setFeature('custom-domains', 'on')).toMatchObject({
    status: 409,
    body: { message: expect.stringContaining("Cloudflare for SaaS isn't on") },
  });
  expect(await savedCapabilities()).toMatchObject({ customDomains: false });
});

/** The zone of the platform, as Cloudflare answers for it. */
function zoneAnswers(fallbackOrigin: object | null, put: () => Response) {
  return (path: string, method: string) =>
    !path.endsWith('/fallback_origin')
      ? cfSuccess([])
      : method === 'PUT'
        ? put()
        : fallbackOrigin
          ? cfSuccess(fallbackOrigin)
          : cfError('Not found', 404, 1551);
}

it('sets the fallback origin before it turns on custom domains', async () => {
  await installed();
  const put = vi.fn(() => cfSuccess({ origin: 'cname.example.app', status: 'active' }));
  answerCloudflare = zoneAnswers(null, put);
  expect(await setFeature('custom-domains', 'on', { dryRun: true })).toMatchObject({
    status: 200,
    body: { setup: "sets cname.example.app as the zone's fallback origin" },
  });
  expect(put).not.toHaveBeenCalled();

  expect(await setFeature('custom-domains', 'on')).toMatchObject({ status: 200 });
  expect(put).toHaveBeenCalledTimes(1);
  expect(await savedCapabilities()).toMatchObject({ customDomains: true });
});

it.each([
  [
    'another fallback origin',
    { origin: 'shops.example.app', status: 'active' },
    () => cfSuccess({}),
    409,
    'shops.example.app',
  ],
  [
    'a token that can only read',
    null,
    () => cfError('Forbidden', 403, 10_000),
    424,
    'Zone → SSL and Certificates → Edit',
  ],
  ['an error of Cloudflare', null, () => cfError('Broken', 400, 1), 502, 'Broken'],
] as const)(
  'keeps custom domains off with %s',
  async (_name, fallbackOrigin, put, status, message) => {
    await installed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    answerCloudflare = zoneAnswers(fallbackOrigin, put);
    expect(await setFeature('custom-domains', 'on')).toMatchObject({
      status,
      body: { message: expect.stringContaining(message) },
    });
    expect(await savedCapabilities()).toMatchObject({ customDomains: false });
  },
);

it('finishes a change whose publication was lost, when it runs again or at the next cron', async () => {
  await installed({ images: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const put = env.ROUTING.put.bind(env.ROUTING);
  env.ROUTING.put = async () => {
    throw new Error('KV is down');
  };
  expect(await setFeature('images', 'off')).toMatchObject({
    status: 200,
    body: { changed: true, published: false },
  });
  expect(await publishedCapabilities()).toMatchObject({ images: true });

  env.ROUTING.put = put;
  expect(await setFeature('images', 'off')).toMatchObject({
    status: 200,
    body: { changed: false, published: true },
  });
  expect(await publishedCapabilities()).toMatchObject({ images: false });

  // The same loss, with nobody trying again.
  await saveRecord(installation({ images: true }));
  await runCron();
  expect(await publishedCapabilities()).toMatchObject({ images: true });
});

it.each([
  ['installed', 'upgrade', 'deploying', 'during an upgrade'],
  ['failed', 'rollback', 'failed', 'void platform status'],
] as const)(
  'is read-only while a platform with the status %s runs %s',
  async (status, action, phase, message) => {
    await installed();
    const record = installation({});
    await saveRecord({
      ...record,
      status,
      operation: {
        id: 'operation',
        action,
        fromVersion: '1.21.0',
        toVersion: '1.22.0',
        phase,
        startedAt: UPDATED,
        updatedAt: UPDATED,
      },
    });
    expect(await setFeature('images', 'on')).toMatchObject({
      status: 409,
      body: { error: 'lifecycle_busy', message: expect.stringContaining(message) },
    });
    expect(await savedCapabilities()).toMatchObject({ images: false });
  },
);

it('keeps both of two changes made at once', async () => {
  await installed();
  const results = await Promise.all([setFeature('images', 'on'), setFeature('media', 'on')]);
  expect(results.map(({ status }) => status)).toEqual([200, 200]);
  expect(await savedCapabilities()).toMatchObject({ images: true, media: true });
  expect(await publishedCapabilities()).toMatchObject({ images: true, media: true });
});

it('keeps what a newer CLI saved in the record', async () => {
  await installed();
  await saveRecord({ ...installation({}), savedByNewerCli: { keep: true } });
  await setFeature('media', 'on');
  expect(await savedRecord()).toMatchObject({ savedByNewerCli: { keep: true } });
});

it("doesn't take a feature for off when the settings can't be read", async () => {
  await installed({ customDomains: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { ROUTING } = env;
  env.ROUTING = {
    ...env.ROUTING,
    get: async (key: string) => {
      if (key === PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY) {
        throw new Error('KV is down');
      }
      return ROUTING.get(key);
    },
  } as unknown as KVNamespace;
  const response = await fetchApi('/capabilities', userJwt);
  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('5');
});

it('uses the deployed list on a platform that has not published a record', async () => {
  await installed({ images: true });
  await env.ROUTING.delete(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY);
  expect(await capabilities()).toMatchObject({ images: true, vectorize: false });
});

it('refuses new domains when custom domains are off, but lists the existing ones', async () => {
  await installed();
  const project = await createTestProject(env.db, userId, 'web');
  const added = await fetchApi(`/projects/${project.id}/domains`, userJwt, {
    hostname: 'wiki.corp.example',
  });
  expect(added.status).toBe(501);
  expect(await added.json()).toMatchObject({
    message:
      'Custom domains are off on Example. A platform administrator can turn them on with `void platform feature custom-domains on`.',
  });
  expect((await fetchApi(`/projects/${project.id}/domains`, userJwt)).status).toBe(200);
});

it('refuses a rollback to a version that uses a feature that is off', async () => {
  await installed({ vectorize: true });
  const project = await createTestProject(env.db, userId, 'search');
  const deployment = await createTestDeployment(env.db, project.id, 'live');
  await env.db
    .update(deployments)
    .set({
      retained: true,
      manifest: JSON.stringify({
        version: 18,
        bindings: {
          vectorize: [{ name: 'DOCS', indexName: 'docs', dimensions: 768, metric: 'cosine' }],
        },
      }),
    })
    .where(eq(deployments.id, deployment.id));
  await setFeature('vectorize', 'off');
  otherIsolate();

  const response = await fetchApi(`/projects/${project.id}/rollback`, userJwt, {
    deploymentId: deployment.id,
  });
  expect(response.status).toBe(501);
  expect(await response.json()).toMatchObject({
    capability: 'vectorize',
    message: expect.stringContaining('This app uses Vectorize, which is off on Example.'),
  });
});

it('needs a platform administrator', async () => {
  await installed();
  const response = await fetchApi('/operator/v1/features/images', userJwt, { state: 'on' });
  expect(response.status).toBeGreaterThanOrEqual(401);
  expect(response.status).toBeLessThanOrEqual(403);
  expect(await savedCapabilities()).toMatchObject({ images: false });
});
