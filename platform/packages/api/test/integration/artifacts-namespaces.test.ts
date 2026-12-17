import { eq, sql } from 'drizzle-orm';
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
import app, { FAST_CRON, scheduled } from '../../src/index.ts';
import { resources } from '../../src/schema.ts';
import {
  clearTables,
  createMockExecutionContext,
  createOperatorToken,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  skipOrphanSweepDelay,
  teardownEnv,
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
  skipOrphanSweepDelay();
  await clearTables(env.db);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function withArtifacts(artifacts: boolean): TestEnv {
  return {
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
      artifacts,
    }),
  };
}

type ArtifactsToken = { id: string; state: 'active' | 'revoked' };

/**
 * Cloudflare's Artifacts REST API for the routes the platform calls. Repositories delete
 * asynchronously: a deleted repository keeps its namespace non-empty (409) until `settle()`.
 */
function fakeArtifactsApi() {
  const namespaces = new Map<
    string,
    Map<string, { tokens: Array<ArtifactsToken>; deleting: boolean }>
  >();
  const calls: Array<string> = [];
  const json = (result: unknown, status = 200, extra: Record<string, unknown> = {}) =>
    Response.json(
      { success: status < 300, errors: [], messages: [], result, ...extra },
      { status },
    );
  const failure = (status: number, message: string) =>
    Response.json(
      { success: false, errors: [{ code: status, message }], result: null },
      { status },
    );
  const handle = (url: URL, method: string): Response => {
    const match =
      /\/artifacts\/namespaces\/([^/]+)(?:\/(repos|tokens)(?:\/([^/]+)(?:\/(tokens))?)?)?$/.exec(
        url.pathname,
      );
    if (!match) {
      return failure(404, 'unknown route');
    }
    calls.push(`${method} ${url.pathname.replace(/^.*\/artifacts\//, '')}${url.search}`);
    const [, namespace, kind, name, sub] = match;
    const repos = namespaces.get(namespace);
    if (!kind) {
      if (method !== 'DELETE') {
        return failure(405, 'method');
      }
      if (!repos) {
        return failure(404, 'namespace not found');
      }
      if (repos.size > 0) {
        return failure(409, 'namespace contains repositories');
      }
      namespaces.delete(namespace);
      return new Response(null, { status: 204 });
    }
    if (!repos) {
      return failure(404, 'namespace not found');
    }
    if (kind === 'tokens' && method === 'DELETE') {
      for (const repo of repos.values()) {
        const token = repo.tokens.find((candidate) => candidate.id === name);
        if (token) {
          token.state = 'revoked';
          return json({ id: name });
        }
      }
      return failure(404, 'token not found');
    }
    if (kind === 'repos' && !name && method === 'GET') {
      const listed = [...repos.keys()].map((repo) => ({ name: repo }));
      // One repository per page, so the platform must follow the cursor.
      const offset = Number(url.searchParams.get('cursor') ?? 0);
      const page = listed.slice(offset, offset + 1);
      return json(page, 200, {
        result_info: { cursor: offset + 1 < listed.length ? String(offset + 1) : '', count: 1 },
      });
    }
    const repo = name ? repos.get(decodeURIComponent(name)) : undefined;
    if (!repo) {
      return failure(404, 'repository not found');
    }
    if (sub === 'tokens' && method === 'GET') {
      const active = repo.tokens.filter((token) => token.state === 'active');
      return json(active, 200, { result_info: { page: 1, per_page: 100, total_pages: 1 } });
    }
    if (!sub && method === 'DELETE') {
      repo.deleting = true;
      return json({ id: name }, 202);
    }
    return failure(405, 'method');
  };
  return {
    calls,
    namespaces,
    seed(namespace: string, repo: string, tokens: Array<string>) {
      const repos = namespaces.get(namespace) ?? new Map();
      repos.set(repo, {
        tokens: tokens.map((id): ArtifactsToken => ({ id, state: 'active' })),
        deleting: false,
      });
      namespaces.set(namespace, repos);
    },
    /** Finishes Cloudflare's asynchronous repository deletions. */
    settle() {
      for (const repos of namespaces.values()) {
        for (const [name, repo] of repos) {
          if (repo.deleting) {
            repos.delete(name);
          }
        }
      }
    },
    install() {
      const cloudflare = mockCfApi();
      const forward = globalThis.fetch;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          return url.pathname.includes('/artifacts/')
            ? handle(url, init?.method ?? 'GET')
            : forward(input, init);
        }),
      );
      return cloudflare;
    },
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

type UploadedBinding = { type: string; name: string; namespace?: string };

