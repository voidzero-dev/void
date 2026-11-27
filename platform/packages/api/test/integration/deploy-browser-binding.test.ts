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
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createTestUser,
  createTestProject,
  mockCfApi,
  type TestEnv,
} from './helpers.ts';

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

function buildDeployRequest(projectId: string, jwt: string, manifest: object): Request {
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

type UploadedBinding = { type: string; name: string };

/** Deploys the manifest and returns the bindings of each application Worker upload. */
async function deploy(manifest: object): Promise<{
  status: number;
  body: string;
  uploads: Array<Array<UploadedBinding>>;
}> {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'browser-app');
  const fetchMock = mockCfApi();
  const res = await app.fetch(buildDeployRequest(project.id, user.jwt, manifest), env);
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
  return { status: res.status, body, uploads };
}

// Browser Run requires manifest v6, so platforms that support only v3–v5 refuse the app.
describe('Browser Run binding in managed deployments', () => {
  it('uploads the configured binding to the application Worker', async () => {
    const result = await deploy({ version: 6, bindings: { browser: 'BROWSER' } });

    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const bindings of result.uploads) {
      expect(bindings.filter(({ type }) => type === 'browser')).toEqual([
        { type: 'browser', name: 'BROWSER' },
      ]);
    }
  });

  it('uploads no browser binding for an app that does not configure one', async () => {
    const result = await deploy({ version: 5, bindings: {} });

    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const bindings of result.uploads) {
      expect(bindings.filter(({ type }) => type === 'browser')).toEqual([]);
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
