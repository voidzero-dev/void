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
import {
  createResource,
  getProject,
  getProjectSecrets,
  getProjectResources,
  updateDeploymentManifest,
  updateDeploymentStatus,
} from '../../src/db.ts';
// oxlint-disable-next-line import/no-namespace -- The teardown race test spies on the snapshot read.
import * as dbQueries from '../../src/db.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { getLegacyProjectWorkerName, getProjectDeploymentWorkerName } from '../../src/naming.ts';
import { reconcileProjectCleanupJobs } from '../../src/provisioning/cleanup.ts';
import { deriveProxyInternalAuth, PROXY_INTERNAL_AUTH_HEADER } from '../../src/proxy-token.ts';
import { projectCleanupJobs } from '../../src/schema.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestProjectSecret,
  createTestUser,
  mockCfApi,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const FLAGSHIP = { version: 8, bindings: { flagship: true } };
const APP_ID = '12345678-1234-4123-8123-123456789abc';
const BASE_CAPABILITIES = {
  ai: true,
  customDomains: true,
  email: true,
  githubActions: true,
  githubOAuth: true,
  googleOAuth: true,
  managedBuilds: true,
  sandbox: true,
};
let env: TestEnv;
const withFlagship = () => ({
  ...env,
  PLATFORM_CAPABILITIES: JSON.stringify({ ...BASE_CAPABILITIES, flagship: true }),
});

beforeAll(async () => {
  env = await setupEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await teardownEnv();
});

async function fixture() {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id);
  return { project, jwt: user.jwt };
}

function request(
  path: string,
  jwt: string,
  method: string,
  body?: unknown,
  bindings: TestEnv = env,
) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    bindings,
  );
}

function deploy(
  { project, jwt }: Awaited<ReturnType<typeof fixture>>,
  manifest: Record<string, unknown>,
  options: { enabled?: boolean; worker?: string } = {},
) {
  return request(
    `/projects/${project.id}/deploy`,
    jwt,
    'POST',
    {
      manifest: { assetManifestVersion: 2, ...manifest },
      assetManifest: {},
      workerFiles:
        options.worker === ''
          ? {}
          : {
              'index.js': btoa(
                options.worker ?? 'export default { fetch() { return new Response("ok"); } }',
              ),
            },
    },
    options.enabled === false ? env : withFlagship(),
  );
}

function mockFlagship(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  overrides?: Parameters<typeof mockCfApi>[0],
) {
  const fetchMock = mockCfApi(overrides);
  const base = fetchMock.getMockImplementation() as typeof fetch;
  return fetchMock.mockImplementation((input, init) =>
    String(input).includes('/flagship/apps') ? handler(String(input), init) : base(input, init),
  );
}

async function uploadedBindings(provider: ReturnType<typeof mockCfApi>) {
  const uploads: Array<ReadonlyArray<{ type: string; name: string }>> = [];
  for (const [, init] of provider.mock.calls) {
    const body = (init as RequestInit | undefined)?.body;
    const metadata = body instanceof FormData ? body.get('metadata') : null;
    if (metadata instanceof Blob) {
      const parsed = JSON.parse(await metadata.text()) as {
        bindings: Array<{ type: string; name: string }>;
      };
      uploads.push(parsed.bindings);
    }
  }
  return uploads;
}