/** Deploys the manifest and returns the bindings of each application Worker upload. */
async function deploy(manifest: Record<string, unknown>, target: TestEnv) {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'repos-app');
  const artifacts = fakeArtifactsApi();
  const cloudflare = artifacts.install();
  const workerSrc = "export default { fetch() { return new Response('ok'); } }";
  const res = await app.fetch(
    new Request(`http://localhost/projects/${project.id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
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
    }),
    target,
  );
  const body = await res.text();
  const uploads: Array<Array<UploadedBinding>> = [];
  for (const [url, init] of cloudflare.mock.calls) {
    const request = init as RequestInit | undefined;
    if (
      String(url).includes('/workers/dispatch/') &&
      request?.method === 'PUT' &&
      request.body instanceof FormData
    ) {
      const metadata = JSON.parse(await (request.body.get('metadata') as Blob).text()) as {
        bindings?: Array<UploadedBinding>;
      };
      uploads.push(metadata.bindings ?? []);
    }
  }
  const rows = await env.db
    .select({ type: resources.type, cfId: resources.cf_id, binding: resources.binding_name })
    .from(resources)
    .where(eq(resources.project_id, project.id));
  return { status: res.status, body, project, uploads, rows, artifactsCalls: artifacts.calls };
}

describe('Artifacts namespaces in managed deployments', () => {
  it('records a namespace per binding and binds each one directly', async () => {
    const result = await deploy(
      { version: 11, bindings: { artifacts: ['ARTIFACTS', 'TEMPLATES'] } },
      withArtifacts(true),
    );

    expect(result.status, result.body).toBe(200);
    const prefix = result.project.id.replaceAll('_', '-');
    expect(result.rows).toEqual(
      expect.arrayContaining([
        { type: 'artifacts', cfId: `${prefix}-artifacts`, binding: 'ARTIFACTS' },
        { type: 'artifacts', cfId: `${prefix}-templates`, binding: 'TEMPLATES' },
      ]),
    );
    expect(result.uploads).not.toHaveLength(0);
    for (const bindings of result.uploads) {
      expect(bindings.filter(({ type }) => type === 'artifacts')).toEqual([
        { type: 'artifacts', name: 'ARTIFACTS', namespace: `${prefix}-artifacts` },
        { type: 'artifacts', name: 'TEMPLATES', namespace: `${prefix}-templates` },
      ]);
    }
    // Cloudflare creates a namespace with its first repository, so the deploy calls no Artifacts API.
    expect(result.artifactsCalls).toEqual([]);
  });

  it.each([
    ['an installation without Artifacts', () => withArtifacts(false)],
    ['the hosted platform', () => env],
  ])('refuses an Artifacts binding on %s before provisioning', async (_case, target) => {
    const result = await deploy({ version: 11, bindings: { artifacts: ['ARTIFACTS'] } }, target());

    expect(result.status).toBe(501);
    expect(result.body).toContain('does not enable Cloudflare Artifacts');
    expect(result.uploads).toEqual([]);
    expect(result.rows).toEqual([]);
  });

  it('gives an app without the binding no namespace, binding or Artifacts call', async () => {
    const result = await deploy({ version: 11, bindings: { kv: ['KV'] } }, withArtifacts(true));

    expect(result.status, result.body).toBe(200);
    expect(result.rows.filter(({ type }) => type === 'artifacts')).toEqual([]);
    for (const bindings of result.uploads) {
      expect(bindings.filter(({ type }) => type === 'artifacts')).toEqual([]);
    }
    expect(result.artifactsCalls).toEqual([]);
  });

  it('advertises Artifacts only when the operator enables it', async () => {
    const capabilities = async (target: TestEnv) =>
      (await app.fetch(new Request('https://api.test/capabilities'), target)).json();
    expect(await capabilities(env)).toMatchObject({ artifacts: false });
    expect(await capabilities(withArtifacts(true))).toMatchObject({ artifacts: true });
  });
});

async function addNamespace(projectId: string, bindingName: string): Promise<string> {
  const namespace = `${projectId.replaceAll('_', '-')}-${bindingName.toLowerCase()}`;
  await env.db.insert(resources).values({
    id: `res_artifacts_${bindingName}`,
    project_id: projectId,
    type: 'artifacts',
    cf_id: namespace,
    binding_name: bindingName,
  });
  return namespace;
}

async function pendingJobs(projectId: string) {
  const { rows } = await env.db.execute<{ kind: string; target: string }>(sql`
    SELECT kind, target FROM project_cleanup_jobs WHERE project_id = ${projectId} ORDER BY target
  `);
  return rows;
}

function runScheduledCleanup() {
  return scheduled(
    { cron: FAST_CRON, scheduledTime: Date.now() } as ScheduledController,
    env as unknown as Parameters<typeof scheduled>[1],
    createMockExecutionContext(),
  );
}

describe('Artifacts namespaces when a project is deleted', () => {
  it('deletes every repository, then the namespace, and retries until Cloudflare finishes', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'repos-delete');
    const namespace = await addNamespace(project.id, 'ARTIFACTS');
    const artifacts = fakeArtifactsApi();
    artifacts.seed(namespace, 'notes', ['tok_a']);
    artifacts.seed(namespace, 'drafts', []);
    // Another project's namespace stays untouched.
    artifacts.seed('proj-other000000-artifacts', 'notes', ['tok_other']);
    artifacts.install();

    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );

    expect(response.status, await response.text()).toBe(200);
    expect(artifacts.calls).toEqual([
      `GET namespaces/${namespace}/repos?limit=200`,
      `GET namespaces/${namespace}/repos?limit=200&cursor=1`,
      `DELETE namespaces/${namespace}/repos/notes`,
      `DELETE namespaces/${namespace}/repos/drafts`,
      `DELETE namespaces/${namespace}`,
    ]);
    // The repositories are still deleting, so the namespace waits for a retry.
    expect(artifacts.namespaces.has(namespace)).toBe(true);
    expect(await pendingJobs(project.id)).toContainEqual({
      kind: 'cf-resource',
      target: `cf-resource:${project.id}:artifacts:${namespace}`,
    });

    artifacts.settle();
    artifacts.calls.length = 0;
    await runScheduledCleanup();

    expect(artifacts.calls).toEqual([
      `GET namespaces/${namespace}/repos?limit=200`,
      `DELETE namespaces/${namespace}`,
    ]);
    expect(artifacts.namespaces.has(namespace)).toBe(false);
    expect(artifacts.namespaces.has('proj-other000000-artifacts')).toBe(true);
    expect(await pendingJobs(project.id)).not.toContainEqual(
      expect.objectContaining({ kind: 'cf-resource' }),
    );
  });

  it('treats a namespace that never got a repository as already deleted', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'repos-unused');
    const namespace = await addNamespace(project.id, 'ARTIFACTS');
    const artifacts = fakeArtifactsApi();
    artifacts.install();

    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(artifacts.calls).toEqual([
      `GET namespaces/${namespace}/repos?limit=200`,
      `DELETE namespaces/${namespace}`,
    ]);
    expect(await pendingJobs(project.id)).toEqual([]);
  });
});

describe('Artifacts tokens when a project changes owner', () => {
  it('revokes every active token in the project namespaces through a durable job', async () => {
    const admin = await createTestUser(
      env.db,
      'artifacts-admin',
      'github',
      undefined,
      'free',
      'admin',
    );
    const operatorToken = await createOperatorToken(env.db, admin);
    const owner = await createTestUser(env.db, 'artifacts-owner');
    const target = await createTestUser(env.db, 'artifacts-target');
    const project = await createTestProject(env.db, owner.id, 'repos-transfer');
    const namespace = await addNamespace(project.id, 'ARTIFACTS');
    const artifacts = fakeArtifactsApi();
    artifacts.seed(namespace, 'notes', ['tok_read', 'tok_write']);
    artifacts.seed(namespace, 'drafts', ['tok_draft']);
    artifacts.seed('proj-other000000-artifacts', 'notes', ['tok_other']);
    artifacts.install();
    const USAGE_COUNTER = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => Response.json({ ok: true }) }),
    } as unknown as DurableObjectNamespace;

    const response = await app.fetch(
      new Request(`http://localhost/operator/v1/projects/${project.id}/owner`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: target.id }),
      }),
      { ...env, USAGE_COUNTER },
    );

    expect(response.status, await response.text()).toBe(200);
    // Queued in the transfer's transaction; nothing is revoked before the job runs.
    expect(await pendingJobs(project.id)).toContainEqual({
      kind: 'artifacts-tokens',
      target: `artifacts-tokens:${project.id}:${namespace}`,
    });
    expect(artifacts.calls).toEqual([]);

    await runScheduledCleanup();

    const states = (name: string) =>
      [...(artifacts.namespaces.get(name)?.values() ?? [])].flatMap((repo) =>
        repo.tokens.map((token) => `${token.id}:${token.state}`),
      );
    expect(states(namespace).sort()).toEqual([
      'tok_draft:revoked',
      'tok_read:revoked',
      'tok_write:revoked',
    ]);
    expect(states('proj-other000000-artifacts')).toEqual(['tok_other:active']);
    expect(await pendingJobs(project.id)).not.toContainEqual(
      expect.objectContaining({ kind: 'artifacts-tokens' }),
    );
  });

  it('queues nothing for a project without Artifacts', async () => {
    const admin = await createTestUser(env.db, 'plain-admin', 'github', undefined, 'free', 'admin');
    const operatorToken = await createOperatorToken(env.db, admin);
    const owner = await createTestUser(env.db, 'plain-owner');
    const target = await createTestUser(env.db, 'plain-target');
    const project = await createTestProject(env.db, owner.id, 'plain-transfer');
    const artifacts = fakeArtifactsApi();
    artifacts.install();

    const response = await app.fetch(
      new Request(`http://localhost/operator/v1/projects/${project.id}/owner`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: target.id }),
      }),
      {
        ...env,
        USAGE_COUNTER: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: async () => Response.json({ ok: true }) }),
        } as unknown as DurableObjectNamespace,
      },
    );

    expect(response.status).toBe(200);
    expect(await pendingJobs(project.id)).toEqual([]);
    expect(artifacts.calls).toEqual([]);
  });
});
