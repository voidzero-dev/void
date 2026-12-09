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
import { getUser } from '../../src/db.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { getCurrentBillingPeriodStart } from '../../src/tiers.ts';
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
import { createUsageCounterFixture } from './usage-counter-fixture.ts';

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

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** A deploy manifest, deliberately unvalidated so tests can send invalid ones. */
type TestManifest = Readonly<{ version: number; [field: string]: unknown }>;

function buildDeployRequest(projectId: string, jwt: string, manifest: TestManifest): Request {
  const workerSrc = "export default { fetch() { return new Response('ok'); } }";
  return new Request(`http://localhost/projects/${projectId}/deploy`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      manifest: { assetManifestVersion: 2, ...manifest },
      assetManifest: {},
      source: null,
      commit: null,
      repositoryUrl: null,
      commitUrl: null,
      gitRef: null,
      preflight: null,
      workerFiles: { 'index.js': bytesToBase64(new TextEncoder().encode(workerSrc)) },
    }),
  });
}

type UploadedBinding = {
  type: string;
  name: string;
  service?: string;
  entrypoint?: string;
  props?: Record<string, string>;
};

/** Deploys the manifest and returns the bindings of each application Worker upload. */
async function deploy(
  manifest: TestManifest,
  options: { secret?: string; env?: TestEnv } = {},
): Promise<{
  status: number;
  body: string;
  projectId: string;
  uploads: Array<Array<UploadedBinding>>;
}> {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'browser-app');
  if (options.secret) {
    await createTestProjectSecret(env.db, env, project.id, options.secret, 'secret-value');
  }
  const fetchMock = mockCfApi();
  const res = await app.fetch(
    buildDeployRequest(project.id, user.jwt, manifest),
    options.env ?? env,
  );
  const body = await res.text();
  const uploads: Array<Array<UploadedBinding>> = [];
  for (const [url, init] of fetchMock.mock.calls) {
    const request = init as RequestInit | undefined;
    if (!String(url).includes('/workers/dispatch/') || request?.method !== 'PUT') {
      continue;
    }
    if (!(request.body instanceof FormData)) {
      continue;
    }
    const metadata = JSON.parse(await (request.body.get('metadata') as Blob).text()) as {
      bindings?: Array<UploadedBinding>;
    };
    uploads.push(metadata.bindings ?? []);
  }
  return { status: res.status, body, projectId: project.id, uploads };
}