describe('Flagship managed deploys', () => {
  it('Flagship v8 advertises explicit readiness and rejects unset readiness, missing modules and reserved names', async () => {
    const test = await fixture();
    const provider = mockCfApi();
    const caps = await request('/capabilities', test.jwt, 'GET');
    expect(await caps.json()).toMatchObject({ flagship: false });
    const on = await request('/capabilities', test.jwt, 'GET', undefined, withFlagship());
    expect(await on.json()).toMatchObject({ flagship: true });
    const oldCapabilities = await request('/capabilities', test.jwt, 'GET', undefined, {
      ...env,
      PLATFORM_CAPABILITIES: JSON.stringify(BASE_CAPABILITIES),
    });
    expect(await oldCapabilities.json()).toMatchObject({ flagship: false });
    const off = await deploy(test, FLAGSHIP, { enabled: false });
    expect(off.status).toBe(501);
    expect(await off.json()).toMatchObject({ capability: 'flagship' });
    const invalid = [
      { manifest: FLAGSHIP, worker: '', message: /Worker/ },
      { manifest: { ...FLAGSHIP, type: 'spa' }, message: /Worker/ },
      { manifest: { ...FLAGSHIP, static: 'ssg' }, message: /Worker/ },
      {
        manifest: {
          ...FLAGSHIP,
          durableObjects: {
            bindings: [{ bindingName: 'FLAGS', className: 'App', storage: 'sqlite' }],
          },
        },
        message: /FLAGS/,
      },
      {
        manifest: { ...FLAGSHIP, websocket: { routes: [], classes: ['FLAGS'] } },
        message: /FLAGS/,
      },
      {
        manifest: { ...FLAGSHIP, bindings: { flagship: { app_id: APP_ID } } },
        message: /flagship/,
      },
      { manifest: { ...FLAGSHIP, bindings: { flagship: false } }, message: /flagship/ },
      { manifest: { ...FLAGSHIP, bindings: { flagship: true, kv: ['FLAGS'] } }, message: /FLAGS/ },
      {
        manifest: { ...FLAGSHIP, vars: { __VOID_FLAGS_FALLBACK: '1' } },
        message: /__VOID_FLAGS_FALLBACK/,
      },
    ];
    for (const { manifest, worker, message } of invalid) {
      const response = await deploy(test, manifest, { worker });
      expect(response.status).toBe(400);
      expect(await response.text()).toMatch(message);
    }
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([3, 4, 5, 6, 7])(
    'Flagship legacy v%i deploy ignores the extra field and keeps bindings',
    async (version) => {
      const test = await fixture();
      const provider = mockCfApi();
      const res = await deploy(
        test,
        {
          version,
          bindings: { flagship: { app_id: APP_ID }, kv: ['FLAGS'] },
          vars: { __VOID_FLAGS_FALLBACK: 'authored' },
        },
        { enabled: false },
      );
      expect(await res.text()).toContain('"event":"done"');
      expect(provider.state.recordedCalls.some(({ url }) => url.includes('/flagship/'))).toBe(
        false,
      );
      expect(await getProjectResources(env.db, test.project.id)).toEqual([
        expect.objectContaining({ type: 'kv', binding_name: 'FLAGS' }),
      ]);
      const second = await deploy(
        test,
        {
          version,
          bindings: { flagship: true },
          vars: { FLAGS: 'authored', __VOID_FLAGS_FALLBACK: 'authored' },
        },
        { enabled: false, worker: 'export default {}' },
      );
      expect(await second.text()).toContain('"event":"done"');
      expect((await uploadedBindings(provider)).at(-1)).toEqual(
        expect.arrayContaining([
          { name: 'FLAGS', type: 'plain_text', text: 'authored' },
          { name: '__VOID_FLAGS_FALLBACK', type: 'plain_text', text: 'authored' },
        ]),
      );
    },
  );

  it('Flagship v8 rejects a stored FLAGS secret before provisioning', async () => {
    const test = await fixture();
    await createTestProjectSecret(env.db, env, test.project.id, 'FLAGS', 'stored');
    const provider = mockCfApi();
    const res = await deploy(test, FLAGSHIP);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('project secrets use binding names: FLAGS');
    expect(provider).not.toHaveBeenCalled();
  });

  it('Flagship v8 adopts an app after an ambiguous create and saves the ID before upload', async () => {
    const test = await fixture();
    let created: { id: string; name: string } | undefined;
    const provider = mockFlagship(
      async (url, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          if (new URL(url).searchParams.get('cursor') === 'next+/=') {
            return cfSuccess([created]);
          }
          return Response.json({
            success: true,
            result: [{ id: 'other-project', name: 'other-project-flags' }],
            result_info: { cursor: created ? 'next+/=' : null },
          });
        }
        expect(init?.method).toBe('POST');
        expect(created).toBeUndefined();
        created = { id: APP_ID, ...JSON.parse(String(init?.body)) };
        expect(created?.name).toBe(test.project.id.replaceAll('_', '-') + '-flags');
        throw new Error('lost create response');
      },
      {
        uploadWorker: async () => {
          const rows = await getProjectResources(env.db, test.project.id);
          expect(rows).toContainEqual(expect.objectContaining({ type: 'flagship', cf_id: APP_ID }));
          return cfSuccess({});
        },
      },
    );
    const first = await deploy(test, FLAGSHIP);
    expect(await first.text()).toContain('lost create response');
    expect(await getProjectResources(env.db, test.project.id)).toEqual([]);
    for (const n of [1, 2]) {
      const next = await deploy(test, FLAGSHIP, {
        worker: `export default { fetch() { return new Response("${n}"); } }`,
      });
      expect(await next.text()).toContain('"event":"done"');
      expect(await getProjectResources(env.db, test.project.id)).toEqual([
        expect.objectContaining({ type: 'flagship', binding_name: 'FLAGS', cf_id: APP_ID }),
      ]);
    }
    const operations = provider.mock.calls.filter(([url]) => String(url).includes('/flagship/'));
    expect(
      operations.map(([, init]) => (init as RequestInit | undefined)?.method ?? 'GET'),
    ).toEqual(['GET', 'POST', 'GET', 'GET']);
    const uploads = await uploadedBindings(provider);
    expect(uploads).toHaveLength(2);
    for (const bindings of uploads) {
      expect(bindings).toContainEqual({ type: 'flagship', name: 'FLAGS', app_id: APP_ID });
    }
  });
});

it('Flagship stops on duplicate exact app names across pages', async () => {
  const test = await fixture();
  const name = test.project.id.replaceAll('_', '-') + '-flags';
  const provider = mockFlagship((url) =>
    new URL(url).searchParams.has('cursor')
      ? cfSuccess([{ id: 'duplicate', name }])
      : Response.json({
          success: true,
          result: [{ id: APP_ID, name }],
          result_info: { cursor: 'next' },
        }),
  );
  const response = await deploy(test, FLAGSHIP);
  expect(await response.text()).toContain('Multiple Flagship apps');
  expect(await getProjectResources(env.db, test.project.id)).toEqual([]);
  expect(
    provider.mock.calls.filter(([url]) => String(url).includes('/flagship/apps')),
  ).toHaveLength(2);
  expect(provider.mock.calls.some(([, init]) => init?.body instanceof FormData)).toBe(false);
});

it('Flagship comparison checks KV lost create and retries the same title before lookup', async () => {
  const test = await fixture();
  const calls: Array<string> = [];
  const manifest = { version: 7, bindings: { kv: ['CACHE'] } };
  const title = test.project.id.replaceAll('_', '-') + '-cache';
  const provider = mockCfApi({
    createKV: (_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({ title });
      calls.push('POST ' + title);
      if (calls.length === 1) {
        throw new Error('lost KV create response');
      }
      return cfError('A namespace with that title already exists');
    },
  });
  const base = provider.getMockImplementation() as typeof fetch;
  provider.mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/storage/kv/namespaces') && !init?.method) {
      expect(url.searchParams.get('title')).toBe(title);
      calls.push('GET ' + title);
      return Promise.resolve(cfSuccess([{ title, id: 'kv-recovered' }]));
    }
    return base(input, init);
  });
  expect(await (await deploy(test, manifest)).text()).toContain('lost KV create response');
  expect(calls).toEqual(['POST ' + title]);
  expect(await getProjectResources(env.db, test.project.id)).toEqual([]);
  expect(await (await deploy(test, manifest)).text()).toContain('"event":"done"');
  expect(calls).toEqual(['POST ' + title, 'POST ' + title, 'GET ' + title]);
  expect(await getProjectResources(env.db, test.project.id)).toContainEqual(
    expect.objectContaining({ type: 'kv', cf_id: 'kv-recovered' }),
  );
});

