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
import { appCallBindings, resolveAppCallRouting } from '../../src/app-calls.ts';
import { getProject } from '../../src/db.ts';
import app from '../../src/index.ts';
import { PERSON_GRANT_KEY_KV_KEY } from '../../src/person-grant-key.ts';
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createTestUser,
  createTestProject,
  createTestPreviewProject,
  mockCfApi,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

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

async function deploy(project: { id: string }, jwt: string, manifest: TestManifest) {
  const fetchMock = mockCfApi();
  const res = await app.fetch(buildDeployRequest(project.id, jwt, manifest), env);
  const body = await res.text();
  const uploads: Array<UploadMetadata> = [];
  for (const [url, init] of fetchMock.mock.calls) {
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
  return { status: res.status, body, uploads };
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

describe('app-to-app calls on the platform', () => {
  it('binds each declared app to AppCallDispatcher with props naming the caller and target', async () => {
    const user = await createTestUser(env.db);
    const inbox = await createTestProject(env.db, user.id, 'inbox-prod');
    const dashboard = await createTestProject(env.db, user.id, 'dashboard-prod');

    const result = await deploy(dashboard, user.jwt, {
      version: 12,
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

  it('writes the callers it lists into the routing entry by project ID at cutover', async () => {
    const user = await createTestUser(env.db);
    const dashboard = await createTestProject(env.db, user.id, 'dashboard-prod');
    await createTestProject(env.db, user.id, 'inbox-prod');

    const result = await deploy(
      { id: (await createTestProject(env.db, user.id, 'x')).id },
      user.jwt,
      {
        version: 12,
        callers: { dashboard: { project: 'dashboard-prod' } },
        appCallRoutes,
      },
    );

    expect(result.status, result.body).toBe(200);
    const routing = await env.ROUTING.get<Record<string, unknown>>('x', 'json');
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

    const result = await deploy(project, user.jwt, { version: 12, ...fields });

    expect(result.body).toContain('missing-app');
    expect(result.body).toContain('first, then deploy this app again');
    expect(result.uploads).toEqual([]);
    expect(await env.ROUTING.get('caller-app')).toBeNull();
  });

  // A preview deploy needs a preview approval (oauth.test.ts); both of its paths through
  // upload and cutover ask these two functions, with the preview's own project row.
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

    expect(await appCallBindings(env.db, preview, manifest, undefined)).toEqual([]);
    expect(await resolveAppCallRouting(env.db, preview, manifest, 'fail')).toEqual({});
  });

  it('leaves out a caller deleted since the deployment when it is published again', async () => {
    const user = await createTestUser(env.db);
    const { id } = await createTestProject(env.db, user.id, 'inbox-prod');
    const inbox = await getProject(env.db, id);
    if (!inbox) {
      throw new Error('project is missing');
    }
    const manifest = { callers: { gone: { project: 'deleted-app' } } };

    await expect(resolveAppCallRouting(env.db, inbox, manifest, 'fail')).rejects.toThrow(
      'Deploy "deleted-app" first',
    );
    expect(await resolveAppCallRouting(env.db, inbox, manifest, 'skip')).toEqual({});
  });
});
