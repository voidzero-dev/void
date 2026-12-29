import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import app from '../../src/index.ts';
import type { Project } from '../../src/types.ts';
import {
  clearTables,
  createTestProject,
  createTestProjectSecret,
  createTestUser,
  mockCfApi,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let user: Awaited<ReturnType<typeof createTestUser>>;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
  user = await createTestUser(env.db);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const limiter = { name: 'LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } };

type UploadedLimiter = { type: string; name: string; namespace_id: string };

/** Deploys a manifest and returns the rate limiters in each application Worker upload. */
async function deploy(project: Pick<Project, 'id'>, manifest: Record<string, unknown>) {
  const fetchMock = mockCfApi();
  const res = await app.fetch(
    new Request(`http://localhost/projects/${project.id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: { version: 13, assetManifestVersion: 2, ...manifest },
        assetManifest: {},
        source: null,
        commit: null,
        repositoryUrl: null,
        commitUrl: null,
        gitRef: null,
        preflight: null,
        workerFiles: { 'index.js': btoa("export default { fetch: () => new Response('ok') }") },
      }),
    }),
    env,
  );
  const body = await res.text();
  const uploads: Array<Array<UploadedLimiter>> = [];
  for (const [url, init] of fetchMock.mock.calls) {
    const request = init as RequestInit | undefined;
    if (
      String(url).includes('/workers/dispatch/') &&
      request?.method === 'PUT' &&
      request.body instanceof FormData
    ) {
      const metadata = JSON.parse(await (request.body.get('metadata') as Blob).text()) as {
        bindings: Array<UploadedLimiter>;
      };
      uploads.push(metadata.bindings.filter(({ type }) => type === 'ratelimit'));
    }
  }
  return { status: res.status, body, uploads };
}

async function deployedLimiters(project: Pick<Project, 'id'>, rateLimits: ReadonlyArray<unknown>) {
  const { status, body, uploads } = await deploy(project, { bindings: { rateLimits } });
  expect(status, body).toBe(200);
  expect(uploads).not.toHaveLength(0);
  return uploads.at(-1)!;
}

it('gives each project its own ID, and keeps it across deploys', async () => {
  const notes = await createTestProject(env.db, user.id, 'notes-app');
  const docs = await createTestProject(env.db, user.id, 'docs-app');
  const [first] = await deployedLimiters(notes, [limiter]);
  expect(first).toEqual({
    ...limiter,
    type: 'ratelimit',
    namespace_id: expect.stringMatching(/^\d+$/),
  });
  expect(first?.namespace_id).not.toBe('1001');
  const [again] = await deployedLimiters(notes, [
    { ...limiter, simple: { limit: 20, period: 60 } },
  ]);
  expect(again?.namespace_id).toBe(first?.namespace_id);
  const [other] = await deployedLimiters(docs, [limiter]);
  expect(other?.namespace_id).not.toBe(first?.namespace_id);
});

it('shares counts between bindings with one ID, as Cloudflare does', async () => {
  const project = await createTestProject(env.db, user.id, 'notes-app');
  const [first, sameId, otherId] = await deployedLimiters(project, [
    limiter,
    { ...limiter, name: 'SAME_ID', scope: 'global' },
    { ...limiter, name: 'OTHER_ID', namespace_id: '1002' },
  ]);
  expect(sameId).toMatchObject({ namespace_id: first?.namespace_id, scope: 'global' });
  expect(otherId?.namespace_id).not.toBe(first?.namespace_id);
});

it('refuses a project secret that would shadow a limiter', async () => {
  const project = await createTestProject(env.db, user.id, 'notes-app');
  await createTestProjectSecret(env.db, env, project.id, 'LIMITER', 'secret-value');
  const { body, uploads } = await deploy(project, { bindings: { rateLimits: [limiter] } });
  expect(body).toContain('project secrets use binding names: LIMITER');
  expect(uploads).toEqual([]);
});

it('binds no limiter for an app without one', async () => {
  const project = await createTestProject(env.db, user.id, 'notes-app');
  const { status, body, uploads } = await deploy(project, { version: 12, bindings: {} });
  expect(status, body).toBe(200);
  expect(uploads.flat()).toEqual([]);
});
