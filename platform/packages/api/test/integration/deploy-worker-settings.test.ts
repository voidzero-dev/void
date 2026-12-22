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
import app from '../../src/index.ts';
import { durableObjectWorkerName } from '../../src/provisioning/durable-objects.ts';
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createTestUser,
  createTestProject,
  createTestProjectSecret,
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

/** A deploy manifest, deliberately unvalidated so tests can send invalid ones. */
type TestManifest = Readonly<{ version: number; [field: string]: unknown }>;

function buildDeployRequest(projectId: string, jwt: string, manifest: TestManifest): Request {
  const workerSrc = "export default { fetch() { return new Response('ok'); } }";
  return new Request(`http://localhost/projects/${projectId}/deploy`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      manifest: { assetManifestVersion: 2, ...manifest },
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
  /** The script the metadata was uploaded to. */
  script: string;
  bindings?: Array<{ type: string; name: string; entrypoint?: string; props?: unknown }>;
  placement?: unknown;
};

/** Deploys the manifest and returns the metadata of each application Worker upload. */
async function deploy(
  manifest: TestManifest,
  deployEnv: TestEnv = env,
  options: { secret?: string } = {},
) {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'settings-app');
  if (options.secret) {
    await createTestProjectSecret(env.db, env, project.id, options.secret, 'secret-value');
  }
  const fetchMock = mockCfApi();
  const res = await app.fetch(buildDeployRequest(project.id, user.jwt, manifest), deployEnv);
  const body = await res.text();
  const uploads: Array<UploadMetadata> = [];
  for (const [url, init] of fetchMock.mock.calls) {
    const request = init as RequestInit | undefined;
    if (
      String(url).includes('/workers/dispatch/') &&
      request?.method === 'PUT' &&
      request.body instanceof FormData
    ) {
      uploads.push({
        ...(JSON.parse(await (request.body.get('metadata') as Blob).text()) as UploadMetadata),
        script: String(url).split('/scripts/')[1],
      });
    }
  }
  return { status: res.status, body, project, uploads };
}

