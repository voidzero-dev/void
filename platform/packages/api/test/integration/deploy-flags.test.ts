import { ProxyKeyring } from '@void/platform/platform-key';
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

const FLAGS_MANIFEST = { version: 8, bindings: { flagship: true } };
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
const withFlagsEnabled = () => ({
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
    options.enabled === false ? env : withFlagsEnabled(),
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

describe('managed feature flag deployments', () => {
  it('reports each deploy capability from the installation capabilities', async () => {
    const test = await fixture();
    const capabilities = async (installed: Record<string, boolean>) => {
      const response = await request('/capabilities', test.jwt, 'GET', undefined, {
        ...env,
        PLATFORM_CAPABILITIES: JSON.stringify({ ...BASE_CAPABILITIES, ...installed }),
      });
      const body = await response.json<Record<string, unknown>>();
      return {
        artifacts: body.artifacts,
        flagship: body.flagship,
        images: body.images,
        workersAi: body.workersAi,
      };
    };
    expect(await capabilities({ ai: false, images: true, artifacts: true })).toEqual({
      artifacts: true,
      flagship: false,
      images: true,
      workersAi: false,
    });
    expect(await capabilities({ flagship: true })).toEqual({
      artifacts: false,
      flagship: true,
      images: false,
      workersAi: true,
    });
  });

  it('manifest v8 advertises explicit readiness and rejects unset readiness, missing modules and reserved names', async () => {
    const test = await fixture();
    const provider = mockCfApi();
    const caps = await request('/capabilities', test.jwt, 'GET');
    expect(await caps.json()).toMatchObject({ flagship: false });
    const on = await request('/capabilities', test.jwt, 'GET', undefined, withFlagsEnabled());
    expect(await on.json()).toMatchObject({ flagship: true });
    const oldCapabilities = await request('/capabilities', test.jwt, 'GET', undefined, {
      ...env,
      PLATFORM_CAPABILITIES: JSON.stringify(BASE_CAPABILITIES),
    });
    expect(await oldCapabilities.json()).toMatchObject({ flagship: false });
    const off = await deploy(test, FLAGS_MANIFEST, { enabled: false });
    expect(off.status).toBe(501);
    expect(await off.json()).toMatchObject({
      capability: 'flagship',
      message: 'This Void platform does not enable feature flags.',
    });
    const invalid = [
      { manifest: FLAGS_MANIFEST, worker: '', message: /Worker/ },
      { manifest: { ...FLAGS_MANIFEST, type: 'spa' }, message: /Worker/ },
      { manifest: { ...FLAGS_MANIFEST, static: 'ssg' }, message: /Worker/ },
      {
        manifest: {
          ...FLAGS_MANIFEST,
          durableObjects: {
            bindings: [{ bindingName: 'FLAGS', className: 'App', storage: 'sqlite' }],
          },
        },
        message: /FLAGS/,
      },
      {
        manifest: { ...FLAGS_MANIFEST, websocket: { routes: [], classes: ['FLAGS'] } },
        message: /FLAGS/,
      },
      {
        manifest: { ...FLAGS_MANIFEST, bindings: { flagship: { app_id: APP_ID } } },
        message: /flagship/,
      },
      { manifest: { ...FLAGS_MANIFEST, bindings: { flagship: false } }, message: /flagship/ },
      {
        manifest: { ...FLAGS_MANIFEST, bindings: { flagship: true, kv: ['FLAGS'] } },
        message: /FLAGS/,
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
    'a v%i deployment ignores the extra field and keeps bindings',
    async (version) => {
      const test = await fixture();
      const provider = mockCfApi();
      const res = await deploy(
        test,
        {
          version,
          bindings: { flagship: { app_id: APP_ID }, kv: ['FLAGS'] },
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
          vars: { FLAGS: 'authored' },
        },
        { enabled: false, worker: 'export default {}' },
      );
      expect(await second.text()).toContain('"event":"done"');
      expect((await uploadedBindings(provider)).at(-1)).toContainEqual({
        name: 'FLAGS',
        type: 'plain_text',
        text: 'authored',
      });
    },
  );

  it('manifest v8 rejects a stored FLAGS secret before provisioning', async () => {
    const test = await fixture();
    await createTestProjectSecret(env.db, env, test.project.id, 'FLAGS', 'stored');
    const provider = mockCfApi();
    const res = await deploy(test, FLAGS_MANIFEST);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Project secrets use binding names: FLAGS');
    expect(provider).not.toHaveBeenCalled();
  });

  it('a deployment adopts a Flagship app after an ambiguous create and saves the ID before upload', async () => {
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
    const first = await deploy(test, FLAGS_MANIFEST);
    expect(await first.text()).toContain('lost create response');
    expect(await getProjectResources(env.db, test.project.id)).toEqual([]);
    for (const n of [1, 2]) {
      const next = await deploy(test, FLAGS_MANIFEST, {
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

  it('a v9 deployment with Images keeps its feature flags', async () => {
    const test = await fixture();
    const provider = mockFlagship(async (url, init) =>
      (init?.method ?? 'GET') === 'GET'
        ? Response.json({ success: true, result: [], result_info: { cursor: null } })
        : cfSuccess({ id: APP_ID, name: test.project.id.replaceAll('_', '-') + '-flags' }),
    );
    const response = await request(
      `/projects/${test.project.id}/deploy`,
      test.jwt,
      'POST',
      {
        manifest: {
          assetManifestVersion: 2,
          version: 9,
          bindings: { flagship: true, images: 'IMAGES' },
        },
        assetManifest: {},
        workerFiles: {
          'index.js': btoa('export default { fetch() { return new Response("ok"); } }'),
        },
      },
      {
        ...env,
        PLATFORM_CAPABILITIES: JSON.stringify({
          ...BASE_CAPABILITIES,
          flagship: true,
          images: true,
        }),
      },
    );
    expect(await response.text()).toContain('"event":"done"');
    const uploads = await uploadedBindings(provider);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toContainEqual({ type: 'flagship', name: 'FLAGS', app_id: APP_ID });
    expect(uploads[0]).toContainEqual(
      expect.objectContaining({ type: 'service', name: 'IMAGES', entrypoint: 'Images' }),
    );
  });
});

it('rejects duplicate Flagship app names across pages', async () => {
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
  const response = await deploy(test, FLAGS_MANIFEST);
  expect(await response.text()).toContain('Multiple Flagship apps');
  expect(await getProjectResources(env.db, test.project.id)).toEqual([]);
  expect(
    provider.mock.calls.filter(([url]) => String(url).includes('/flagship/apps')),
  ).toHaveLength(2);
  expect(provider.mock.calls.some(([, init]) => init?.body instanceof FormData)).toBe(false);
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

it('the flag resource resolver distinguishes no app from unknown or unauthorized bindings', async () => {
  const { project } = await fixture();
  const { project: other } = await fixture();
  const auth = await deriveProxyInternalAuth(
    ProxyKeyring.fromRoot(env.JWT_SECRET),
    'resolve-resource',
    project.id,
  );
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

describe('flag names and write authorization', () => {
  it('refuses to update a provisioned flag when feature flags are disabled', async () => {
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
    'a deployment using flags reserves the FLAGS secret before contacting the provider, provider refusal %s',
    async (refuses) => {
      const test = await fixture();
      const active = await createTestDeployment(env.db, test.project.id, 'live');
      await updateDeploymentManifest(env.db, active.id, JSON.stringify(FLAGS_MANIFEST), null, null);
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

  it('setting a flag with configure access reports a missing app before contacting the provider', async () => {
    const test = await fixture();
    const provider = mockCfApi();
    const path = `/projects/${test.project.id}/flags/probe`;
    const outsider = await createTestUser(env.db);
    const denied = await request(path, outsider.jwt, 'PUT', { value: true }, withFlagsEnabled());
    expect(denied.status).toBe(403);
    const missing = await request(path, test.jwt, 'PUT', { value: true }, withFlagsEnabled());
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('Deploy a Worker that imports void/flags');
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([
    ['no body', 'probe', undefined],
    ['a non-object body', 'probe', ['value', true]],
    ['a missing value', 'probe', {}],
    ['a null value', 'probe', { value: null }],
    ['an invalid key', 'bad.key', { value: true }],
  ])('refuses %s as invalid_flag before contacting the provider', async (_, key, body) => {
    const { project, jwt } = await fixture();
    await createResource(env.db, project.id, 'flagship', APP_ID, 'FLAGS');
    const provider = mockCfApi();
    const response = await request(
      `/projects/${project.id}/flags/${key}`,
      jwt,
      'PUT',
      body,
      withFlagsEnabled(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_flag',
      message: 'A valid flag key and flag value are required.',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  it('setting a flag updates only the stored project app after the deployment fence clears', async () => {
    const { project, jwt } = await fixture();
    await createResource(env.db, project.id, 'flagship', APP_ID, 'FLAGS');
    const pending = await createTestDeployment(env.db, project.id, 'pending');
    const path = '/projects/' + project.id + '/flags/probe';
    const provider = mockFlagship((url, init) => {
      expect(url).toContain('/flagship/apps/' + APP_ID + '/flags');
      if ((init?.method ?? 'GET') === 'GET') {
        return cfError('Flag not found', 404);
      }
      expect(init?.method).toBe('POST');
      const body = JSON.parse(String(init?.body));
      return cfSuccess({ ...body, type: 'boolean' });
    });

    const blocked = await request(path, jwt, 'PUT', { value: true }, withFlagsEnabled());
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ deployment: pending.id });
    expect(provider).not.toHaveBeenCalled();

    await updateDeploymentStatus(env.db, pending.id, 'failed');
    expect((await request(path, jwt, 'PUT', { value: null }, withFlagsEnabled())).status).toBe(400);
    expect(provider).not.toHaveBeenCalled();
    const success = await request(
      path,
      jwt,
      'PUT',
      { value: true, appId: 'ignored-app' },
      withFlagsEnabled(),
    );
    expect(success.status).toBe(200);
    expect(await success.json()).toEqual({ ok: true, key: 'probe', value: true });
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it('sets an object default through the managed project API', async () => {
    const { project, jwt } = await fixture();
    await createResource(env.db, project.id, 'flagship', APP_ID, 'FLAGS');
    const value = { columns: 3, tags: ['new', null] };
    const provider = mockFlagship((_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return cfError('Flag not found', 404);
      }
      expect(init?.method).toBe('POST');
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        key: 'layout',
        enabled: true,
        rules: [],
        default_variation: 'v1',
        variations: { v1: value },
      });
      return cfSuccess({ ...body, type: 'json' });
    });
    const response = await request(
      '/projects/' + project.id + '/flags/layout',
      jwt,
      'PUT',
      { value },
      withFlagsEnabled(),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, key: 'layout', value });
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it('requires explicit replacement to add a variation through the managed API', async () => {
    const { project, jwt } = await fixture();
    await createResource(env.db, project.id, 'flagship', APP_ID, 'FLAGS');
    const path = `/projects/${project.id}/flags/theme`;
    const definition = {
      key: 'theme',
      type: 'string',
      enabled: false,
      rules: [],
      default_variation: 'light',
      variations: { light: 'light' },
    };
    const provider = mockFlagship((_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return cfSuccess(definition);
      }
      expect(init?.method).toBe('PUT');
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ enabled: false, variations: { light: 'light', v1: 'dark' } });
      return cfSuccess({ ...body, type: 'string' });
    });
    const set = (body: Record<string, unknown>) =>
      request(path, jwt, 'PUT', body, withFlagsEnabled());
    expect((await set({ value: 'dark', replaceDefinition: 'false' })).status).toBe(400);
    expect(provider).not.toHaveBeenCalled();
    const conflict = await set({ value: 'dark' });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain('--replace-definition');
    expect(provider).toHaveBeenCalledTimes(1);
    expect((await set({ value: 'dark', replaceDefinition: true })).status).toBe(200);
    expect(provider).toHaveBeenCalledTimes(3);
  });

  it('updating an existing flag preserves its targeting rules and metadata', async () => {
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
      withFlagsEnabled(),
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
