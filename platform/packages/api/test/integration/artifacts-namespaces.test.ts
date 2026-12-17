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
import {
  readPendingProjectCleanupConnection,
  readPlatformProjectSlugsConnection,
} from '../../../../../packages/void/src/cli/platform-installer-database.ts';
import { assertPlatformProjectsGone } from '../../../../../packages/void/src/cli/platform-teardown.ts';
import type { QueryConnection } from '../../../../../packages/void/src/cli/platform-zero-trust-uninstall.ts';
import { FAST_MAINTENANCE_KEY } from '../../src/fast-maintenance.ts';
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
  vi.useRealTimers();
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
      const offset = Number(url.searchParams.get('cursor') ?? 0);
      const limit = Number(url.searchParams.get('limit'));
      const page = listed.slice(offset, offset + limit);
      return json(page, 200, {
        result_info: {
          cursor: offset + limit < listed.length ? String(offset + limit) : '',
          count: page.length,
        },
      });
    }
    const repo = name ? repos.get(decodeURIComponent(name)) : undefined;
    if (!repo) {
      return failure(404, 'repository not found');
    }
    if (sub === 'tokens' && method === 'GET') {
      const perPage = Number(url.searchParams.get('per_page'));
      const active = repo.tokens.filter((token) => token.state === 'active');
      return json(active.slice(0, perPage), 200, {
        result_info: {
          page: 1,
          per_page: perPage,
          total_pages: Math.ceil(active.length / perPage),
        },
      });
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

/** Makes every waiting cleanup job due, as the next scheduled run after its delay would. */
async function makeJobsDue(): Promise<void> {
  await env.db.execute(sql`UPDATE project_cleanup_jobs SET next_attempt_at = now()`);
}

/** Runs scheduled cleanup until no Artifacts job is left, recording each run's Artifacts calls. */
async function runArtifactsJobs(
  artifacts: ReturnType<typeof fakeArtifactsApi>,
  projectId: string,
  between: () => void = () => {},
): Promise<Array<number>> {
  const runs: Array<number> = [];
  for (let run = 0; run < 100; run++) {
    const left = (await pendingJobs(projectId)).filter(({ kind }) => kind.startsWith('artifacts-'));
    if (left.length === 0) {
      return runs;
    }
    artifacts.calls.length = 0;
    await runScheduledCleanup();
    runs.push(artifacts.calls.length);
    between();
    await makeJobsDue();
  }
  throw new Error('Artifacts cleanup did not finish in 100 runs.');
}

function deleteProject(project: { id: string }, user: { jwt: string }) {
  return app.fetch(
    new Request(`http://localhost/projects/${project.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${user.jwt}` },
    }),
    env,
  );
}

