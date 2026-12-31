import {
  canHaveSecurityScanner,
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  parsePlatformInstallationManifest,
  PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY,
  PLATFORM_SWITCH_FEATURES,
  platformFeatureSlug,
  serializePlatformCapabilities,
} from '@void/platform';
import type { PlatformCapabilities, PlatformInstallationManifest } from '@void/platform';
import { createDefaultPlanCatalog } from '@void/platform/plans';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import adminFeatureRoutes from '../../src/admin/routes/features.ts';
import type { ApiEnv } from '../../src/env.ts';
import app, { FAST_CRON, scheduled } from '../../src/index.ts';
import { featureOperatorRoutes } from '../../src/operator/feature-routes.ts';
import { readPlanCatalog, resolvePlan, writePlanCatalog } from '../../src/plans.ts';
import { readPlatformFeatureProjects } from '../../src/platform-features.ts';
import { processPlatformQueue } from '../../src/platform-queue.ts';
import { SandboxControl } from '../../src/sandbox-control.ts';
import {
  deployments,
  domains,
  operatorEvents,
  projects,
  sandboxDrainCheckpoints,
  securityScans,
  platformSettings,
} from '../../src/schema.ts';
import { SecurityScanControl } from '../../src/security/control.ts';
import { securityLocalTreeKey } from '../../src/security/local-check.ts';
import { securityRawOutputPrefix } from '../../src/security/maintenance.ts';
import { SecurityScanScheduler } from '../../src/security/scheduler.ts';
import { memoryDurableStorage } from '../helpers/memory-storage.ts';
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
  stageUploadedAsset,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  freshEntitlement,
  insertRunningScan,
  insertSecurityScan,
  saveSecurityPolicy,
  setProjectRule,
  setProjectType,
  storedSecurityPolicy,
} from './security-fixtures.ts';

const INSTALLATION_ID = 'team-a1b2c3d4';
const UPDATED = '2026-10-05T00:00:00.000Z';
const VECTORS = { name: 'VECTORS', indexName: 'vectors', dimensions: 768, metric: 'cosine' };

type InstalledEnv = TestEnv & {
  PLATFORM_CAPABILITIES?: string;
  PLATFORM_DISPLAY_NAME: string;
  PLATFORM_INSTALLATION_ID: string;
  PLATFORM_ZONE: string;
};

let env: InstalledEnv;
let operatorToken: string;
let adminJwt: string;
let userJwt: string;
let userId: string;
/** Paths of the requests to Cloudflare. */
let requests: Array<string>;
let answerCloudflare: (path: string, method: string, body: string) => Promise<Response> | Response;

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
      platformVersion: '1.23.0',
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

/** Sends a request as the admin dashboard does. */
function fetchAdmin(path: string, body: unknown): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          Cookie: `admin_token=${adminJwt}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Origin: 'http://localhost',
        },
        body: JSON.stringify(body),
      }),
      env,
    ),
  );
}

type Confirmed = {
  current: string;
  projects: Array<string>;
  work: Array<string>;
  repair?: boolean;
  needs?: string | null;
};

/** Asks for a change, as confirmed from a preview of a feature that no project uses. */
async function setFeature(
  name: string,
  state: string,
  { dryRun, confirmed }: { dryRun?: boolean; confirmed?: Partial<Confirmed> } = {},
) {
  const response = await fetchApi(`/operator/v1/features/${name}`, operatorToken, {
    state,
    ...(dryRun
      ? { dryRun }
      : {
          confirmed: {
            current: state === 'on' ? 'off' : 'on',
            projects: [],
            work: [],
            ...confirmed,
          },
        }),
  });
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

/** What someone confirms after they saw a preview of the change now. */
async function previewFeature(name: string, state: string): Promise<Confirmed> {
  const { status, body } = await setFeature(name, state, { dryRun: true });
  expect(status).toBe(200);
  const { current, projects, work } = body as Omit<Confirmed, 'projects'> & {
    projects: Array<{ id: string }>;
  };
  return {
    current,
    projects: projects.map(({ id }) => id),
    work,
    ...(current === state && work.length > 0 ? { repair: true } : {}),
  };
}

/** An installed platform, whose Workers were deployed with the capabilities it has now. */
async function installed(capabilities: Partial<PlatformCapabilities> = {}): Promise<void> {
  const record = installation(capabilities);
  env.PLATFORM_CAPABILITIES = serializePlatformCapabilities(record.deployment.capabilities);
  await saveRecord(record);
  await env.ROUTING.put(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY, JSON.stringify(record));
}

/** A project with a live version that was deployed with `manifest`. */
async function liveProject(slug: string, manifest: object) {
  const project = await createTestProject(env.db, userId, slug);
  const deployment = await createTestDeployment(env.db, project.id, 'live');
  await env.db
    .update(deployments)
    .set({ admission_protocol: 3, manifest: JSON.stringify({ version: 11, ...manifest }) })
    .where(eq(deployments.id, deployment.id));
  await env.db
    .update(projects)
    .set({ active_deployment_id: deployment.id })
    .where(eq(projects.id, project.id));
  return { project, deployment };
}

/** Asks the API to deploy a static page, as the CLI does. */
async function requestPageDeploy(manifest: object): Promise<Response> {
  const project = await createTestProject(env.db, userId, 'web');
  const hash = 'a'.repeat(32);
  const page = new TextEncoder().encode('<h1>Hello</h1>');
  await stageUploadedAsset(env, project.id, hash, page);
  return fetchApi(`/projects/${project.id}/deploy`, userJwt, {
    manifest: { version: 3, assetManifestVersion: 2, bindings: {}, type: 'static', ...manifest },
    assetManifest: {
      '/index.html': { blake3: hash, md5: 'b'.repeat(32), size: page.byteLength },
    },
    source: 'manual',
    commit: null,
    preflight: null,
  });
}

async function deployPage(): Promise<void> {
  await (await requestPageDeploy({})).text();
  expect(await env.db.select().from(deployments)).toMatchObject([{ status: 'live' }]);
}

async function capabilities(): Promise<Record<string, unknown>> {
  otherIsolate();
  return (await fetchApi('/capabilities', userJwt)).json<Record<string, unknown>>();
}

async function runCron(cron = FAST_CRON): Promise<void> {
  const waits: Array<Promise<unknown>> = [];
  await scheduled(
    { cron, scheduledTime: Date.now() } as ScheduledController,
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
  adminJwt = admin.adminJwt;
  const user = await createTestUser(env.db);
  userJwt = user.jwt;
  userId = user.id;
  requests = [];
  answerCloudflare = () => cfSuccess([]);
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    requests.push(pathname);
    return answerCloudflare(
      pathname,
      request.method,
      typeof init?.body === 'string' ? init.body : '',
    );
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

it.each([
  ['9000', 4120, 0],
  // The platform started counting this month, so the numbers would be too low.
  ['0', undefined, undefined],
])(
  'previews a change with the projects that use the feature, with %s images before this month',
  async (earlier, images, imagesOfOther) => {
    await installed({ images: true });
    const { project } = await liveProject('web', { bindings: { images: 'IMAGES' } });
    // Without any image, so Cloudflare has no row for it.
    const { project: other } = await liveProject('docs', { bindings: { images: 'IMAGES' } });

    answerCloudflare = (path) =>
      path.endsWith('/analytics_engine/sql')
        ? Response.json({ data: [{ project_id: project.id, images: '4120', earlier }] })
        : cfSuccess([]);
    const preview = await setFeature('images', 'off', { dryRun: true });
    expect(preview).toMatchObject({
      status: 200,
      body: {
        dryRun: true,
        changed: true,
        title: 'Images',
        platform: { name: 'Example', domain: 'example.app' },
        whenOff: { applies: 'now' },
      },
    });
    const listed = preview.body.projects as Array<{ id: string; images?: number }>;
    expect(new Map(listed.map((row) => [row.id, row.images]))).toEqual(
      new Map([
        [project.id, images],
        [other.id, imagesOfOther],
      ]),
    );
    expect(await savedCapabilities()).toMatchObject({ images: true });
  },
);

it('counts images when no project that uses them now had one before this month', async () => {
  await installed({ images: true });
  const { project } = await liveProject('web', { bindings: { images: 'IMAGES' } });
  // Its live version no longer uses images. It made all the earlier ones.
  const { project: former } = await liveProject('gallery', { bindings: {} });
  const made = [
    { project: former.id, earlier: true, images: 900 },
    { project: project.id, earlier: false, images: 12 },
  ];
  answerCloudflare = (path, _method, sql) => {
    if (!path.endsWith('/analytics_engine/sql')) {
      return cfSuccess([]);
    }
    const asked = made.filter((row) => !sql.includes('blob1 IN') || sql.includes(row.project));
    return Response.json({
      data: asked.map((row) => ({
        project_id: row.project,
        images: row.earlier ? 0 : row.images,
        earlier: row.earlier ? row.images : 0,
      })),
    });
  };
  expect((await setFeature('images', 'off', { dryRun: true })).body.projects).toMatchObject([
    { slug: 'web', images: 12 },
  ]);
});

it('previews what to know before a feature is turned on', async () => {
  await installed();
  const notices: Record<string, unknown> = {};
  for (const name of ['ai-search', 'analytics-engine', 'dynamic-workers', 'security-audits']) {
    const { body } = await setFeature(name, 'on', { dryRun: true });
    const { cost, projectLimit, warning } = body;
    notices[name] = { cost, projectLimit, warning };
  }
  const unlimited = (title: string) =>
    `Cloudflare bills the platform’s account. Plans don’t limit ${title}, so one busy project can run up the bill.`;
  expect(notices).toEqual({
    'ai-search': {
      cost: unlimited('AI Search'),
      projectLimit: '100 projects at most, one namespace each.',
      warning:
        'A project that uses it can also call any AI Gateway in the account, outside its AI limit.',
    },
    'analytics-engine': { cost: 'Free for now.', projectLimit: null, warning: null },
    'dynamic-workers': {
      cost: unlimited('Dynamic Workers'),
      projectLimit: null,
      warning: 'It needs the Workers Paid plan.',
    },
    'security-audits': {
      cost: 'Cloudflare bills the platform’s account. Plans can limit what a project uses.',
      projectLimit: null,
      warning:
        'It needs the Workers Paid plan. It scans nothing until you choose a scan mode in Security.',
    },
  });
});

it.each([
  ['pipelines', ''],
  ['sandbox', ' Sandboxes also need Workers Paid.'],
  ['security-audits', ' Security audits also need Workers Paid.'],
])('names all that a refused token can mean: %s', async (name, plan) => {
  await installed();
  answerCloudflare = () => cfError('Failed', 403, 10_000);
  const { body } = await setFeature(name, 'on');
  expect(body.error).toBe('token_permission_missing');
  expect(body.message).toMatch(new RegExp(`The token's value stays the same\\.${plan}$`));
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

