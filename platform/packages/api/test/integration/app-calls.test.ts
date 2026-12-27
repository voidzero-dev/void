import { projectBindingCatalog, projectResourceBinding } from '@void/platform';
import { eq } from 'drizzle-orm';
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  vi,
} from 'vite-plus/test';
import {
  appCallBindings,
  publishAppCallRouting,
  withAppCallProjects,
} from '../../src/app-calls.ts';
import { createProject, deleteProjectCascade, getDeployment, getProject } from '../../src/db.ts';
import { replayDeploymentCutover } from '../../src/deploy/recovery.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { PERSON_GRANT_KEY_KV_KEY } from '../../src/person-grant-key.ts';
import { ProjectSecret, ProjectService } from '../../src/project-binding-broker.ts';
import {
  changeProjectBindings,
  projectBindingSettings,
  bindingChange,
} from '../../src/project-bindings.ts';
import { projectOwnershipPeriods } from '../../src/schema.ts';
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createTestUser,
  createTestProject,
  createTestPreviewProject,
  mockCfApi,
} from './helpers.ts';
import type { MockCfApiHandle, TestEnv } from './helpers.ts';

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

afterEach(() => {
  vi.restoreAllMocks();
});

type TestManifest = Readonly<{ version: number; [field: string]: unknown }>;

function buildDeployRequest(projectId: string, jwt: string, manifest: TestManifest): Request {
  const workerSrc = "export default { fetch() { return new Response('ok'); } }";
  return new Request(`http://localhost/projects/${projectId}/deploy`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      manifest: { assetManifestVersion: 2, bindings: {}, ...manifest },
      assetManifest: {},
      source: null,
      commit: null,
      repositoryUrl: null,
      commitUrl: null,
      gitRef: null,
      preflight: null,
      workerFiles: { 'index.js': btoa(workerSrc) },
    }),
  });
}

type UploadMetadata = {
  bindings?: Array<{ type: string; name: string; entrypoint?: string; props?: unknown }>;
};

async function deploy(
  project: { id: string },
  jwt: string,
  manifest: TestManifest,
  fetchMock: MockCfApiHandle = mockCfApi(),
) {
  const callsBefore = fetchMock.mock.calls.length;
  const res = await app.fetch(buildDeployRequest(project.id, jwt, manifest), env);
  const body = await res.text();
  const uploads: Array<UploadMetadata> = [];
  for (const [url, init] of fetchMock.mock.calls.slice(callsBefore)) {
    const request = init as RequestInit | undefined;
    if (
      String(url).includes('/workers/dispatch/') &&
      request?.method === 'PUT' &&
      request.body instanceof FormData
    ) {
      uploads.push(
        JSON.parse(await (request.body.get('metadata') as Blob).text()) as UploadMetadata,
      );
    }
  }
  const done = body
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { event?: string; deployment?: string })
    .find(({ event }) => event === 'done');
  return { status: res.status, body, uploads, deploymentId: done?.deployment };
}

const appBindings = (uploads: Array<UploadMetadata>) =>
  uploads.flatMap((metadata) =>
    (metadata.bindings ?? []).filter(({ name }) => name.startsWith('__VOID_APP_')),
  );

// In router order: the static route takes no calls, though the dynamic one beside it does.
const appCallRoutes = [
  { pattern: '/api/items/secret', methods: ['GET'], apps: [] },
  { pattern: '/api/items/:id', methods: ['GET'], apps: ['dashboard'] },
];

const appCallSocketRoutes = [{ pattern: '/computers/:computer', apps: ['dashboard'] }];