// Browser Run requires manifest v6, so platforms that support only v3–v5 refuse the app.
describe('Browser Run binding in managed deployments', () => {
  it('binds the app to the metered proxy entrypoint, never the account binding', async () => {
    const result = await deploy({ version: 6, bindings: { browser: 'BROWSER' } });

    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const bindings of result.uploads) {
      expect(bindings.filter(({ type }) => type === 'browser')).toEqual([]);
      expect(bindings.filter(({ name }) => name === 'BROWSER')).toEqual([
        {
          type: 'service',
          name: 'BROWSER',
          service: expect.any(String),
          entrypoint: 'BrowserRun',
          props: { projectId: result.projectId },
        },
      ]);
    }
  });

  it('publishes the Free rate on the first browser deployment after a platform upgrade', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const owner = (await getUser(env.db, user.id))!;
    const billingPeriodStart = getCurrentBillingPeriodStart(
      owner.billing_cycle_start ?? owner.created_at,
    ).toISOString();
    const counters = createUsageCounterFixture(env as unknown as ApiEnv['Bindings'], {
      [user.id]: {
        ownerUserId: user.id,
        plan: 'free',
        billingPeriodStart,
        projectSlugs: { [project.id]: project.slug },
        totalRequests: 42,
      },
    });
    mockCfApi();
    const rateKey = 'browser-rate:' + project.id;
    expect(await env.ROUTING.get(rateKey)).toBeNull();
    const response = await app.fetch(
      buildDeployRequest(project.id, user.jwt, { version: 6, bindings: { browser: 'BROWSER' } }),
      { ...env, USAGE_COUNTER: counters },
    );
    expect(await response.text()).toContain('"event":"done"');
    expect(await env.ROUTING.get(rateKey)).toBe('1');
    const counter = counters.get(counters.idFromName(user.id));
    expect(await (await counter.fetch(new Request('https://do/state'))).json()).toMatchObject({
      totalRequests: 42,
      billingPeriodStart,
    });
  });

  it('does not upload a browser binding until the account counter confirms project policy', async () => {
    const fetchPolicy = vi.fn(async (req: Request) =>
      new URL(req.url).pathname === '/ensure-project'
        ? new Response(null, { status: 503 })
        : Response.json({}),
    );
    vi.spyOn(env.USAGE_COUNTER, 'get').mockReturnValue({ fetch: fetchPolicy } as never);
    const result = await deploy({ version: 6, bindings: { browser: 'BROWSER' } });
    expect(result.body).toContain('Could not initialize project usage policy');
    expect(result.uploads).toEqual([]);
  });

  it('refuses a project secret that would shadow the Browser Run binding', async () => {
    const result = await deploy(
      { version: 6, bindings: { browser: 'BROWSER' } },
      { secret: 'BROWSER' },
    );

    expect(result.body).toContain('project secrets use binding names: BROWSER');
    expect(result.uploads).toEqual([]);
  });

  it('uploads no browser binding for an app that does not configure one', async () => {
    const result = await deploy({ version: 5, bindings: {} });

    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const bindings of result.uploads) {
      expect(bindings.filter(({ type }) => type === 'browser')).toEqual([]);
      expect(bindings.filter(({ entrypoint }) => entrypoint === 'BrowserRun')).toEqual([]);
    }
  });

  it('refuses a Browser Run binding in a v5 manifest before uploading', async () => {
    const result = await deploy({ version: 5, bindings: { browser: 'BROWSER' } });

    expect(result.status).toBe(400);
    expect(result.body).toContain('version 6');
    expect(result.uploads).toEqual([]);
  });

  it.each([
    ['a malformed binding name', { bindings: { browser: 42 } }, 'bindings.browser'],
    [
      'a binding name used by a var',
      { bindings: { browser: 'BROWSER' }, vars: { BROWSER: 'x' } },
      'unique',
    ],
  ])('rejects %s before uploading', async (_case, fields, error) => {
    const result = await deploy({ version: 6, ...fields });

    expect(result.status).toBe(400);
    expect(result.body).toContain(error);
    expect(result.uploads).toEqual([]);
  });
});

describe('Images binding in managed deployments', () => {
  const withImages = (images: boolean): TestEnv => ({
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
      images,
    }),
  });

  it('binds the app to the proxy Images entrypoint when the operator enables Images', async () => {
    const result = await deploy(
      { version: 9, bindings: { images: 'IMAGES' } },
      { env: withImages(true) },
    );

    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const bindings of result.uploads) {
      expect(bindings.filter(({ type }) => type === 'images')).toEqual([]);
      expect(bindings.filter(({ name }) => name === 'IMAGES')).toEqual([
        {
          type: 'service',
          name: 'IMAGES',
          service: expect.any(String),
          entrypoint: 'Images',
          props: { projectId: result.projectId },
        },
      ]);
    }
  });

  it.each([
    ['an installation without Images', () => withImages(false)],
    ['the hosted platform', () => env],
  ])('refuses an Images binding on %s before uploading', async (_case, target) => {
    const result = await deploy({ version: 9, bindings: { images: 'IMAGES' } }, { env: target() });

    expect(result.status).toBe(501);
    expect(result.body).toContain('does not enable Cloudflare Images');
    expect(result.uploads).toEqual([]);
  });

  it('advertises Images only when the operator enables it', async () => {
    const capabilities = async (target: TestEnv) =>
      (await app.fetch(new Request('https://api.test/capabilities'), target)).json();
    expect(await capabilities(env)).toMatchObject({ images: false });
    expect(await capabilities(withImages(true))).toMatchObject({ images: true });
  });

  it('records a custom binding name for the image endpoint', async () => {
    const result = await deploy(
      { version: 9, bindings: { images: 'PHOTOS' } },
      { env: withImages(true) },
    );

    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const bindings of result.uploads) {
      expect(bindings.find(({ name }) => name === 'PHOTOS')).toMatchObject({
        entrypoint: 'Images',
      });
      expect(bindings.find(({ name }) => name === '__VOID_IMAGES_BINDING')).toMatchObject({
        type: 'plain_text',
        text: 'PHOTOS',
      });
    }
  });
});