it.each([
  [
    'a 403 from a proxy',
    'pipelines',
    () =>
      new Response('<h1>Forbidden</h1>', { status: 403, headers: { 'Content-Type': 'text/html' } }),
  ],
  [
    'no list of service tokens',
    'ai-search',
    (path: string) => cfSuccess(path.endsWith('/tokens') ? null : []),
  ],
])('doesn’t know what the token can do after %s', async (_name, feature, answer) => {
  await installed();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  answerCloudflare = answer;
  expect(await setFeature(feature, 'on')).toMatchObject({
    status: 503,
    body: { error: 'token_check_failed' },
  });
  expect(await savedCapabilities()).toMatchObject({ pipelines: false, aiSearch: false });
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
          : missingOrigin();
}

const proxyPage = (status: number) => () => new Response('<html>Bad gateway</html>', { status });
const missingOrigin = () => cfError('Resource not found.', 404, 1551);

const SETS_ORIGIN = "sets cname.example.app as the zone's fallback origin";
const confirmedOrigin = { confirmed: { work: [SETS_ORIGIN] } };

/** What the setup page and the command send while custom domains are on without their origin. */
function repairCustomDomains() {
  return setFeature('custom-domains', 'on', {
    confirmed: { current: 'on', work: [SETS_ORIGIN], repair: true },
  });
}

it('sets the fallback origin before it turns on custom domains', async () => {
  await installed();
  const put = vi.fn(() => cfSuccess({ origin: 'cname.example.app', status: 'active' }));
  answerCloudflare = zoneAnswers(null, put);
  expect(await setFeature('custom-domains', 'on', { dryRun: true })).toMatchObject({
    status: 200,
    // The CLI only turns them on when the API says that it can set the fallback origin.
    body: { work: [SETS_ORIGIN], setsFallbackOrigin: true },
  });
  expect(put).not.toHaveBeenCalled();

  expect(await setFeature('custom-domains', 'on', confirmedOrigin)).toMatchObject({ status: 200 });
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
  [
    'a hostname that Cloudflare refuses',
    null,
    () => cfError('Needs a proxied DNS record', 400, 1),
    409,
    'Needs a proxied DNS record. Custom domains are still off. Check that cname.example.app has a proxied DNS record, such as an AAAA record that points to 100::, then try again.',
  ],
] as const)(
  'keeps custom domains off with %s',
  async (_name, fallbackOrigin, put, status, message) => {
    await installed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    answerCloudflare = zoneAnswers(fallbackOrigin, put);
    expect(await setFeature('custom-domains', 'on', confirmedOrigin)).toMatchObject({
      status,
      body: { message: expect.stringContaining(message) },
    });
    expect(await savedCapabilities()).toMatchObject({ customDomains: false });
  },
);

it.each([
  ['a 404 from a proxy', proxyPage(404)],
  ['another 404 of Cloudflare', () => cfError('Not found', 404, 7003)],
  ['a response without an origin', () => cfSuccess({ status: 'active' })],
  ['an empty response', () => cfSuccess(null)],
  ['an origin without a status', () => cfSuccess({ origin: 'cname.example.app' })],
])('sets no fallback origin after %s', async (_name, answer) => {
  await installed();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const put = vi.fn(() => cfSuccess({ origin: 'cname.example.app', status: 'active' }));
  const zone = zoneAnswers(null, put);
  answerCloudflare = (path, method) =>
    path.endsWith('/fallback_origin') && method === 'GET' ? answer() : zone(path, method);
  for (const options of [{ dryRun: true }, confirmedOrigin]) {
    expect(await setFeature('custom-domains', 'on', options)).toMatchObject({
      status: 502,
      body: { message: expect.stringContaining("Void doesn't know if it is cname.example.app") },
    });
  }
  expect(put).not.toHaveBeenCalled();
  expect(await savedCapabilities()).toMatchObject({ customDomains: false });

  // Trying again can give the same response, so the message says what an administrator can do.
  const { body } = await setFeature('custom-domains', 'on', confirmedOrigin);
  expect(body.message).toContain(
    'open SSL/TLS → Custom Hostnames in the Cloudflare dashboard. If the zone has no fallback origin there, set it to cname.example.app, then try again.',
  );
  answerCloudflare = zoneAnswers({ origin: 'cname.example.app', status: 'active' }, put);
  expect(await setFeature('custom-domains', 'on', confirmedOrigin)).toMatchObject({
    status: 200,
    body: { changed: true },
  });
  expect(put).not.toHaveBeenCalled();
});

it.each([
  ['the check of the fallback origin', 'GET', 'Void changed nothing.'],
  ['the change of the fallback origin', 'PUT', 'Void only set the fallback origin.'],
])(
  "doesn't turn custom domains on again that someone turned off during %s",
  async (_name, during, done) => {
    // The page still shows them as off, and another administrator turned them on since.
    await installed({ customDomains: true });
    const active = { origin: 'cname.example.app', status: 'active' };
    const zone = zoneAnswers(during === 'GET' ? active : null, () => cfSuccess(active));
    answerCloudflare = async (path, method) => {
      if (path.endsWith('/fallback_origin') && method === during) {
        await installed({});
      }
      return zone(path, method);
    };
    expect(await setFeature('custom-domains', 'on', confirmedOrigin)).toMatchObject({
      status: 409,
      body: {
        error: 'preview_changed',
        message: `The platform changed after the preview: Custom domains are off now. ${done} Preview the change again, then confirm it.`,
      },
    });
    expect(await savedCapabilities()).toMatchObject({ customDomains: false });
    expect(await publishedCapabilities()).toMatchObject({ customDomains: false });
  },
);

it.each([false, true])(
  "doesn't say that custom domains are on when someone turned them off during a check that failed (repair: %s)",
  async (repair) => {
    await installed({ customDomains: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    answerCloudflare = async (path) => {
      if (!path.endsWith('/fallback_origin')) {
        return cfSuccess([]);
      }
      await installed({});
      return cfError('Unavailable', 503, 1);
    };
    expect(
      await setFeature('custom-domains', 'on', { confirmed: { current: 'on', repair } }),
    ).toMatchObject({
      status: 409,
      body: {
        error: 'preview_changed',
        message: expect.stringContaining(
          ": Custom domains are off now. Void didn't change the setting.",
        ),
      },
    });
    expect(await publishedCapabilities()).toMatchObject({ customDomains: false });
  },
);

it("only says that it changed nothing when a repair wasn't confirmed", async () => {
  await installed({ customDomains: true });
  answerCloudflare = zoneAnswers(null, () => cfSuccess({}));
  const { status, body } = await setFeature('custom-domains', 'on', {
    confirmed: { current: 'on' },
  });
  expect({ status, error: body.error }).toEqual({ status: 409, error: 'preview_changed' });
  expect(body.message).toMatch(
    /Void changed nothing\. Preview the change again, then confirm it\.$/,
  );
});

it.each([
  ['a timeout', () => cfError('Request timed out', 408, 1)],
  ['a 400 from a proxy', proxyPage(400)],
  ['a 403 from a proxy', proxyPage(403)],
  ['a cut-off response', () => new Response('{"success":true,"result":{"orig')],
  ['a response without an origin', () => cfSuccess({})],
])("doesn't say that Cloudflare refused the fallback origin after %s", async (_name, put) => {
  await installed();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  answerCloudflare = zoneAnswers(null, put);
  const { status, body } = await setFeature('custom-domains', 'on', confirmedOrigin);
  expect({ status, body }).toMatchObject({
    status: 502,
    body: {
      message: expect.stringContaining(
        "Void doesn't know if it is cname.example.app. Custom domains are still off.",
      ),
    },
  });
  // The setup page would send the administrator to their DNS.
  expect(body.details).toBeUndefined();
  expect(await savedCapabilities()).toMatchObject({ customDomains: false });
});

it.each([
  ['the fallback origin', '/fallback_origin', () => cfError('Unavailable', 503, 1)],
  ['the token', '/custom_hostnames', () => cfError('Unavailable', 503, 1)],
  ['the token, which Cloudflare refuses', '/custom_hostnames', () => cfError('No', 403, 10_000)],
])('sends saved custom domains again without a check of %s', async (_name, failing, answer) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await installed();
  const active = zoneAnswers({ origin: 'cname.example.app', status: 'active' }, () =>
    cfSuccess({}),
  );
  answerCloudflare = active;
  const { put } = env.ROUTING;
  env.ROUTING.put = async () => {
    throw new Error('KV is down');
  };
  expect(await setFeature('custom-domains', 'on')).toMatchObject({
    body: { changed: true, published: false },
  });
  env.ROUTING.put = put;
  expect(await publishedCapabilities()).toMatchObject({ customDomains: false });

  // What the command does when it runs again: a preview, then what it showed.
  answerCloudflare = (path, method) => (path.endsWith(failing) ? answer() : active(path, method));
  const { status, body } = await setFeature('custom-domains', 'on', { dryRun: true });
  expect({ status, body }).toMatchObject({
    status: 200,
    body: {
      changed: false,
      current: 'on',
      work: [],
      setupProblem: { message: expect.any(String) },
    },
  });
  expect(await publishedCapabilities()).toMatchObject({ customDomains: false });

  const retried = await setFeature('custom-domains', 'on', { confirmed: { current: 'on' } });
  expect(retried.status).toBeGreaterThanOrEqual(400);
  expect(retried.body.message).toMatch(
    / The setting was already saved as on, and the platform's Workers have it now\.$/,
  );
  expect(await publishedCapabilities()).toMatchObject({ customDomains: true });
});

it('refuses another fallback origin before it promises to set one', async () => {
  await installed();
  answerCloudflare = zoneAnswers({ origin: 'shops.example.app', status: 'active' }, () =>
    cfSuccess({}),
  );
  expect(await setFeature('custom-domains', 'on', { dryRun: true })).toMatchObject({
    status: 409,
    body: {
      message: expect.stringContaining('The fallback origin of example.app is shops.example.app'),
    },
  });
});

it.each([
  ['is missing', null],
  ['timed out', { origin: 'cname.example.app', status: 'deployment_timed_out' }],
])('repairs a fallback origin that %s when custom domains are already on', async (_name, saved) => {
  await installed({ customDomains: true });
  let fallbackOrigin: object | null = saved;
  answerCloudflare = (path, method) =>
    zoneAnswers(fallbackOrigin, () => {
      fallbackOrigin = { origin: 'cname.example.app', status: 'active' };
      return cfSuccess(fallbackOrigin);
    })(path, method);
  expect(await setFeature('custom-domains', 'on', { dryRun: true })).toMatchObject({
    status: 200,
    body: { changed: false, work: [SETS_ORIGIN] },
  });

  expect(await repairCustomDomains()).toMatchObject({
    status: 200,
    body: { repaired: true, published: true },
  });
  expect(fallbackOrigin).toMatchObject({ status: 'active' });
  const events = await env.db.select().from(operatorEvents);
  expect(events).toMatchObject([{ action: 'features/custom-domains/repair', status: 'success' }]);

  // Nothing is left to repair or to log.
  expect(await repairCustomDomains()).toMatchObject({ status: 200, body: { repaired: false } });
  expect(await env.db.select().from(operatorEvents)).toHaveLength(1);
});

it.each([
  ['is missing', null, SETS_ORIGIN],
  ['timed out', { origin: 'cname.example.app', status: 'deployment_timed_out' }, SETS_ORIGIN],
  [
    'is being set up',
    { origin: 'cname.example.app', status: 'pending_deployment' },
    "waits until Cloudflare has set up cname.example.app as the zone's fallback origin",
  ],
])(
  'repairs nothing for a CLI that only sends the preview back, when the fallback origin %s',
  async (_name, saved, work) => {
    await installed({ customDomains: true });
    const put = vi.fn(() => cfSuccess({ origin: 'cname.example.app', status: 'active' }));
    answerCloudflare = zoneAnswers(saved, put);
    // That CLI skips its question and shows none of this, because `changed` is false.
    const { body } = await setFeature('custom-domains', 'on', { dryRun: true });
    expect(body).toMatchObject({ changed: false, current: 'on', projects: [], work: [work] });
    requests = [];

    const response = await fetchApi('/operator/v1/features/custom-domains', operatorToken, {
      state: 'on',
      confirmed: { current: 'on', projects: [], work: [work] },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'confirmation_required',
      message: expect.stringMatching(
        /Void changed nothing\. Update the Void CLI, then run the command again\.$/,
      ),
    });
    expect(put).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  },
);

// Two seconds pass before each of the two reads that follow the write.
it(
  'takes the read budget for each time it asks for the fallback origin',
  { timeout: 20_000 },
  async () => {
    await installed();
    // Two for the token's permissions, one before the write and one after it.
    env.SANDBOX_CONCURRENCY_COUNTER = readBudgetNamespace({ limit: 4 }).namespace;
    let polls = 0;
    let isSet = false;
    const put = vi.fn(() => {
      isSet = true;
      return cfSuccess({ origin: 'cname.example.app', status: 'pending_deployment' });
    });
    answerCloudflare = (path, method) => {
      const isPoll = isSet && method === 'GET' && path.endsWith('/fallback_origin');
      polls += isPoll ? 1 : 0;
      return zoneAnswers(
        isSet
          ? { origin: 'cname.example.app', status: polls > 1 ? 'active' : 'pending_deployment' }
          : null,
        put,
      )(path, method);
    };
    expect(await setFeature('custom-domains', 'on', confirmedOrigin)).toMatchObject({
      status: 503,
      body: { error: 'platform_busy' },
    });
    expect(polls).toBe(1);
    expect(requests).toHaveLength(5);
    expect(await savedCapabilities()).toMatchObject({ customDomains: false });

    // Running it again later finds the same fallback origin.
    env.SANDBOX_CONCURRENCY_COUNTER = readBudgetNamespace().namespace;
    expect(await setFeature('custom-domains', 'on', confirmedOrigin)).toMatchObject({
      status: 200,
    });
    expect(put).toHaveBeenCalledTimes(1);
  },
);

it("says that custom domains are on, but don't work with another fallback origin", async () => {
  await installed({ customDomains: true });
  answerCloudflare = zoneAnswers({ origin: 'shops.example.app', status: 'active' }, () =>
    cfSuccess({}),
  );
  expect(await repairCustomDomains()).toMatchObject({
    status: 409,
    body: {
      message: expect.stringContaining(
        "Custom domains stay on, but don't work without the fallback origin cname.example.app.",
      ),
    },
  });
});

it('says that custom domains stay on when Cloudflare refuses to set the fallback origin', async () => {
  await installed({ customDomains: true });
  answerCloudflare = zoneAnswers(null, () => cfError('Forbidden', 403, 10_000));
  expect(await repairCustomDomains()).toMatchObject({
    status: 424,
    body: {
      message: expect.stringContaining("Custom domains stay on, but don't work without"),
      details: { permission: 'Zone → SSL and Certificates → Edit' },
    },
  });
});

it.each([
  ['/custom_hostnames', 'Zone → SSL and Certificates → Edit'],
  ['/workers/routes/', 'Zone → Workers Routes → Edit'],
])(
  'says nothing about the fallback origin when Cloudflare refuses the token for %s',
  async (refused, permission) => {
    await installed({ customDomains: true });
    const active = zoneAnswers({ origin: 'cname.example.app', status: 'active' }, () =>
      cfSuccess({}),
    );
    answerCloudflare = (path, method) =>
      path.includes(refused) && !path.endsWith('/fallback_origin')
        ? cfError('Forbidden', 403, 10_000)
        : path.includes('/workers/routes/')
          ? cfError('Not found', 404, 10_020)
          : active(path, method);
    const preview = await setFeature('custom-domains', 'on', { dryRun: true });
    const change = await setFeature('custom-domains', 'on', { confirmed: { current: 'on' } });
    expect([preview.status, change.status]).toEqual([200, 424]);
    for (const problem of [preview.body.setupProblem, change.body]) {
      expect(problem).toMatchObject({
        message: expect.not.stringContaining('fallback origin'),
        details: { permission },
      });
    }
    expect(requests.filter((path) => path.endsWith('/fallback_origin'))).toEqual([]);
  },
);

it('logs a repair when the page still showed custom domains as off', async () => {
  await installed({ customDomains: true });
  answerCloudflare = zoneAnswers(null, () =>
    cfSuccess({ origin: 'cname.example.app', status: 'active' }),
  );
  expect(await setFeature('custom-domains', 'on', confirmedOrigin)).toMatchObject({
    status: 200,
    body: { changed: false, repaired: true },
  });
  expect(await env.db.select().from(operatorEvents)).toMatchObject([
    { action: 'features/custom-domains/repair', status: 'success', http_status: 200 },
  ]);
});

it('logs a refused change to off as a change, not as a repair', async () => {
  await installed({ images: true });
  // Another administrator turned Images on after this one saw it as off.
  expect(await setFeature('images', 'off', { confirmed: { current: 'off' } })).toMatchObject({
    status: 409,
  });
  expect(await env.db.select().from(operatorEvents)).toMatchObject([
    { action: 'features/images', status: 'failed', http_status: 409 },
  ]);
});

it('keeps custom domains off when they are turned off during a repair', async () => {
  await installed({ customDomains: true });
  let answerPut = (_response: Response) => {};
  const put = new Promise<Response>((resolve) => {
    answerPut = resolve;
  });
  const asked = vi.fn(() => put);
  answerCloudflare = (path, method) =>
    path.endsWith('/fallback_origin') && method === 'PUT'
      ? asked()
      : zoneAnswers(null, () => cfSuccess({}))(path, method);
  const repair = repairCustomDomains();
  await vi.waitFor(() => expect(asked).toHaveBeenCalled());
  expect(await setFeature('custom-domains', 'off')).toMatchObject({
    status: 200,
    body: { changed: true },
  });

  answerPut(cfSuccess({ origin: 'cname.example.app', status: 'active' }));
  expect(await repair).toMatchObject({
    status: 409,
    body: {
      error: 'preview_changed',
      message: expect.stringContaining(
        'Custom domains are off now. Void only set the fallback origin.',
      ),
    },
  });
  expect(await savedCapabilities()).toMatchObject({ customDomains: false });
  expect(await publishedCapabilities()).toMatchObject({ customDomains: false });
});

it.each(['GET', 'PUT'])(
  "doesn't claim to know the fallback origin after a failed %s",
  async (failing) => {
    await installed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    answerCloudflare = (path, method) =>
      path.endsWith('/fallback_origin') && method === failing
        ? cfError('Internal error', 500, 1)
        : zoneAnswers(null, () => cfSuccess({}))(path, method);
    expect(await setFeature('custom-domains', 'on', confirmedOrigin)).toMatchObject({
      status: 502,
      body: {
        message: expect.stringContaining(
          "Void doesn't know if it is cname.example.app. Custom domains are still off.",
        ),
      },
    });
  },
);

it("doesn't repair custom domains that are off", async () => {
  await installed();
  const put = vi.fn(() => cfSuccess({ origin: 'cname.example.app', status: 'active' }));
  answerCloudflare = zoneAnswers(null, put);
  expect(await repairCustomDomains()).toMatchObject({
    status: 409,
    body: {
      error: 'preview_changed',
      message: expect.stringContaining('Custom domains are off now. Void changed nothing.'),
    },
  });
  expect(put).not.toHaveBeenCalled();
  expect(await savedCapabilities()).toMatchObject({ customDomains: false });
});

const ORIGIN = 'cname.example.app';
it.each(
  ['off', 'on'].flatMap((current) =>
    (
      [
        ['active', null, []],
        ['active', 'deployment_timed_out', []],
        ['pending_deployment', 'deployment_timed_out', [expect.stringMatching(/^waits until/)]],
      ] as const
    ).map((states) => [current, ...states] as const),
  ),
)(
  'sets no fallback origin that the preview did not name, with custom domains %s: from %s to %s',
  async (current, before, after, work) => {
    await installed({ customDomains: current === 'on' });
    const put = vi.fn(() => cfSuccess({ origin: ORIGIN, status: 'active' }));
    answerCloudflare = zoneAnswers({ origin: ORIGIN, status: before }, put);
    const confirmed = await previewFeature('custom-domains', 'on');
    expect(confirmed).toMatchObject({ current, projects: [], work });

    answerCloudflare = zoneAnswers(after && { origin: ORIGIN, status: after }, put);
    expect(await setFeature('custom-domains', 'on', { confirmed })).toMatchObject({
      status: 409,
      body: {
        error: 'preview_changed',
        message: expect.stringContaining(`this now also ${SETS_ORIGIN}`),
      },
    });
    expect(put).not.toHaveBeenCalled();
    expect(await savedCapabilities()).toMatchObject({ customDomains: current === 'on' });
  },
);

it.each(['off', 'on'])(
  'leaves a fallback origin that became active after the preview, with custom domains %s',
  async (current) => {
    await installed({ customDomains: current === 'on' });
    const put = vi.fn(() => cfSuccess({ origin: ORIGIN, status: 'active' }));
    answerCloudflare = zoneAnswers({ origin: ORIGIN, status: 'deployment_timed_out' }, put);
    const confirmed = await previewFeature('custom-domains', 'on');
    expect(confirmed).toMatchObject({ current, projects: [], work: [SETS_ORIGIN] });

    answerCloudflare = zoneAnswers({ origin: ORIGIN, status: 'active' }, put);
    expect(await setFeature('custom-domains', 'on', { confirmed })).toMatchObject({
      status: 200,
      body: { changed: current === 'off', repaired: false, published: true },
    });
    expect(put).not.toHaveBeenCalled();
  },
);

it('only reads from Cloudflare for a dry run of every feature route', async () => {
  const paths = [
    ...new Set([
      ...featureOperatorRoutes.routes.map(({ path }) => `/operator/v1${path}`),
      ...adminFeatureRoutes.routes
        .filter(({ method }) => method === 'POST')
        .map(({ path }) => `/admin/features${path}`),
    ]),
  ].flatMap((path) =>
    path.includes(':name')
      ? PLATFORM_SWITCH_FEATURES.map((name) => path.replace(':name', platformFeatureSlug(name)))
      : [path],
  );
  const writes: Array<string> = [];
  const answers: Array<unknown> = [];
  answerCloudflare = (path, method) => {
    // Deleting a route that doesn't exist is how Void checks for the permission.
    if (method === 'DELETE' && path.includes('/workers/routes/')) {
      return cfError('Not found', 404, 10_020);
    }
    if (method !== 'GET') {
      writes.push(`${method} ${path}`);
    }
    return zoneAnswers(null, () => cfSuccess({ origin: ORIGIN, status: 'active' }))(path, method);
  };
  for (const isOn of [false, true]) {
    await installed(
      Object.fromEntries(PLATFORM_SWITCH_FEATURES.map((name) => [name, isOn || name === 'ai'])),
    );
    const before = await savedCapabilities();
    for (const path of paths) {
      for (const state of ['on', 'off']) {
        const response = path.startsWith('/admin')
          ? await fetchAdmin(path, { state, dryRun: true })
          : await fetchApi(path, operatorToken, { state, dryRun: true });
        answers.push(await response.json());
      }
    }
    expect(await savedCapabilities()).toEqual(before);
  }
  expect(writes).toEqual([]);
  // Each feature, turned on and off while it is on and off, through both APIs.
  expect(answers).toHaveLength(8 * PLATFORM_SWITCH_FEATURES.length);
  for (const answer of answers) {
    expect(answer).toMatchObject({ dryRun: true });
  }
});

it('publishes security audits that are already on, and has no work left for them', async () => {
  await installed({ sandbox: true, securityAudits: true });
  await saveSecurityPolicy(env, { mode: 'all' });
  // The Workers didn't get the setting.
  await env.ROUTING.put(
    PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY,
    JSON.stringify(installation({ sandbox: true })),
  );
  const confirmed = await previewFeature('security-audits', 'on');
  expect(confirmed).toMatchObject({ current: 'on', work: [] });
  expect(await setFeature('security-audits', 'on', { confirmed })).toMatchObject({
    status: 200,
    body: { changed: false, repaired: false, published: true },
  });
  expect(await publishedCapabilities()).toMatchObject({ securityAudits: true });
});

it.each([false, true])(
  "sets no fallback origin for a CLI that doesn't say what was confirmed, with custom domains on: %s",
  async (customDomains) => {
    await installed({ customDomains });
    const put = vi.fn(() => cfSuccess({ origin: 'cname.example.app', status: 'active' }));
    answerCloudflare = zoneAnswers(null, put);
    const path = '/operator/v1/features/custom-domains';
    const response = await fetchApi(path, operatorToken, { state: 'on' });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      message: expect.stringContaining('Update the Void CLI'),
    });
    expect(put).not.toHaveBeenCalled();
  },
);