it.each([false, true])(
  'Flagship cleanup retries a referenced app and completes on 404, late row %s',
  async (late) => {
    const test = await fixture();
    const { project, jwt } = test;
    const retained = await createTestDeployment(env.db, project.id);
    await createTestDeployment(env.db, project.id);
    await createResource(env.db, project.id, 'flagship', APP_ID, 'FLAGS');
    if (late) {
      vi.spyOn(dbQueries, 'getProjectResources').mockResolvedValue([]);
    }
    const legacy = getLegacyProjectWorkerName(project.slug);
    const old = getProjectDeploymentWorkerName(project.slug, retained.id);
    let legacyBlocked = true;
    let workerBlocked = true;
    let appDeletes = 0;
    const provider = mockFlagship(
      (url, init) => {
        expect(url.endsWith('/flagship/apps/' + APP_ID)).toBe(true);
        expect(init?.method).toBe('DELETE');
        appDeletes++;
        return workerBlocked ? cfError('Worker references the app', 409) : cfError('Gone', 404);
      },
      {
        deleteWorker: (url) =>
          (legacyBlocked && url.endsWith('/' + legacy)) ||
          (workerBlocked && url.endsWith('/' + old))
            ? cfError('temporarily unavailable', 500)
            : cfSuccess({}),
      },
    );
    const path = '/projects/' + project.id;
    expect((await request(path, jwt, 'DELETE')).status).toBe(500);
    expect((await getProject(env.db, project.id))?.status).toBe('deleting');
    expect(appDeletes).toBe(0);
    legacyBlocked = false;
    provider.mockClear();
    expect((await request(path, jwt, 'DELETE')).status).toBe(200);
    const urls = provider.mock.calls
      .filter(([, init]) => init?.method === 'DELETE')
      .map(([url]) => String(url));
    const appIndex = urls.findIndex((url) => url.includes('/flagship/apps/'));
    expect(appIndex).toBeGreaterThan(1);
    expect(urls.slice(0, appIndex).some((url) => url.endsWith('/' + old))).toBe(true);
    expect(await getProject(env.db, project.id)).toBeNull();
    expect(appDeletes).toBe(1);

    const jobs = async () =>
      env.db.select().from(projectCleanupJobs).where(eq(projectCleanupJobs.project_id, project.id));
    expect((await jobs()).map(({ kind }) => kind).sort()).toEqual(['cf-resource', 'worker']);
    const retry = () => reconcileProjectCleanupJobs(env.db, env as unknown as ApiEnv['Bindings']);
    await env.db
      .update(projectCleanupJobs)
      .set({ next_attempt_at: '2100-01-01T00:00:00Z' })
      .where(eq(projectCleanupJobs.kind, 'worker'));
    await retry();
    expect(appDeletes).toBe(2);
    expect((await jobs()).find((job) => job.kind === 'cf-resource')?.last_error).toContain(
      'Worker references the app',
    );

    workerBlocked = false;
    await env.db
      .update(projectCleanupJobs)
      .set({ next_attempt_at: '2000-01-01T00:00:00Z' })
      .where(eq(projectCleanupJobs.kind, 'worker'));
    await retry();
    expect((await jobs()).map(({ kind }) => kind)).toEqual(['cf-resource']);
    await env.db
      .update(projectCleanupJobs)
      .set({ next_attempt_at: '2000-01-01T00:00:00Z' })
      .where(eq(projectCleanupJobs.kind, 'cf-resource'));
    await retry();
    expect(appDeletes).toBe(3);
    expect(await jobs()).toEqual([]);
  },
);