describe('Artifacts namespaces when a project is deleted', () => {
  it('queues the namespace without a warning and deletes it over bounded runs', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'repos-delete');
    const namespace = await addNamespace(project.id, 'ARTIFACTS');
    const artifacts = fakeArtifactsApi();
    for (let index = 0; index < 250; index++) {
      artifacts.seed(namespace, `notebook-${index}`, [`tok_${index}`]);
    }
    // Another project's namespace stays untouched.
    artifacts.seed('proj-other000000-artifacts', 'notes', ['tok_other']);
    artifacts.install();

    const response = await deleteProject(project, user);

    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).not.toContain('artifacts');
    // Teardown queues the namespace instead of deleting it inline.
    expect(artifacts.calls).toEqual([]);
    expect(await pendingJobs(project.id)).toEqual([
      { kind: 'artifacts-namespace', target: `artifacts-namespace:${project.id}:${namespace}` },
    ]);

    // Cloudflare finishes deleting repositories between runs.
    const runs = await runArtifactsJobs(artifacts, project.id, () => artifacts.settle());

    expect(runs.length).toBeGreaterThan(2);
    expect(Math.max(...runs)).toBeLessThanOrEqual(100);
    expect(artifacts.namespaces.has(namespace)).toBe(false);
    expect(artifacts.namespaces.get('proj-other000000-artifacts')?.size).toBe(1);
  });

  it('waits while Cloudflare is still deleting repositories, then deletes the namespace', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'repos-slow');
    const namespace = await addNamespace(project.id, 'ARTIFACTS');
    const artifacts = fakeArtifactsApi();
    artifacts.seed(namespace, 'notes', []);
    artifacts.install();
    expect((await deleteProject(project, user)).status).toBe(200);

    await runScheduledCleanup();

    expect(artifacts.calls).toEqual([
      `GET namespaces/${namespace}/repos?limit=98`,
      `DELETE namespaces/${namespace}/repos/notes`,
      `DELETE namespaces/${namespace}`,
    ]);
    const [waiting] = (
      await env.db.execute<{ last_error: string | null; due: boolean }>(sql`
        SELECT last_error, next_attempt_at > now() AS due FROM project_cleanup_jobs
        WHERE project_id = ${project.id}
      `)
    ).rows;
    expect(waiting).toEqual({ last_error: null, due: true });

    artifacts.settle();
    await makeJobsDue();
    await runScheduledCleanup();

    expect(artifacts.namespaces.has(namespace)).toBe(false);
    expect(await pendingJobs(project.id)).toEqual([]);
  });

  it('keeps an uninstall right after the last project from deleting the platform until the namespace is gone', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'repos-last');
    const namespace = await addNamespace(project.id, 'ARTIFACTS');
    const artifacts = fakeArtifactsApi();
    artifacts.seed(namespace, 'notes', ['tok_notes']);
    artifacts.install();
    expect((await deleteProject(project, user)).status).toBe(200);
    // The checks void platform uninstall --purge-resources runs before any change.
    const connection = (env.db as unknown as { $client: QueryConnection }).$client;
    const uninstallPreflight = () =>
      assertPlatformProjectsGone(
        () => readPlatformProjectSlugsConnection(connection),
        () => readPendingProjectCleanupConnection(connection),
      );

    await expect(uninstallPreflight()).rejects.toThrow(
      'platform: Refusing --purge-resources while the platform is still deleting resources of deleted projects:\n  artifacts-namespace: 1 job\n',
    );

    await runArtifactsJobs(artifacts, project.id, () => artifacts.settle());

    expect(artifacts.namespaces.has(namespace)).toBe(false);
    await expect(uninstallPreflight()).resolves.toBeUndefined();
  });

  it('treats a namespace that never got a repository as already deleted', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'repos-unused');
    const namespace = await addNamespace(project.id, 'ARTIFACTS');
    const artifacts = fakeArtifactsApi();
    artifacts.install();
    expect((await deleteProject(project, user)).status).toBe(200);

    await runScheduledCleanup();

    expect(artifacts.calls).toEqual([`GET namespaces/${namespace}/repos?limit=98`]);
    expect(await pendingJobs(project.id)).toEqual([]);
  });
});

function fakeUsageCounter(): DurableObjectNamespace {
  return {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => Response.json({ ok: true }) }),
  } as unknown as DurableObjectNamespace;
}

async function transfer(projectId: string, targetUserId: string, operatorToken: string) {
  const response = await app.fetch(
    new Request(`http://localhost/operator/v1/projects/${projectId}/owner`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: targetUserId }),
    }),
    { ...env, USAGE_COUNTER: fakeUsageCounter() },
  );
  expect(response.status, await response.text()).toBe(200);
}

function tokenStates(artifacts: ReturnType<typeof fakeArtifactsApi>, namespace: string) {
  const states = new Map<string, number>();
  for (const repo of artifacts.namespaces.get(namespace)?.values() ?? []) {
    for (const token of repo.tokens) {
      states.set(token.state, (states.get(token.state) ?? 0) + 1);
    }
  }
  return Object.fromEntries(states);
}