describe('project bindings', () => {
  it('uploads only broker handles and rechecks access on retained deployments', async () => {
    const catalog = projectBindingCatalog(
      [
        { name: 'repository', service: 'bridge' },
        { name: 'gateway', storeId: 'a'.repeat(32), secretName: 'KEY' },
      ],
      [],
    );
    const original = env;
    const service = vi.fn(async () => new Response('ok'));
    const read = vi.fn(async () => 'fixture');
    const bindings = Object.assign(
      { ...env },
      {
        PLATFORM_INSTALLATION_ID: 'example',
        PLATFORM_TRAFFIC_STATE: 'enabled',
        PLATFORM_BINDING_SERVICE: 'api',
        PLATFORM_PROJECT_BINDINGS: JSON.stringify(catalog),
        [projectResourceBinding(catalog[0].id)]: { fetch: service },
        [projectResourceBinding(catalog[1].id)]: { get: read },
      },
    );
    env = bindings;
    try {
      const runtime = bindings as unknown as ApiEnv['Bindings'];
      const user = await createTestUser(env.db);
      const project = await createProject(env.db, user.id, 'prod');
      const preview = await createTestPreviewProject(env.db, user.id, 'preview-test');
      const change = (action: string, input = {}) =>
        changeProjectBindings(env.db, runtime, bindingChange(action, input));
      const grant = { projectId: project.id, resourceId: catalog[0].id, alias: 'REPO' };
      await expect(change('grant', grant)).rejects.toThrow(/Enable/);
      await change('enable');
      await expect(change('grant', { ...grant, projectId: preview.id })).rejects.toThrow(
        /production/,
      );
      expect(() => bindingChange('grant', { ...grant, alias: 'ASSETS' })).toThrow();
      await change('grant', grant);
      const collision = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/secrets/REPO`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: 'fixture' }),
        }),
        env,
      );
      expect(collision.status, await collision.text()).toBe(400);
      await expect(change('grant', grant)).rejects.toThrow(/already/);
      await change('grant', { ...grant, resourceId: catalog[1].id, alias: 'TOKEN' });
      const deployed = await deploy(project, user.jwt, { version: 16, vars: { EXISTING: 'ok' } });
      expect(deployed.deploymentId, deployed.body).toBeTruthy();
      const handles = deployed.uploads
        .flatMap((m) => m.bindings ?? [])
        .filter((b) => ['REPO', 'TOKEN'].includes(b.name));
      expect(handles).toMatchObject([
        { type: 'service', entrypoint: 'ProjectService' },
        { type: 'service', entrypoint: 'ProjectSecret' },
      ]);
      expect(JSON.stringify(handles)).not.toContain('bridge');
      const repo = new ProjectService({ props: handles[0].props } as never, runtime);
      const token = new ProjectSecret({ props: handles[1].props } as never, runtime);
      const call = () => repo.fetch(new Request('https://example.org'));
      expect((await call()).status).toBe(200);
      expect(await token.get()).toBe('fixture');
      const { grants } = await projectBindingSettings(env.db, runtime);
      await change('revoke', { grantId: grants[0].id });
      await expect(change('grant', { ...grant, alias: 'EXISTING' })).rejects.toThrow(/live app/);
      await change('grant', grant);
      expect((await call()).status).toBe(403);
      runtime.PLATFORM_AUTH_DATABASE_UNCACHED = 'false';
      await expect(token.get()).rejects.toThrow(/unavailable/);
      runtime.PLATFORM_AUTH_DATABASE_UNCACHED = 'true';
      // Transferring back to the previous owner starts a new period.
      const now = new Date().toISOString();
      await env.db
        .update(projectOwnershipPeriods)
        .set({ ends_at: now })
        .where(eq(projectOwnershipPeriods.project_id, project.id));
      await env.db.insert(projectOwnershipPeriods).values({
        id: 'next-period',
        project_id: project.id,
        owner_user_id: user.id,
        starts_at: now,
      });
      await expect(token.get()).rejects.toThrow(/unavailable/);
      await change('disable');
      await change('enable');
      await expect(token.get()).rejects.toThrow(/unavailable/);
      expect(service).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      env = original;
    }
  });
});

describe('app-to-app calls on the platform', () => {
  it('binds each declared app to AppCallDispatcher with props naming the caller and target', async () => {
    const user = await createTestUser(env.db);
    const inbox = await createTestProject(env.db, user.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, user.id, 'dashboard-prod');

    const result = await deploy(dashboard, user.jwt, {
      version: 16,
      apps: { inbox: { project: 'inbox-prod' } },
    });

    expect(result.status, result.body).toBe(200);
    expect(result.body).not.toContain('"event":"error"');
    expect(appBindings(result.uploads)).toContainEqual({
      type: 'service',
      name: '__VOID_APP_INBOX',
      service: 'void-dispatch',
      entrypoint: 'AppCallDispatcher',
      props: { caller: dashboard.id, target: { projectId: inbox.id, slug: 'inbox-prod' } },
    });
    const routing = await env.ROUTING.get<Record<string, unknown>>('dashboard-prod', 'json');
    expect(routing?.callsApps).toBe(true);
    expect(await env.ROUTING.get(PERSON_GRANT_KEY_KV_KEY)).toEqual(expect.any(String));
  });

  // Live topics run in a script of their own, and their relays call the other app from there.
  it('gives the script that runs live topics the same app binding', async () => {
    const user = await createTestUser(env.db);
    await createTestProject(env.db, user.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, user.id, 'dashboard-prod');
    const className = 'VoidLiveStreamDurableObject';

    const { uploads } = await deploy(dashboard, user.jwt, {
      version: 16,
      apps: { inbox: { project: 'inbox-prod' } },
      live: { bindingName: 'VOID_LIVE', className, storage: 'sqlite', classes: [className] },
    });

    const isLiveScript = ({ bindings }: UploadMetadata) =>
      bindings?.some(({ name }) => name === '__VOID_DURABLE_OWNER');
    const app = appBindings(uploads.filter((upload) => !isLiveScript(upload)));
    expect(app).toHaveLength(1);
    expect(appBindings(uploads.filter(isLiveScript))).toEqual(app);
  });

  it.each([
    ['var', { vars: { __VOID_APP_INBOX: 'mine' } }],
    ['D1 database', { bindings: { d1: ['__VOID_APP_INBOX'] } }],
    ['KV namespace', { bindings: { kv: ['__VOID_APP_INBOX'] } }],
    ['queue', { queues: [{ name: 'mail', bindingName: '__VOID_APP_INBOX' }] }],
  ])('refuses a %s with the name of a declared app binding', async (_kind, fields) => {
    const user = await createTestUser(env.db);
    await createTestProject(env.db, user.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, user.id, 'dashboard-prod');

    const result = await deploy(dashboard, user.jwt, {
      version: 16,
      apps: { inbox: { project: 'inbox-prod' } },
      ...fields,
    });

    expect(result.uploads).toEqual([]);
    expect(result.status).toBe(400);
    expect(result.body).toContain(
      'apps.inbox needs the binding name __VOID_APP_INBOX, which a var or another binding has',
    );
  });

  it('writes the callers it lists into the routing entry by project ID at cutover', async () => {
    const user = await createTestUser(env.db);
    const dashboard = await createTestProject(env.db, user.id, 'dashboard-prod');
    await createTestProject(env.db, user.id, 'inbox-prod');

    const result = await deploy(
      { id: (await createTestProject(env.db, user.id, 'x')).id },
      user.jwt,
      {
        version: 19,
        callers: { dashboard: { project: 'dashboard-prod' } },
        appCallRoutes,
        appCallSocketRoutes,
      },
    );

    expect(result.status, result.body).toBe(200);
    const routing = await env.ROUTING.get<Record<string, unknown>>('x', 'json');
    expect(routing?.appCallSocketRoutes).toEqual(appCallSocketRoutes);
    expect(routing?.appCallers).toEqual({ [dashboard.id]: 'dashboard' });
    expect(routing?.appCallRoutes).toEqual(appCallRoutes);
    expect(routing?.callsApps).toBeUndefined();
    expect(appBindings(result.uploads)).toEqual([]);
  });

  it.each([
    ['callers', { callers: { dashboard: { project: 'missing-app' } } }],
    ['apps', { apps: { inbox: { project: 'missing-app' } } }],
  ])('fails a deploy whose %s names an unknown project, before provisioning', async (_, fields) => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'caller-app');

    const result = await deploy(project, user.jwt, { version: 16, ...fields });

    expect(result.status).toBe(409);
    expect(result.body).toContain('"error":"app_call_project_not_found"');
    expect(result.body).toContain('missing-app');
    expect(result.body).toContain('Create it first by running `void project link`');
    expect(result.body).toContain('Create new project');
    expect(result.uploads).toEqual([]);
    expect(await env.ROUTING.get('caller-app')).toBeNull();
  });

  // A preview deploy needs a preview approval (oauth.test.ts); its paths through admission,
  // upload and cutover ask these three functions, with the preview's own project row.
  it('gives a preview deployment no app bindings and no app-call routing', async () => {
    const user = await createTestUser(env.db);
    await createTestProject(env.db, user.id, 'inbox-prod');
    await createTestProject(env.db, user.id, 'dashboard-prod');
    const { id } = await createTestPreviewProject(env.db, user.id, 'preview-dashboard');
    const preview = await getProject(env.db, id);
    if (!preview) {
      throw new Error('preview project is missing');
    }
    const manifest = {
      apps: { inbox: { project: 'inbox-prod' } },
      callers: { dashboard: { project: 'dashboard-prod' } },
    };

    expect(await withAppCallProjects(env.db, preview, manifest)).toBe(manifest);
    expect(appCallBindings(preview, manifest, undefined)).toEqual([]);
    expect(await publishAppCallRouting(env, preview, manifest)).toEqual({});
  });
});

// Record 0105: a slug that is deleted and, after its 30-day hold, registered by another account
// must fail closed. A new deploy refuses a name whose slug now resolves to a different project,
// unless that project has the deploying project's owner. Rollback and recovery publish the
// project IDs the deployment was deployed with and never look the slugs up again.
describe('app calls to a project name taken by another account', () => {
  /** Deletes `slug`'s project and registers the name again for `owner`, as after the hold. */
  async function reRegister(project: { id: string; slug: string }, owner: { id: string }) {
    await deleteProjectCascade(env.db, project.id);
    return await createTestProject(env.db, owner.id, project.slug);
  }

  async function rollback(project: { id: string }, jwt: string, deploymentId: string) {
    const res = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/rollback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deploymentId }),
      }),
      env,
    );
    return { status: res.status, body: await res.text() };
  }

  const routingEntry = async (slug: string) =>
    await env.ROUTING.get<Record<string, unknown>>(slug, 'json');

  const callerManifest = { version: 16, callers: { dashboard: { project: 'dashboard-prod' } } };
  const appsManifest = { version: 16, apps: { inbox: { project: 'inbox-prod' } } };

  it('fails the next deploy of a callee whose caller name another account registered', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const newOwner = await createTestUser(env.db, 'new-owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    expect((await deploy(inbox, owner.jwt, callerManifest, cf)).status).toBe(200);

    await reRegister(dashboard, newOwner);
    const result = await deploy(inbox, owner.jwt, callerManifest, cf);

    expect(result.body).toContain('"event":"error"');
    expect(result.status).toBe(409);
    expect(result.body).toContain('"error":"app_call_project_changed"');
    expect(result.body).toContain(
      'remove callers.dashboard, deploy, then add it back and deploy again',
    );
    expect(result.body).toContain('dashboard-prod');
    expect(result.uploads).toEqual([]);
    expect((await routingEntry('inbox-prod'))?.appCallers).toEqual({ [dashboard.id]: 'dashboard' });
  });

  it('rolls a callee back to the caller project ID its deployment was deployed with', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const newOwner = await createTestUser(env.db, 'new-owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    const first = await deploy(inbox, owner.jwt, callerManifest, cf);
    expect(first.status, first.body).toBe(200);
    expect((await deploy(inbox, owner.jwt, { version: 16 }, cf)).status).toBe(200);

    const taken = await reRegister(dashboard, newOwner);
    const result = await rollback(inbox, owner.jwt, first.deploymentId!);

    expect(result.status, result.body).toBe(200);
    const routing = await routingEntry('inbox-prod');
    expect(routing?.version).toBe(first.deploymentId);
    expect(routing?.appCallers).toEqual({ [dashboard.id]: 'dashboard' });
    expect(JSON.stringify(routing)).not.toContain(taken.id);
  });

  it('fails the next deploy of a caller whose app name another account registered, naming it', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const newOwner = await createTestUser(env.db, 'new-owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    expect((await deploy(dashboard, owner.jwt, appsManifest, cf)).status).toBe(200);

    const taken = await reRegister(inbox, newOwner);
    const result = await deploy(dashboard, owner.jwt, appsManifest, cf);

    expect(result.body).toContain('"event":"error"');
    expect(result.status).toBe(409);
    expect(result.body).toContain('"error":"app_call_project_changed"');
    expect(result.body).toContain('remove apps.inbox, deploy, then add it back and deploy again');
    expect(result.body).toContain('inbox-prod');
    expect(JSON.stringify(result.uploads)).not.toContain(taken.id);
  });

  it('rolls a caller back to a Worker whose app binding still names the original project', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const newOwner = await createTestUser(env.db, 'new-owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    const first = await deploy(dashboard, owner.jwt, appsManifest, cf);
    expect(first.status, first.body).toBe(200);
    expect((await deploy(dashboard, owner.jwt, { version: 16 }, cf)).status).toBe(200);

    const taken = await reRegister(inbox, newOwner);
    const uploadsBefore = cf.state.recordedCalls.filter(
      (call) => call.method === 'PUT' && call.url.includes('/scripts/'),
    ).length;
    const result = await rollback(dashboard, owner.jwt, first.deploymentId!);

    expect(result.status, result.body).toBe(200);
    const workerName = `user-dashboard-prod-${first.deploymentId}`;
    expect((await routingEntry('dashboard-prod'))?.workerName).toBe(workerName);
    expect(
      cf.state.recordedCalls.filter(
        (call) => call.method === 'PUT' && call.url.includes('/scripts/'),
      ),
    ).toHaveLength(uploadsBefore);
    const binding = cf.state.hostScripts
      .get(workerName)
      ?.bindings.find(({ name }) => name === '__VOID_APP_INBOX') as UploadMetadata['bindings'];
    expect(binding).toMatchObject({
      props: { caller: dashboard.id, target: { projectId: inbox.id, slug: 'inbox-prod' } },
    });
    expect(JSON.stringify(binding)).not.toContain(taken.id);
  });

  it('lets a callee deploy after its owner deletes and recreates a caller', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    expect((await deploy(inbox, owner.jwt, callerManifest, cf)).status).toBe(200);

    const recreated = await reRegister(dashboard, owner);
    const result = await deploy(inbox, owner.jwt, callerManifest, cf);

    expect(result.status, result.body).toBe(200);
    expect(result.body).not.toContain('"event":"error"');
    expect((await routingEntry('inbox-prod'))?.appCallers).toEqual({
      [recreated.id]: 'dashboard',
    });
  });

  it('lets a caller deploy after its owner deletes and recreates an app it calls', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    expect((await deploy(dashboard, owner.jwt, appsManifest, cf)).status).toBe(200);

    const recreated = await reRegister(inbox, owner);
    const result = await deploy(dashboard, owner.jwt, appsManifest, cf);

    expect(result.status, result.body).toBe(200);
    expect(result.body).not.toContain('"event":"error"');
    expect(appBindings(result.uploads)).toContainEqual(
      expect.objectContaining({
        props: { caller: dashboard.id, target: { projectId: recreated.id, slug: 'inbox-prod' } },
      }),
    );
  });

  it('replays a callee cutover with the caller project ID its deployment was deployed with', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const newOwner = await createTestUser(env.db, 'new-owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    const first = await deploy(inbox, owner.jwt, callerManifest, cf);
    expect(first.status, first.body).toBe(200);

    const taken = await reRegister(dashboard, newOwner);
    const project = (await getProject(env.db, inbox.id))!;
    await replayDeploymentCutover(
      env as unknown as ApiEnv['Bindings'],
      env.db,
      project,
      (await getDeployment(env.db, first.deploymentId!))!,
      project.type,
      { restoreCommitted: true },
    );

    const routing = await routingEntry('inbox-prod');
    expect(routing?.appCallers).toEqual({ [dashboard.id]: 'dashboard' });
    expect(JSON.stringify(routing)).not.toContain(taken.id);
  });

  // Production deployments store the project ID resolved from each slug beside it. A deploy that
  // sends one itself is refused, so a stored ID is always one the platform resolved.
  it.each([
    ['callers', { callers: { dashboard: { project: 'dashboard-prod', projectId: 'PLANTED' } } }],
    ['apps', { apps: { dashboard: { project: 'dashboard-prod', projectId: 'PLANTED' } } }],
  ])('refuses a deploy that sends its own project ID in %s', async (_, fields) => {
    const owner = await createTestUser(env.db, 'owner');
    const otherOwner = await createTestUser(env.db, 'other-owner');
    const planted = await createTestProject(env.db, otherOwner.id, 'planted-app');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    await createTestProject(env.db, owner.id, 'dashboard-prod');
    const manifest = JSON.parse(
      JSON.stringify({ version: 16, ...fields }).replaceAll('PLANTED', planted.id),
    ) as TestManifest;

    const result = await deploy(inbox, owner.jwt, manifest);

    expect(result.status).toBe(400);
    expect(result.body).toContain('"error":"invalid_manifest"');
    expect(result.uploads).toEqual([]);
    expect(JSON.stringify(await routingEntry('inbox-prod'))).not.toContain(planted.id);
  });

  // Only a rollback leaves deployments newer than the live one. The newest of them that stored an
  // ID for the name still decides, so rolling back past it doesn't accept the new owner.
  it('refuses a name another account took after a rollback to a deployment without it', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const newOwner = await createTestUser(env.db, 'new-owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    const first = await deploy(inbox, owner.jwt, { version: 16 }, cf);
    expect(first.status, first.body).toBe(200);
    expect((await deploy(inbox, owner.jwt, callerManifest, cf)).status).toBe(200);
    expect((await rollback(inbox, owner.jwt, first.deploymentId!)).status).toBe(200);

    const taken = await reRegister(dashboard, newOwner);
    const result = await deploy(inbox, owner.jwt, callerManifest, cf);

    expect(result.status, result.body).toBe(409);
    expect(result.body).toContain('"error":"app_call_project_changed"');
    expect(JSON.stringify(await routingEntry('inbox-prod'))).not.toContain(taken.id);
  });

  it('accepts a name another account took once a deploy has removed the entry', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const newOwner = await createTestUser(env.db, 'new-owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    expect((await deploy(inbox, owner.jwt, callerManifest, cf)).status).toBe(200);

    const taken = await reRegister(dashboard, newOwner);
    expect((await deploy(inbox, owner.jwt, { version: 16 }, cf)).status).toBe(200);
    const result = await deploy(inbox, owner.jwt, callerManifest, cf);

    expect(result.status, result.body).toBe(200);
    expect((await routingEntry('inbox-prod'))?.appCallers).toEqual({ [taken.id]: 'dashboard' });
  });

  // The deploy that removes the entry becomes the live deployment, so the newer deployment the
  // rollback left behind no longer counts.
  it('accepts a name another account took once a deploy after a rollback has removed the entry', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const newOwner = await createTestUser(env.db, 'new-owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();
    const first = await deploy(inbox, owner.jwt, { version: 16 }, cf);
    expect(first.status, first.body).toBe(200);
    expect((await deploy(inbox, owner.jwt, callerManifest, cf)).status).toBe(200);
    expect((await rollback(inbox, owner.jwt, first.deploymentId!)).status).toBe(200);

    const taken = await reRegister(dashboard, newOwner);
    expect((await deploy(inbox, owner.jwt, { version: 16 }, cf)).status).toBe(200);
    const result = await deploy(inbox, owner.jwt, callerManifest, cf);

    expect(result.status, result.body).toBe(200);
    expect((await routingEntry('inbox-prod'))?.appCallers).toEqual({ [taken.id]: 'dashboard' });
  });

  it('deploys two new apps that name each other once both projects exist', async () => {
    const owner = await createTestUser(env.db, 'owner');
    const inbox = await createTestProject(env.db, owner.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, owner.id, 'dashboard-prod');
    const cf = mockCfApi();

    const caller = await deploy(dashboard, owner.jwt, appsManifest, cf);
    const callee = await deploy(inbox, owner.jwt, { ...callerManifest, appCallRoutes }, cf);

    expect(caller.status, caller.body).toBe(200);
    expect(appBindings(caller.uploads)).toContainEqual(
      expect.objectContaining({
        props: { caller: dashboard.id, target: { projectId: inbox.id, slug: 'inbox-prod' } },
      }),
    );
    expect(callee.status, callee.body).toBe(200);
    expect((await routingEntry('inbox-prod'))?.appCallers).toEqual({
      [dashboard.id]: 'dashboard',
    });
  });
});