it('Flagship resolver alone distinguishes no app from unknown or unauthorized bindings', async () => {
  const { project } = await fixture();
  const { project: other } = await fixture();
  const auth = await deriveProxyInternalAuth(env.JWT_SECRET, 'resolve-resource', project.id);
  const resolve = (type: string, binding: string, projectId = project.id) =>
    app.fetch(
      new Request('http://localhost/internal/resolve-resource/' + projectId, {
        method: 'POST',
        headers: { [PROXY_INTERNAL_AUTH_HEADER]: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, binding }),
      }),
      env,
    );

  expect((await resolve('flagship', 'FLAGS')).status).toBe(204);
  expect((await resolve('kv', 'FLAGS')).status).toBe(404);
  expect((await resolve('flagship', 'other')).status).toBe(400);
  expect((await resolve('flagship', 'FLAGS', other.id)).status).toBe(403);
  await createResource(env.db, project.id, 'flagship', APP_ID, 'FLAGS');
  await createTestDeployment(env.db, project.id);
  const result = await resolve('flagship', 'FLAGS');
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ cf_id: APP_ID });
});

describe('Flagship name and write authorization', () => {
  it('refuses to update a provisioned flag when Flagship is disabled', async () => {
    const { project, jwt } = await fixture();
    await createResource(env.db, project.id, 'flagship', APP_ID, 'FLAGS');
    const provider = mockCfApi();
    const response = await request(`/projects/${project.id}/flags/probe`, jwt, 'PUT', {
      value: true,
    });
    expect(response.status).toBe(501);
    expect(await response.json()).toMatchObject({ capability: 'flagship' });
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'Flagship active deployment blocks FLAGS secret before storage and provider, provider refusal %s',
    async (refuses) => {
      const test = await fixture();
      const active = await createTestDeployment(env.db, test.project.id, 'live');
      await updateDeploymentManifest(env.db, active.id, JSON.stringify(FLAGSHIP), null, null);
      const provider = mockCfApi({
        setWorkerSecret: () => (refuses ? cfError('binding exists', 400) : cfSuccess({})),
      });
      const path = `/projects/${test.project.id}/secrets/FLAGS`;
      const res = await request(path, test.jwt, 'PUT', { value: 'fixture' });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('FLAGS');
      expect(await getProjectSecrets(env.db, test.project.id)).toEqual([]);
      expect(provider).not.toHaveBeenCalled();
      await updateDeploymentManifest(
        env.db,
        active.id,
        JSON.stringify({ version: 7, bindings: { flagship: true } }),
        null,
        null,
      );
      const flagless = await request(path, test.jwt, 'PUT', { value: 'fixture' });
      expect(flagless.status).toBe(refuses ? 502 : 200);
      expect(await getProjectSecrets(env.db, test.project.id)).toHaveLength(1);
    },
  );

  it('Flagship set with configure access returns a missing-app response before provider work', async () => {
    const test = await fixture();
    const provider = mockCfApi();
    const path = `/projects/${test.project.id}/flags/probe`;
    const outsider = await createTestUser(env.db);
    const denied = await request(path, outsider.jwt, 'PUT', { value: true }, withFlagship());
    expect(denied.status).toBe(403);
    const missing = await request(path, test.jwt, 'PUT', { value: true }, withFlagship());
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('provision the app');
    expect(provider).not.toHaveBeenCalled();
  });

  it('Flagship set writes only the stored project app after the deployment fence clears', async () => {
    const { project, jwt } = await fixture();
    await createResource(env.db, project.id, 'flagship', APP_ID, 'FLAGS');
    const pending = await createTestDeployment(env.db, project.id, 'pending');
    const path = '/projects/' + project.id + '/flags/probe';
    const provider = mockFlagship((url, init) => {
      expect(url).toContain('/flagship/apps/' + APP_ID + '/flags');
      if (!init?.method) {
        return cfError('Flag not found', 404);
      }
      expect(init.method).toBe('POST');
      const body = JSON.parse(String(init.body));
      expect(body).toEqual({
        key: 'probe',
        enabled: true,
        rules: [],
        variations: { on: true, off: false },
        default_variation: 'on',
      });
      return cfSuccess({ ...body, type: 'boolean' });
    });

    const blocked = await request(path, jwt, 'PUT', { value: true }, withFlagship());
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ deployment: pending.id });
    expect(provider).not.toHaveBeenCalled();

    await updateDeploymentStatus(env.db, pending.id, 'failed');
    expect((await request(path, jwt, 'PUT', { value: 'true' }, withFlagship())).status).toBe(400);
    expect(provider).not.toHaveBeenCalled();
    const success = await request(
      path,
      jwt,
      'PUT',
      { value: true, appId: 'ignored-app' },
      withFlagship(),
    );
    expect(success.status).toBe(200);
    expect(await success.json()).toEqual({ ok: true, key: 'probe', value: true });
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it('Flagship writes an existing flag with its targeting rules and metadata intact', async () => {
    const { project, jwt } = await fixture();
    await createResource(env.db, project.id, 'flagship', APP_ID, 'FLAGS');
    const definition = {
      key: 'probe',
      enabled: true,
      rules: [{ priority: 1, conditions: [], serve_variation: 'off' }],
      variations: { on: true, off: false },
      default_variation: 'off',
      metadata: { owner: 'test' },
    };
    // An operator edits the flag in Cloudflare after the platform reads it.
    let live = { ...definition, enabled: false, rules: [], metadata: { owner: 'new-owner' } };
    const provider = mockFlagship((url, init) => {
      expect(url).toBe(
        `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/flagship/apps/${APP_ID}/flags/probe`,
      );
      if ((init?.method ?? 'GET') === 'GET') {
        return cfSuccess({ ...definition, type: 'boolean' });
      }
      if (init?.method !== 'PATCH' && init?.method !== 'PUT') {
        return cfError('Method not allowed', 405);
      }
      live = { ...live, ...JSON.parse(String(init.body)) };
      return cfSuccess({ ...live, type: 'boolean' });
    });

    const response = await request(
      '/projects/' + project.id + '/flags/probe',
      jwt,
      'PUT',
      { value: true },
      withFlagship(),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, key: 'probe', value: true });
    expect(provider).toHaveBeenCalledTimes(2);
    expect(live).toEqual({
      ...definition,
      default_variation: 'on',
      enabled: false,
      rules: [],
      metadata: { owner: 'new-owner' },
    });
  });
});