describe('Artifacts tokens when a project changes owner', () => {
  it('revokes every active token through a durable job over bounded runs', async () => {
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
    for (let index = 0; index < 60; index++) {
      artifacts.seed(namespace, `notebook-${index}`, [`r${index}`, `w${index}`, `x${index}`]);
    }
    // One repository holds more tokens than a page of them.
    artifacts.seed(
      namespace,
      'shared',
      Array.from({ length: 150 }, (_, index) => `shared${index}`),
    );
    artifacts.seed('proj-other000000-artifacts', 'notes', ['tok_other']);
    artifacts.install();

    await transfer(project.id, target.id, operatorToken);

    // Queued in the transfer's transaction; nothing is revoked before the job runs.
    expect(await pendingJobs(project.id)).toEqual([
      {
        kind: 'artifacts-tokens',
        target: expect.stringMatching(
          new RegExp(`^artifacts-tokens:${project.id}:${namespace}:pown_`),
        ),
      },
    ]);
    expect(artifacts.calls).toEqual([]);

    const runs = await runArtifactsJobs(artifacts, project.id);

    expect(runs.length).toBeGreaterThan(3);
    expect(Math.max(...runs)).toBeLessThanOrEqual(100);
    expect(tokenStates(artifacts, namespace)).toEqual({ revoked: 330 });
    expect(tokenStates(artifacts, 'proj-other000000-artifacts')).toEqual({ active: 1 });
  });

  it('revokes tokens minted during a running job when the project changes owner again', async () => {
    const admin = await createTestUser(env.db, 'again-admin', 'github', undefined, 'free', 'admin');
    const operatorToken = await createOperatorToken(env.db, admin);
    const first = await createTestUser(env.db, 'again-first');
    const second = await createTestUser(env.db, 'again-second');
    const third = await createTestUser(env.db, 'again-third');
    const project = await createTestProject(env.db, first.id, 'repos-again');
    const namespace = await addNamespace(project.id, 'ARTIFACTS');
    const artifacts = fakeArtifactsApi();
    for (let index = 0; index < 60; index++) {
      artifacts.seed(namespace, `notebook-${index}`, [`first${index}`, `more${index}`]);
    }
    artifacts.install();
    await transfer(project.id, second.id, operatorToken);
    // The first step passes the early repositories and stops partway.
    await runScheduledCleanup();
    expect(await pendingJobs(project.id)).toHaveLength(1);

    // The second owner mints a token on a repository the running job has passed, then
    // the project changes owner again.
    artifacts.namespaces.get(namespace)?.get('notebook-0')?.tokens.push({
      id: 'second-owner',
      state: 'active',
    });
    await transfer(project.id, third.id, operatorToken);
    expect(await pendingJobs(project.id)).toHaveLength(2);

    await makeJobsDue();
    await runArtifactsJobs(artifacts, project.id);

    expect(tokenStates(artifacts, namespace)).toEqual({ revoked: 121 });
  });

  it('keeps the two-minute tier running until a large revocation finishes', async () => {
    // Fake only the clock, so the two-minute marker ages as runs go by.
    vi.useFakeTimers({ toFake: ['Date'] });
    await env.ROUTING.delete(FAST_MAINTENANCE_KEY);
    const admin = await createTestUser(env.db, 'scale-admin', 'github', undefined, 'free', 'admin');
    const operatorToken = await createOperatorToken(env.db, admin);
    const owner = await createTestUser(env.db, 'scale-owner');
    const target = await createTestUser(env.db, 'scale-target');
    const project = await createTestProject(env.db, owner.id, 'repos-scale');
    const namespace = await addNamespace(project.id, 'ARTIFACTS');
    const artifacts = fakeArtifactsApi();
    for (let index = 0; index < 1000; index++) {
      artifacts.seed(namespace, `notebook-${index}`, [`tok_${index}`]);
    }
    artifacts.install();
    // The transfer request arms the two-minute tier.
    await transfer(project.id, target.id, operatorToken);

    let ticks = 0;
    while ((await pendingJobs(project.id)).length > 0 && ticks < 60) {
      // Routing KV drops the marker 30 minutes after it was last written.
      const armedAt = await env.ROUTING.get(FAST_MAINTENANCE_KEY);
      if (armedAt !== null && Date.now() - Date.parse(armedAt) >= 30 * 60_000) {
        await env.ROUTING.delete(FAST_MAINTENANCE_KEY);
      }
      await runScheduledCleanup();
      ticks++;
      vi.setSystemTime(Date.now() + 2 * 60_000);
    }

    expect(tokenStates(artifacts, namespace)).toEqual({ revoked: 1000 });
    // Well past the marker's 30 minutes, without waiting for the hourly cron.
    expect(ticks).toBeGreaterThan(15);
    expect(ticks).toBeLessThan(60);
    // Dozens of scheduled runs over 1,000 repositories.
  }, 30_000);

  it('queues nothing for a project without Artifacts', async () => {
    const admin = await createTestUser(env.db, 'plain-admin', 'github', undefined, 'free', 'admin');
    const operatorToken = await createOperatorToken(env.db, admin);
    const owner = await createTestUser(env.db, 'plain-owner');
    const target = await createTestUser(env.db, 'plain-target');
    const project = await createTestProject(env.db, owner.id, 'plain-transfer');
    const artifacts = fakeArtifactsApi();
    artifacts.install();

    await transfer(project.id, target.id, operatorToken);

    expect(await pendingJobs(project.id)).toEqual([]);
    expect(artifacts.calls).toEqual([]);
  });
});