it('publishes custom domains that are on when Cloudflare refuses to repair them', async () => {
  await installed();
  // Turned on, but the Workers didn't get the setting.
  await saveRecord(installation({ customDomains: true }));
  expect(await publishedCapabilities()).toMatchObject({ customDomains: false });
  answerCloudflare = zoneAnswers(null, () => cfError('Forbidden', 403, 10_000));
  expect(await repairCustomDomains()).toMatchObject({
    status: 424,
    body: { message: expect.stringContaining('Custom domains stay on') },
  });
  expect(await publishedCapabilities()).toMatchObject({ customDomains: true });
});

it('turns nothing off when it fails to clear what the last token check found', async () => {
  await installed({ images: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await env.db
    .insert(platformSettings)
    .values({ key: 'featureTokenProblem.images', value: 'missing' });
  await env.db.execute(sql`
    CREATE FUNCTION fail_delete() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'delete failed'; END $$`);
  await env.db.execute(sql`
    CREATE TRIGGER fail_delete BEFORE DELETE ON platform_settings
      FOR EACH ROW EXECUTE FUNCTION fail_delete()`);
  try {
    expect(await setFeature('images', 'off')).toMatchObject({ status: 500 });
  } finally {
    await env.db.execute(sql`DROP FUNCTION fail_delete() CASCADE`);
  }
  // The setting and the Workers still agree.
  expect(await savedCapabilities()).toMatchObject({ images: true });
  expect(await publishedCapabilities()).toMatchObject({ images: true });

  expect(await setFeature('images', 'off')).toMatchObject({
    status: 200,
    body: { changed: true, published: true },
  });
  expect(await publishedCapabilities()).toMatchObject({ images: false });
  expect(await env.db.select().from(platformSettings)).toEqual([]);
});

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
  [
    'provisioning',
    'upgrade',
    'complete',
    'A rollback stopped while it waited for deployments, so new deployments fail. Run `void platform repair`.',
  ],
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
        fromVersion: '1.22.0',
        toVersion: '1.23.0',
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

it('publishes a change in an hourly run whose custom domains hit the limit on requests', async () => {
  await installed({ customDomains: true, images: true });
  env.CF_ZONE_ID = 'zone';
  const { project } = await liveProject('web', { bindings: {} });
  await env.db.insert(domains).values(
    Array.from({ length: 301 }, (_, index) => ({
      id: `dom_${String(index).padStart(3, '0')}`,
      project_id: project.id,
      hostname: `www${index}.example.com`,
      cf_hostname_id: `hostname-${index}`,
      status: 'pending' as const,
    })),
  );
  vi.spyOn(env.ROUTING, 'put').mockRejectedValueOnce(new Error('KV is down'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await setFeature('images', 'off')).toMatchObject({
    status: 200,
    body: { changed: true, published: false },
  });

  requests = [];
  otherIsolate();
  await runCron('0 * * * *');
  expect(requests.filter((path) => path.includes('/custom_hostnames/')).length).toBeLessThanOrEqual(
    300,
  );
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('hourly custom domain maintenance ended early'),
  );
  expect(await publishedCapabilities()).toMatchObject({ images: false });
});

it("doesn't say that the Workers have a setting that someone else changed back since", async () => {
  await installed();
  const transaction = env.db.transaction.bind(env.db);
  vi.spyOn(env.db, 'transaction').mockImplementation(async (work, config) => {
    const result = await transaction(work, config);
    if ((await savedCapabilities()).images) {
      await saveRecord(installation({}));
    }
    return result;
  });
  expect(await setFeature('images', 'on')).toMatchObject({
    status: 200,
    body: { changed: true, published: false },
  });
  expect(await publishedCapabilities()).toMatchObject({ images: false });
});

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

it.each([
  [
    'vectorize',
    'Vectorize',
    { vectorize: [{ name: 'DOCS', indexName: 'docs', dimensions: 768, metric: 'cosine' }] },
  ],
  // What the CLI writes for an app that imports `void/ai`.
  ['ai', 'AI', { ai: true }],
] as const)('refuses a rollback to a version that uses %s when it is off', async (...cases) => {
  const [capability, title, bindings] = cases;
  await installed({ [capability]: true });
  const project = await createTestProject(env.db, userId, 'search');
  const deployment = await createTestDeployment(env.db, project.id, 'live');
  await env.db
    .update(deployments)
    .set({
      retained: true,
      manifest: JSON.stringify({ version: 18, bindings }),
    })
    .where(eq(deployments.id, deployment.id));
  const confirmed = await previewFeature(capability, 'off');
  expect(await setFeature(capability, 'off', { confirmed })).toMatchObject({ status: 200 });
  otherIsolate();

  const response = await fetchApi(`/projects/${project.id}/rollback`, userJwt, {
    deploymentId: deployment.id,
  });
  expect(response.status).toBe(501);
  expect(await response.json()).toMatchObject({
    capability,
    message: expect.stringContaining(`This app uses ${title}, which is off on Example.`),
  });
});

it('lists the projects that have a custom domain, also before their first deploy', async () => {
  await installed({ customDomains: true });
  const { project } = await liveProject('wiki', { bindings: {} });
  const planned = await createTestProject(env.db, userId, 'shop');
  await liveProject('web', { bindings: {} });
  for (const { id, slug } of [project, planned]) {
    await env.db.insert(domains).values({
      id: `domain-${slug}`,
      project_id: id,
      hostname: `${slug}.corp.example`,
      cf_hostname_id: `hostname-${slug}`,
    });
  }
  expect(await setFeature('custom-domains', 'off', { dryRun: true })).toMatchObject({
    body: {
      projects: [
        { id: project.id, slug: 'wiki', deployedAt: expect.any(String) },
        { id: planned.id, slug: 'shop', deployedAt: null },
      ],
    },
  });
});

it('lists the projects that security audits scan, and the ones with a scan left', async () => {
  await installed({ sandbox: true, securityAudits: true });
  const { project } = await liveProject('web', { bindings: {} });
  const { project: waiting, deployment } = await liveProject('docs', { bindings: {} });
  const { project: site } = await liveProject('site', { bindings: {} });
  await setProjectType(env, site.id, 'static');
  await createTestProject(env.db, userId, 'planned');
  const slugs = async () => {
    const { body } = await setFeature('security-audits', 'off', { dryRun: true });
    return (body.projects as Array<{ slug: string }>).map(({ slug }) => slug).sort();
  };
  await saveSecurityPolicy(env, { mode: 'all' });
  expect(await slugs()).toEqual(['docs', 'web']);

  await saveSecurityPolicy(env, { mode: 'selected' });
  await setProjectRule(env, project.id, 'always');
  expect(await slugs()).toEqual(['web']);

  await saveSecurityPolicy(env, { mode: 'disabled' });
  await insertRunningScan(env, 'scan', waiting.id, deployment.id);
  expect(await slugs()).toEqual(['docs']);
});

/** A live app with a Sandbox. `connect` is a call from its controller, in another isolate. */
async function sandboxApp() {
  const { project, deployment } = await liveProject('agent', {
    bindings: {},
    sandbox: { runtime: { protocol: 1 } },
  });
  await env.db.insert(sandboxDrainCheckpoints).values({
    singleton: true,
    admission_protocol: 3,
    generation: 'test',
    state: 'complete',
    phase: 'resources',
    cursor: { pass: '2' },
  });
  const accept = async () => ({ ok: true });
  const counter = { reserve: accept, started: accept, heartbeat: accept };
  const connect = () => {
    otherIsolate();
    const ctx = {
      props: {
        projectId: project.id,
        deploymentId: deployment.id,
        userId,
        slug: project.slug,
      },
    };
    const control = new SandboxControl(ctx as never, env as never);
    return Object.assign(control, {
      ctx,
      env: {
        ...env,
        PLATFORM_TRAFFIC_STATE: 'active',
        SANDBOX_CONCURRENCY_COUNTER: { idFromName: (id: string) => id, get: () => counter },
      },
    });
  };
  return { project, connect, run: { instance: 'instance', generation: 'run' } };
}

it('stops new sandboxes when they are turned off, and keeps running ones', async () => {
  await installed({ sandbox: true });
  const { project, connect, run } = await sandboxApp();
  expect(await connect().reserve(run)).toEqual({ ok: true });
  expect(
    await setFeature('sandbox', 'off', { confirmed: { projects: [project.id] } }),
  ).toMatchObject({ body: { changed: true } });

  const control = connect();
  expect(await control.heartbeat(run)).toEqual({ ok: true });
  const refused = { ok: false, reason: 'unavailable' };
  expect(await control.reserve(run)).toEqual(refused);
  expect(await control.started({ ...run, reused: false })).toEqual(refused);
});

it("starts a sandbox when this isolate doesn't have Sandboxes on yet", async () => {
  await installed({});
  await saveRecord(installation({ sandbox: true }));
  const { connect, run } = await sandboxApp();
  expect(await connect().reserve(run)).toEqual({ ok: true });
  expect(await connect().started({ ...run, reused: false })).toEqual({ ok: true });
});

it.each([
  ['continues', 'on yet', { sandbox: true, securityAudits: true }],
  ['ends', 'on, and neither does the platform', { sandbox: true }],
])("%s a scan when this isolate doesn't have security audits %s", async (_, _state, saved) => {
  await installed({ sandbox: true });
  await saveRecord(installation(saved));
  await saveSecurityPolicy(env, { mode: 'all' });
  const { project, deployment } = await liveProject('web', { bindings: {} });
  await insertRunningScan(env, 'running', project.id, deployment.id);
  const props = { protocol: 1, installation: INSTALLATION_ID };
  const on = 'securityAudits' in saved;

  const control = new SecurityScanControl({ props } as never, env as never);
  Object.assign(control, { ctx: { props }, env });
  expect(await control.heartbeat('running', 1)).toMatchObject({ ok: on });

  await insertSecurityScan(env, project.id, deployment.id, {
    id: 'queued',
    status: 'queued',
    first_queued_at: new Date().toISOString(),
    finished_at: null,
  });
  const { storage, alarm } = memoryDurableStorage();
  const scheduler = new SecurityScanScheduler({ storage } as never, env as never);
  Object.assign(scheduler, { ctx: { storage }, env });
  await scheduler.alarm();
  expect(alarm.at !== null).toBe(on);
});

it("runs an accepted deploy when this isolate doesn't have a feature it uses on yet", async () => {
  await installed({});
  await saveRecord(installation({ media: true }));
  Object.assign(env, { DEPLOYMENTS_QUEUE: { send: async () => {} } });
  // The isolate that accepts the deploy has the setting.
  const accepting = serializePlatformCapabilities(
    installation({ media: true }).deployment.capabilities,
  );
  const cached = env;
  env = { ...env, PLATFORM_CAPABILITIES: accepting, ROUTING: new MemoryKVNamespace() as never };
  const accepted = await requestPageDeploy({ version: 14, bindings: { media: 'MEDIA' } });
  await accepted.body?.cancel();
  env = cached;
  const ack = vi.fn();
  await processPlatformQueue(
    {
      queue: 'void-deployments',
      messages: [
        {
          body: { deploymentId: accepted.headers.get('x-void-deployment-id') },
          ack,
          retry: vi.fn(),
        },
      ],
    } as never,
    env as never,
  );
  expect(ack).toHaveBeenCalledOnce();
  expect(await env.db.select().from(deployments)).toMatchObject([{ status: 'live' }]);
});

it('says what to turn off before security audits', async () => {
  await installed({ sandbox: true, securityAudits: true });
  await saveSecurityPolicy(env, { publicGate: true, entitlement: freshEntitlement() });
  await liveProject('web', { bindings: {} });
  for (const dryRun of [true, false]) {
    expect(await setFeature('security-audits', 'off', { dryRun })).toMatchObject({
      status: 409,
      body: {
        message:
          'Turn off "Scan before a project goes public" first: void platform security public-gate off',
      },
    });
  }
  expect(await savedCapabilities()).toMatchObject({ securityAudits: true });
  // `void platform feature` previews first, and stops there.
  const target = JSON.stringify({ feature: 'security-audits', state: 'off' });
  const events = await env.db.select().from(operatorEvents).orderBy(asc(operatorEvents.created_at));
  expect(events).toMatchObject([
    { action: 'features/security-audits/check', target, status: 'failed', http_status: 409 },
    { action: 'features/security-audits', target, status: 'failed', http_status: 409 },
  ]);
});

it.each(['applied', 'retryable'])(
  'finishes a rollback that stopped as %s after a feature it uses is turned off',
  async (state) => {
    await installed({ vectorize: true });
    const { project, deployment: target } = await liveProject('web', {
      bindings: { vectorize: [VECTORS] },
    });
    const plain = await createTestDeployment(env.db, project.id, 'live');
    await env.db.update(deployments).set({ retained: true });
    const rollBack = (deploymentId: string) =>
      fetchApi(`/projects/${project.id}/rollback`, userJwt, { deploymentId });
    expect((await rollBack(plain.id)).status).toBe(200);
    expect((await rollBack(target.id)).status).toBe(200);
    // What a Worker leaves that stops right after the commit, or that can't release the lease.
    const lease = await createTestDeployment(env.db, project.id, 'pending', 'rollback-lease');
    await env.db
      .update(deployments)
      .set({
        manifest: JSON.stringify({
          version: 1,
          targetDeploymentId: target.id,
          state,
          ownerId: 'stopped',
          migrationDiff: [],
        }),
      })
      .where(eq(deployments.id, lease.id));
    const confirmed = await previewFeature('vectorize', 'off');
    expect(await setFeature('vectorize', 'off', { confirmed })).toMatchObject({ status: 200 });
    otherIsolate();

    const retried = await rollBack(target.id);
    expect({ status: retried.status, body: await retried.json() }).toMatchObject({
      status: 200,
      body: { ok: true, deploymentId: target.id },
    });
    expect(await env.db.select().from(deployments).where(eq(deployments.id, lease.id))).toEqual([]);
    // The project isn't blocked, and a new rollback still needs the feature.
    expect((await rollBack(plain.id)).status).toBe(200);
    expect((await rollBack(target.id)).status).toBe(501);
    expect(
      await env.db.select().from(deployments).where(eq(deployments.source, 'rollback-lease')),
    ).toEqual([]);
  },
);

it('returns the receipt of a deploy that was accepted before a feature it uses was turned off', async () => {
  await installed({ vectorize: true });
  Object.assign(env, { DEPLOYMENTS_QUEUE: { send: async () => {} } });
  const project = await createTestProject(env.db, userId, 'web');
  const deploy = (key: string) =>
    Promise.resolve(
      app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${userJwt}`,
            'Content-Type': 'application/json',
            'x-void-deploy-idempotency-key': key,
          },
          body: JSON.stringify({
            manifest: {
              version: 17,
              assetManifestVersion: 2,
              type: 'void',
              workerMain: 'index.js',
              bindings: { vectorize: [VECTORS] },
            },
            assetManifest: {},
            workerFiles: { 'index.js': btoa('export default {}') },
            source: 'manual',
            commit: null,
            preflight: null,
          }),
        }),
        env,
      ),
    );
  const accepted = await deploy('first');
  expect(accepted.status).toBe(200);
  await accepted.body?.cancel();
  const id = accepted.headers.get('x-void-deployment-id');
  expect(id).toMatch(/^dpl_/);

  expect(await setFeature('vectorize', 'off')).toMatchObject({ status: 200 });
  otherIsolate();
  const retried = await deploy('first');
  await retried.body?.cancel();
  expect(retried.status).toBe(200);
  expect(retried.headers.get('x-void-deployment-id')).toBe(id);
  expect((await deploy('second')).status).toBe(501);
});

it('needs to know what was confirmed', async () => {
  await installed({ images: true });
  const send = (confirmed: unknown) =>
    fetchApi('/operator/v1/features/images', operatorToken, { state: 'off', confirmed });
  const missing = await send(undefined);
  expect(missing.status).toBe(400);
  expect(await missing.json()).toMatchObject({
    error: 'confirmation_required',
    message: expect.stringContaining('Update the Void CLI'),
  });
  expect((await send({ current: 'on' })).status).toBe(400);
  expect(await savedCapabilities()).toMatchObject({ images: true });
});

it('asks again when another project starts to use a feature after the preview', async () => {
  await installed({ images: true });
  const { project } = await liveProject('web', { bindings: { images: 'IMAGES' } });
  const confirmed = await previewFeature('images', 'off');
  expect(confirmed).toEqual({ current: 'on', projects: [project.id], work: [] });
  const { deployment } = await liveProject('gallery', { bindings: { images: 'IMAGES' } });

  expect(await setFeature('images', 'off', { confirmed })).toMatchObject({
    status: 409,
    body: {
      error: 'preview_changed',
      message:
        'The platform changed after the preview: more projects use Images: gallery. Void changed nothing. Preview the change again, then confirm it.',
    },
  });
  expect(await savedCapabilities()).toMatchObject({ images: true });

  // Fewer projects than were shown need no new preview.
  await env.db.update(deployments).set({ manifest: '{}' }).where(eq(deployments.id, deployment.id));
  await env.db
    .update(deployments)
    .set({ manifest: '{}' })
    .where(eq(deployments.project_id, project.id));
  expect(await setFeature('images', 'off', { confirmed })).toMatchObject({
    status: 200,
    body: { changed: true },
  });
});

it.each([
  ['off', true, 'on'],
  ['on', false, 'off'],
])("doesn't turn a feature %s that was shown as already so", async (state, saved, now) => {
  await installed({ images: !saved });
  const confirmed = await previewFeature('images', state);
  expect(confirmed.current).toBe(state);
  // Another administrator changes it in between.
  await saveRecord(installation({ images: saved }));

  expect(await setFeature('images', state, { confirmed })).toMatchObject({
    status: 409,
    body: { error: 'preview_changed', message: expect.stringContaining(`Images are ${now} now`) },
  });
  expect(await savedCapabilities()).toMatchObject({ images: saved });
});

it('turns a feature off that 100,000 projects use', async () => {
  await installed({ images: true });
  const manifest = JSON.stringify({
    version: 11,
    bindings: { ai: true, images: 'IMAGES', vectorize: [VECTORS] },
  });
  await env.db.execute(sql`
    INSERT INTO projects (id, user_id, slug)
    SELECT 'proj_' || lpad(n::text, 12, '0'), ${userId}, 'app-' || n
    FROM generate_series(1, 100000) AS n`);
  await env.db.execute(sql`
    INSERT INTO deployments (id, project_id, status, manifest)
    SELECT 'dpl_' || id, id, 'live', ${manifest} FROM projects`);
  await env.db.execute(sql`UPDATE projects SET active_deployment_id = 'dpl_' || id`);

  // CPU time, so other work on the machine doesn't count. Copying the list for every project
  // takes far longer than this limit.
  const before = process.cpuUsage();
  const users = await readPlatformFeatureProjects(env.db, {
    capabilities: await savedCapabilities(),
  });
  const { user, system } = process.cpuUsage(before);
  expect(users.get('images')).toHaveLength(100_000);
  expect((user + system) / 1_000_000).toBeLessThan(10);

  const confirmed = await previewFeature('images', 'off');
  expect(confirmed.projects).toHaveLength(100_000);
  expect(await setFeature('images', 'off', { confirmed })).toMatchObject({ status: 200 });
  expect(await savedCapabilities()).toMatchObject({ images: false });

  const tooLarge = { projects: [...confirmed.projects, ...confirmed.projects] };
  expect(await setFeature('images', 'on', { confirmed: tooLarge })).toMatchObject({ status: 413 });
  const { status } = await fetchApi('/operator/v1/bindings/add', operatorToken, confirmed);
  expect(status).toBe(413);
  await env.db.execute(sql`TRUNCATE projects, deployments CASCADE`);
}, 240_000);

it('checks the token when a feature is turned off while the request to turn it on waits', async () => {
  await installed({ vectorize: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  answerCloudflare = () => cfError('Failed', 403, 10_000);
  // Another administrator holds the lock first.
  const transaction = env.db.transaction.bind(env.db);
  vi.spyOn(env.db, 'transaction').mockImplementationOnce(async (...args) => {
    await saveRecord(installation({}));
    return transaction(...args);
  });
  expect(await setFeature('vectorize', 'on')).toMatchObject({ status: 424 });
  expect(await savedCapabilities()).toMatchObject({ vectorize: false });
});

it("checks the saved scan policy when this isolate doesn't have security audits on yet", async () => {
  await installed({ sandbox: true });
  await saveRecord(installation({ sandbox: true, securityAudits: true }));
  await saveSecurityPolicy(env, { publicGate: true, entitlement: freshEntitlement() });
  expect(await setFeature('security-audits', 'off')).toMatchObject({
    status: 409,
    body: { message: expect.stringContaining('void platform security public-gate off') },
  });
  expect(await savedCapabilities()).toMatchObject({ securityAudits: true });
});

it("doesn't change the scan policy when this isolate still has security audits on", async () => {
  await installed({ sandbox: true, securityAudits: true });
  await saveRecord(installation({ sandbox: true }));
  await saveSecurityPolicy(env, { entitlement: freshEntitlement() });
  const response = await fetchApi('/operator/v1/security/policy', operatorToken, {
    mode: 'public',
    expectedRevision: 1,
  });
  expect(response.status).toBe(501);
  expect(await response.json()).toMatchObject({
    message: expect.stringContaining('Security audits are off on Example.'),
  });
  expect(await storedSecurityPolicy(env)).toMatchObject({ mode: 'all', revision: 1 });
});

it.each([
  ['', 'on yet', { sandbox: true, securityAudits: true }, { sandbox: true }, 1],
  ['no ', 'off yet', { sandbox: true }, { sandbox: true, securityAudits: true }, 0],
])(
  "gives a deploy %sscan when this isolate doesn't have security audits %s",
  async (_scan, _state, saved, cached, scans) => {
    await installed(cached);
    await saveRecord(installation(saved));
    await saveSecurityPolicy(env, { mode: 'all' });
    await deployPage();
    expect(await env.db.select().from(securityScans)).toHaveLength(scans);
  },
);

it.each([
  ['installation', { schemaVersion: 99 }],
  ['deployment', { deployment: { ...installation({}).deployment, schemaVersion: 99 } }],
])('says to upgrade when a newer CLI saved the %s settings', async (part, newer) => {
  await installed();
  await saveRecord({ ...(await savedRecord()), ...newer });
  const before = await savedRecord();
  for (const options of [{ dryRun: true }, {}]) {
    const { status, body } = await setFeature('images', 'on', options);
    expect(status).toBe(409);
    expect(body).toMatchObject({
      error: 'invalid_installation',
      message: expect.stringContaining(`Unsupported platform ${part} schema version: 99.`),
    });
    expect(body.message).toContain('run `void platform upgrade` with the latest CLI');
  }
  expect(await savedRecord()).toEqual(before);
});

it('scans a deploy when a newer CLI saved a record that this version cannot read in full', async () => {
  await installed({ sandbox: true, securityAudits: true });
  await saveRecord({ ...(await savedRecord()), schemaVersion: 99 });
  await saveSecurityPolicy(env, { mode: 'all' });
  await deployPage();
  expect(await env.db.select().from(securityScans)).toHaveLength(1);
});

it("keeps a plan's Images limit while Images is off, and only changes it when it is on", async () => {
  const on = { ...installation({ images: true }), managedWorkflows: 1 };
  const off = { ...installation({}), managedWorkflows: 1 };
  await installed({});
  await saveRecord(on);
  const catalog = createDefaultPlanCatalog();
  await writePlanCatalog(env.db, {
    ...catalog,
    plans: catalog.plans.map((plan) => ({
      ...plan,
      limits: { ...plan.limits, imageTransformationsPerMonth: 7 },
    })),
  });
  const setPlan = async (change: object) =>
    fetchApi('/operator/v1/config/plans/free/set', operatorToken, {
      ...change,
      expectedRevision: (await readPlanCatalog(env.db)).revision,
    });
  // This isolate's copy has Images off throughout.
  await saveRecord(off);
  expect((await setPlan({ name: 'Starter' })).status).toBe(200);
  expect(await resolvePlan(env.db, 'free')).toMatchObject({
    name: 'Starter',
    limits: { imageTransformationsPerMonth: 7 },
  });
  await saveRecord(on);
  expect((await setPlan({ limits: { imageTransformationsPerMonth: 5 } })).status).toBe(200);
  expect((await resolvePlan(env.db, 'free')).limits.imageTransformationsPerMonth).toBe(5);

  // Turned off a moment ago, and this isolate's copy still has it on.
  await installed({ images: true });
  otherIsolate();
  expect((await fetchApi('/projects', userJwt)).status).toBe(200);
  await saveRecord(off);
  const refused = await setPlan({ limits: { imageTransformationsPerMonth: 6 } });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: 'images_disabled' });
  expect((await resolvePlan(env.db, 'free')).limits.imageTransformationsPerMonth).toBe(5);

  // A rollback to a version from before Images asks for the default.
  const { limits } = createDefaultPlanCatalog().plans.find(({ id }) => id === 'free')!;
  expect((await setPlan({ limits })).status).toBe(200);
  const { rows } = await env.db.execute<{ kept: number }>(
    sql`SELECT count(*)::int AS kept FROM platform_settings,
      LATERAL jsonb_array_elements(value -> 'plans') plan
      WHERE key = 'plans:catalog' AND plan ->> 'id' = 'free'
        AND plan -> 'limits' ? 'imageTransformationsPerMonth'`,
  );
  expect(rows).toEqual([{ kept: 0 }]);
});

it('asks before it resumes scans with the saved mode', async () => {
  await installed({ sandbox: true });
  await saveSecurityPolicy(env, { mode: 'all' });
  const confirmed = await previewFeature('security-audits', 'on');
  expect(confirmed.work).toEqual(['starts scanning again with the saved mode, All projects']);
  expect(
    await setFeature('security-audits', 'on', { confirmed: { ...confirmed, work: [] } }),
  ).toMatchObject({
    status: 409,
    body: {
      message: expect.stringContaining(
        'this now also starts scanning again with the saved mode, All projects',
      ),
    },
  });
  expect(await setFeature('security-audits', 'on', { confirmed })).toMatchObject({ status: 200 });
  // Nothing is left to confirm when they are on.
  expect(await setFeature('security-audits', 'on', { dryRun: true })).toMatchObject({
    body: { changed: false, work: [] },
  });
});

it('asks before it starts the parts of a feature again that are saved as on', async () => {
  await installed({ ai: false, webSearch: true });
  const confirmed = await previewFeature('ai', 'on');
  expect(confirmed.work).toEqual(['starts Web Search again, which is saved as on']);
  expect(await setFeature('ai', 'on', { confirmed: { ...confirmed, work: [] } })).toMatchObject({
    status: 409,
    body: { message: expect.stringContaining('this now also starts Web Search again') },
  });
  expect(await savedCapabilities()).toMatchObject({ ai: false });

  // It can be turned off before AI is turned on.
  expect(await setFeature('web-search', 'off')).toMatchObject({ body: { changed: true } });
  expect((await previewFeature('ai', 'on')).work).toEqual([]);
  expect(await setFeature('ai', 'on')).toMatchObject({ status: 200 });
  expect(await savedCapabilities()).toMatchObject({ ai: true, webSearch: false });
});

it('asks again when a part of a feature works again since the preview', async () => {
  await installed({ ai: false, webSearch: true });
  const { status, body } = await setFeature('web-search', 'off', { dryRun: true });
  expect({ status, body }).toMatchObject({
    status: 200,
    body: { needs: { name: 'ai', title: 'AI' } },
  });
  // Another administrator turns AI on in between.
  await saveRecord(installation({ ai: true, webSearch: true }));

  expect(await setFeature('web-search', 'off', { confirmed: { needs: 'ai' } })).toMatchObject({
    status: 409,
    body: {
      error: 'preview_changed',
      message: expect.stringContaining('AI is on now, so projects can use Web Search'),
    },
  });
  expect(await savedCapabilities()).toMatchObject({ ai: true, webSearch: true });
  expect(await setFeature('web-search', 'off', { dryRun: true })).toMatchObject({
    body: { needs: null },
  });
  // The CLI always says that projects lose it, and doesn't send whether it worked.
  expect(await setFeature('web-search', 'off')).toMatchObject({ body: { changed: true } });
});

it('still cleans up earlier scans after security audits are turned off', async () => {
  await installed({ sandbox: true, securityAudits: true });
  await saveSecurityPolicy(env, { mode: 'all', entitlement: freshEntitlement() });
  const { project, deployment } = await liveProject('web', { bindings: {} });
  await insertRunningScan(env, 'expired', project.id, deployment.id, {
    lease_until: new Date(Date.now() - 60_000).toISOString(),
  });
  const earlier = await liveProject('docs', { bindings: {} });
  await insertSecurityScan(env, earlier.project.id, earlier.deployment.id, {
    id: 'old',
    finished_at: new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString(),
  });
  const raw = `${securityRawOutputPrefix(earlier.project.id, 'old')}report.json`;
  await env.STATIC_ASSETS_R2.put(raw, '{}');
  // A local check that has waited 30 hours, and one from now.
  const source: Record<string, string> = {};
  for (const [id, hours] of [
    ['waited', 30],
    ['waits', 1],
  ] as const) {
    source[id] = securityLocalTreeKey(earlier.project.id, id);
    await env.STATIC_ASSETS_R2.put(source[id], 'source');
    await insertSecurityScan(env, earlier.project.id, null, {
      id,
      status: 'queued',
      trigger: 'local',
      input_r2_key: source[id],
      first_queued_at: new Date(Date.now() - hours * 60 * 60_000).toISOString(),
      finished_at: null,
    });
  }
  const confirmed = await previewFeature('security-audits', 'off');
  expect(await setFeature('security-audits', 'off', { confirmed })).toMatchObject({ status: 200 });

  otherIsolate();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await runCron('0 * * * *');
  expect(await env.STATIC_ASSETS_R2.head(raw)).toBeNull();
  expect(await env.STATIC_ASSETS_R2.head(source.waited)).toBeNull();
  expect(await env.STATIC_ASSETS_R2.head(source.waits)).not.toBeNull();
  const scans = await env.db
    .select({ id: securityScans.id, status: securityScans.status })
    .from(securityScans)
    .orderBy(asc(securityScans.id));
  expect(scans).toEqual([
    { id: 'expired', status: 'timed_out' },
    { id: 'old', status: 'succeeded' },
    { id: 'waited', status: 'skipped' },
    { id: 'waits', status: 'queued' },
  ]);
  // Uninstall finds the scanner by this.
  expect(canHaveSecurityScanner(parsePlatformInstallationManifest(await savedRecord()))).toBe(true);
});

it('logs nothing when a feature already is as requested', async () => {
  await installed({ images: true });
  expect(await setFeature('images', 'on', { dryRun: true })).toMatchObject({ status: 200 });
  expect(await setFeature('images', 'on')).toMatchObject({
    status: 200,
    body: { changed: false, published: true },
  });
  await previewFeature('images', 'off');
  expect(await env.db.select().from(operatorEvents)).toEqual([]);

  await setFeature('images', 'off');
  expect(await env.db.select().from(operatorEvents)).toMatchObject([
    {
      action: 'features/images',
      target: JSON.stringify({ feature: 'images', state: 'off' }),
      status: 'success',
    },
  ]);
});

it.each([true, false])(
  'refuses Web Search while AI is off, with its own setting on: %s',
  async (webSearch) => {
    await installed({ ai: false, webSearch });
    expect(await setFeature('web-search', 'on')).toMatchObject({
      status: 409,
      body: {
        message: 'Web Search is a part of AI, which is off. Turn on AI first.',
        details: { requires: 'ai' },
      },
    });
    expect(await savedCapabilities()).toMatchObject({ webSearch });
  },
);

it('needs a platform administrator', async () => {
  await installed();
  const response = await fetchApi('/operator/v1/features/images', userJwt, { state: 'on' });
  expect(response.status).toBeGreaterThanOrEqual(401);
  expect(response.status).toBeLessThanOrEqual(403);
  expect(await savedCapabilities()).toMatchObject({ images: false });
});
