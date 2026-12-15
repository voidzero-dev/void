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
import app from '../../src/index.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

type Bindings = TestEnv &
  Partial<
    Record<
      'WORKLOAD_IDENTITY_ISSUER' | 'WORKLOAD_IDENTITY_KEYS_JSON' | 'WORKLOAD_IDENTITY_ACTIVE_KID',
      string
    >
  >;
type UploadedBinding = Readonly<{
  type: string;
  name: string;
  service?: string;
  entrypoint?: string;
  props?: Record<string, string>;
  text?: string;
}>;

const issuer = 'https://api.example.com/oidc';
let env: TestEnv;
let keysJson: string;

beforeAll(async () => {
  env = await setupEnv();
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ['sign', 'verify'],
  );
  keysJson = JSON.stringify({ k1: await crypto.subtle.exportKey('jwk', pair.privateKey) });
});
afterAll(teardownEnv);
beforeEach(() => clearTables(env.db));
afterEach(() => vi.restoreAllMocks());

/** Deploys a minimal app and returns the bindings of each application Worker upload. */
async function deploy(bindings: Bindings) {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id);
  const fetchMock = mockCfApi();
  const worker = "export default { fetch() { return new Response('ok'); } }";
  const response = await app.fetch(
    new Request(`http://localhost/projects/${project.id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: { assetManifestVersion: 2, version: 5, bindings: {} },
        assetManifest: {},
        source: null,
        commit: null,
        repositoryUrl: null,
        commitUrl: null,
        gitRef: null,
        preflight: null,
        workerFiles: { 'index.js': btoa(worker) },
      }),
    }),
    bindings,
  );
  const body = await response.text();
  const uploads: Array<ReadonlyArray<UploadedBinding>> = [];
  for (const [url, init] of fetchMock.mock.calls) {
    const request = init as RequestInit | undefined;
    if (
      !String(url).includes('/workers/dispatch/') ||
      request?.method !== 'PUT' ||
      !(request.body instanceof FormData)
    ) {
      continue;
    }
    const metadata = JSON.parse(await (request.body.get('metadata') as Blob).text()) as {
      bindings?: Array<UploadedBinding>;
    };
    uploads.push(metadata.bindings ?? []);
  }
  return { status: response.status, body, projectId: project.id, uploads };
}

describe('workload identity bindings in managed deployments', () => {
  it('binds the proxy entrypoint with the project in its props', async () => {
    const result = await deploy({
      ...env,
      WORKLOAD_IDENTITY_ISSUER: issuer,
      WORKLOAD_IDENTITY_KEYS_JSON: keysJson,
      WORKLOAD_IDENTITY_ACTIVE_KID: 'k1',
    });
    expect(result.status, result.body).toBe(200);
    expect(result.uploads).not.toHaveLength(0);
    for (const bindings of result.uploads) {
      expect(bindings.filter(({ name }) => name.startsWith('__VOID_IDENTITY'))).toEqual([
        {
          type: 'service',
          name: '__VOID_IDENTITY',
          service: expect.any(String),
          entrypoint: 'WorkloadIdentity',
          props: { projectId: result.projectId },
        },
        { type: 'plain_text', name: '__VOID_IDENTITY_ISSUER', text: issuer },
      ]);
      expect(JSON.stringify(bindings)).not.toContain(keysJson);
    }
  });

  it('uploads no identity bindings while the feature is off or misconfigured', async () => {
    for (const bindings of [
      env,
      { ...env, WORKLOAD_IDENTITY_ISSUER: issuer },
      {
        ...env,
        WORKLOAD_IDENTITY_ISSUER: issuer,
        WORKLOAD_IDENTITY_KEYS_JSON: keysJson,
        WORKLOAD_IDENTITY_ACTIVE_KID: 'missing',
      },
    ]) {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const result = await deploy(bindings);
      expect(result.status, result.body).toBe(200);
      expect(result.uploads).not.toHaveLength(0);
      for (const uploaded of result.uploads) {
        expect(uploaded.filter(({ name }) => name.startsWith('__VOID_IDENTITY'))).toEqual([]);
      }
      vi.restoreAllMocks();
    }
  });
});