describe('cloudflare Worker settings in managed deployments', () => {
  it('uploads Smart Placement, version metadata and a proxied Workers AI binding', async () => {
    const result = await deploy({
      version: 10,
      bindings: { workersAi: 'MODELS', versionMetadata: 'VERSION' },
      placement: { mode: 'smart' },
    });

    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const metadata of result.uploads) {
      expect(metadata.placement).toEqual({ mode: 'smart' });
      expect(metadata.bindings).toContainEqual({ type: 'version_metadata', name: 'VERSION' });
      // The account's Workers AI binding never reaches tenant code.
      expect(metadata.bindings?.filter(({ type }) => type === 'ai')).toEqual([]);
      expect(metadata.bindings?.filter(({ name }) => name === 'MODELS')).toEqual([
        {
          type: 'service',
          name: 'MODELS',
          service: expect.any(String),
          entrypoint: 'WorkersAi',
          props: { projectId: result.project.id },
        },
      ]);
    }
  });

  const enabled = (capabilities: Record<string, boolean>): TestEnv => ({
    ...env,
    PLATFORM_CAPABILITIES: JSON.stringify({
      ai: true,
      customDomains: true,
      email: true,
      githubActions: true,
      githubOAuth: true,
      googleOAuth: true,
      managedBuilds: true,
      sandbox: true,
      ...capabilities,
    }),
  });

  it('binds Media Transformations and Analytics Engine datasets of the project’s own', async () => {
    const result = await deploy(
      {
        version: 14,
        bindings: { media: 'MEDIA', analyticsEngine: [{ name: 'EVENTS', dataset: 'signups' }] },
      },
      enabled({ media: true, analyticsEngine: true }),
    );

    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const metadata of result.uploads) {
      expect(metadata.bindings).toContainEqual({ type: 'media', name: 'MEDIA' });
      expect(metadata.bindings).toContainEqual({
        type: 'analytics_engine',
        name: 'EVENTS',
        dataset: `${result.project.id}_signups`,
      });
    }
  });

  it('binds each Worker Loader', async () => {
    const result = await deploy(
      { version: 15, bindings: { workerLoaders: [{ name: 'LOADER' }] } },
      enabled({ dynamicWorkers: true }),
    );
    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const metadata of result.uploads) {
      expect(metadata.bindings).toContainEqual({ type: 'worker_loader', name: 'LOADER' });
    }
  });

  it.each([
    ['dynamicWorkers', { workerLoaders: [{ name: 'LOADER' }] }],
    ['media', { media: 'MEDIA' }],
    ['analyticsEngine', { analyticsEngine: [{ name: 'EVENTS', dataset: 'signups' }] }],
  ])('refuses %s until the platform enables it', async (capability, bindings) => {
    const result = await deploy({ version: 15, bindings }, enabled({}));
    expect(result.status).toBe(501);
    expect(JSON.parse(result.body)).toMatchObject({ capability });
    expect(result.uploads).toEqual([]);
  });

  it.each([
    ['LOADER', { workerLoaders: [{ name: 'LOADER' }] }],
    ['MEDIA', { media: 'MEDIA' }],
    ['EVENTS', { analyticsEngine: [{ name: 'EVENTS', dataset: 'signups' }] }],
  ])('refuses a project secret that would shadow %s', async (secret, bindings) => {
    const result = await deploy(
      { version: 15, bindings },
      enabled({ media: true, analyticsEngine: true, dynamicWorkers: true }),
      { secret },
    );
    expect(result.body).toContain(`project secrets use binding names: ${secret}`);
    expect(result.uploads).toEqual([]);
  });

  // Rooms and `void/live` run in scripts of their own, where their code uses the app's bindings.
  it('gives room and live code the same bindings as the app', async () => {
    const bindings = {
      // Web Search is a method of this one.
      workersAi: 'MODELS',
      media: 'MEDIA',
      analyticsEngine: [{ name: 'EVENTS', dataset: 'signups' }],
      workerLoaders: [{ name: 'LOADER' }],
    };
    const { body, project, uploads } = await deploy(
      {
        version: 15,
        type: 'void',
        bindings,
        websocket: {
          routes: [{ pattern: '/chat/:room', className: 'ChatWs', mode: 'room' }],
          classes: ['ChatWs'],
        },
        live: {
          bindingName: 'VOID_LIVE',
          className: 'VoidLiveStreamDurableObject',
          storage: 'sqlite',
          classes: ['VoidLiveStreamDurableObject'],
        },
      },
      enabled({ media: true, analyticsEngine: true, dynamicWorkers: true }),
    );
    expect(body).toContain('"event":"done"');

    const names = ['MODELS', 'MEDIA', 'EVENTS', 'LOADER'];
    // The last upload of a script is the code it runs.
    const boundIn = (script: string) =>
      uploads
        .filter((upload) => upload.script === script)
        .at(-1)
        ?.bindings?.filter(({ name }) => names.includes(name));
    const inApp = boundIn(uploads.find(({ script }) => script.startsWith('user-'))!.script);
    expect(inApp).toHaveLength(names.length);
    for (const className of ['ChatWs', 'VoidLiveStreamDurableObject']) {
      const script = await durableObjectWorkerName(project.id, className);
      expect(boundIn(script), className).toEqual(inApp);
    }
  });

  it('uploads none of them for an app that sets none', async () => {
    const result = await deploy({ version: 9, bindings: {} });

    expect(result.status, result.body).toBe(200);
    for (const metadata of result.uploads) {
      expect(metadata.placement).toBeUndefined();
      expect(metadata.bindings?.some(({ type }) => type === 'version_metadata')).toBe(false);
      expect(metadata.bindings?.some(({ entrypoint }) => entrypoint === 'WorkersAi')).toBe(false);
    }
  });

  // A platform that predates v10 would accept these fields and drop them.
  it.each([
    ['placement', { placement: { mode: 'smart' } }],
    ['bindings.workersAi', { bindings: { workersAi: 'AI' } }],
    ['bindings.versionMetadata', { bindings: { versionMetadata: 'VERSION' } }],
    ['limits.subRequests', { limits: { subRequests: 5 } }],
  ])('refuses %s below manifest version 10', async (_field, fields) => {
    const result = await deploy({ version: 9, bindings: {}, ...fields });
    expect(result.status).toBe(400);
    expect(result.body).toContain('requires manifest version 10');
    expect(result.uploads).toEqual([]);
  });

  it('refuses a project secret that would shadow the version metadata binding', async () => {
    const result = await deploy({ version: 10, bindings: { versionMetadata: 'VERSION' } }, env, {
      secret: 'VERSION',
    });
    expect(result.body).toContain('project secrets use binding names: VERSION');
    expect(result.uploads).toEqual([]);
  });

  it('refuses targeted placement', async () => {
    const result = await deploy({
      version: 10,
      bindings: {},
      placement: { mode: 'targeted', region: 'aws:us-east-1' },
    });
    expect(result.status).toBe(400);
    expect(result.body).toContain('placement must be');
  });

  it('refuses a Workers AI binding when the platform disables AI', async () => {
    const result = await deploy(
      { version: 10, bindings: { workersAi: 'AI' } },
      {
        ...env,
        PLATFORM_CAPABILITIES: JSON.stringify({
          ai: false,
          customDomains: true,
          email: true,
          githubActions: true,
          githubOAuth: true,
          googleOAuth: true,
          managedBuilds: true,
          sandbox: true,
        }),
      },
    );
    expect(result.status).toBe(501);
    expect(JSON.parse(result.body)).toMatchObject({
      capability: 'ai',
      message: 'This Void platform does not enable Workers AI.',
    });
    expect(result.uploads).toEqual([]);
  });

  it('applies a subrequest limit within the plan to dispatch', async () => {
    const result = await deploy({ version: 10, bindings: {}, limits: { subRequests: 7 } });
    expect(result.status, result.body).toBe(200);
    expect(await env.ROUTING.get(result.project.slug, 'json')).toMatchObject({
      limits: { subRequests: 7 },
    });
  });

  it('refuses a subrequest limit above the plan', async () => {
    const result = await deploy({
      version: 10,
      bindings: {},
      limits: { subRequests: 1_000_000 },
    });
    expect(result.status).toBe(400);
    expect(JSON.parse(result.body).message).toMatch(
      /^The requested limits\.subRequests of 1000000 exceeds your plan maximum of \d+\.$/,
    );
  });
});
