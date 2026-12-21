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
// oxlint-disable-next-line import/no-namespace -- Simulate a lost reply after the real insert.
import * as db from '../../src/db.ts';
import app, { FAST_CRON, scheduled } from '../../src/index.ts';
import { resources } from '../../src/schema.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createMockExecutionContext,
  createTestProject,
  createTestUser,
  mockCfApi,
  readAllEvents,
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

function withAiSearch(aiSearch: boolean): TestEnv {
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
      aiSearch,
    }),
  };
}

/**
 * Cloudflare's AI Search REST API for the routes the platform calls. The statuses and codes are
 * the ones Cloudflare returns: 409 for a taken name, 400 with code 7066 for a namespace that still
 * holds an instance. With `slow`, a deleted instance stays in its namespace until `settle()`.
 */
function fakeAiSearchApi({ limit = 100, slow = false, loseCreateReply = false } = {}) {
  const namespaces = new Map<string, Map<string, { deleting: boolean }>>();
  const calls: Array<string> = [];
  const json = (result: unknown) =>
    Response.json({ success: true, errors: [], messages: [], result });
  const failure = (status: number, code: number, message: string) =>
    Response.json({ success: false, errors: [{ code, message }], result: null }, { status });
  const handle = (url: URL, method: string, body: unknown): Response => {
    const [, path = ''] = url.pathname.split('/ai-search/');
    calls.push(`${method} ${path}${url.search}`);
    const [, name, , instance] = path.split('/');
    if (name === undefined) {
      const { name: created } = JSON.parse(String(body)) as { name: string };
      if (namespaces.has(created)) {
        return failure(409, 7064, 'namespace_already_exists');
      }
      if (namespaces.size >= limit) {
        return failure(403, 7062, 'max_namespaces_reached');
      }
      namespaces.set(created, new Map());
      if (loseCreateReply) {
        loseCreateReply = false;
        throw new Error('Lost AI Search create reply');
      }
      return json({ name: created });
    }
    const instances = namespaces.get(name);
    if (!instances) {
      return failure(404, 7063, 'namespace_not_found');
    }
    if (method === 'GET' && path === `namespaces/${name}`) {
      return json({ name });
    }
    if (instance !== undefined) {
      const found = instances.get(instance);
      if (!found) {
        return failure(404, 7002, 'ai_search_not_found');
      }
      if (slow) {
        found.deleting = true;
      } else {
        instances.delete(instance);
      }
      return json({ id: instance });
    }
    if (method === 'GET') {
      const page = [...instances.keys()].slice(0, Number(url.searchParams.get('per_page')));
      return json(page.map((id) => ({ id })));
    }
    if (instances.size > 0) {
      return failure(400, 7066, 'namespace_not_empty');
    }
    namespaces.delete(name);
    return json({ name });
  };
  return {
    calls,
    namespaces,
    seed(namespace: string, ...ids: Array<string>) {
      namespaces.set(namespace, new Map(ids.map((id) => [id, { deleting: false }])));
    },
    settle() {
      for (const instances of namespaces.values()) {
        for (const [id, { deleting }] of instances) {
          if (deleting) {
            instances.delete(id);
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
          return url.pathname.includes('/ai-search/')
            ? handle(url, init?.method ?? 'GET', init?.body)
            : forward(input, init);
        }),
      );
      return cloudflare;
    },
  };
}

type UploadedBinding = { type: string; name: string; namespace?: string };

/** The AI Search bindings of each application Worker uploaded so far. */
async function uploadedBindings(cloudflare: ReturnType<typeof mockCfApi>) {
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
      uploads.push((metadata.bindings ?? []).filter(({ type }) => type.startsWith('ai_search')));
    }
  }
  return uploads;
}

async function deploy(
  project: { id: string },
  user: { jwt: string },
  bindings: Record<string, unknown>,
  target = withAiSearch(true),
) {
  const workerSrc = "export default { fetch() { return new Response('ok'); } }";
  const response = await app.fetch(
    new Request(`http://localhost/projects/${project.id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: { assetManifestVersion: 2, version: 12, bindings },
        assetManifest: {},
        source: null,
        commit: null,
        repositoryUrl: null,
        commitUrl: null,
        gitRef: null,
        preflight: null,
        workerFiles: { 'index.js': btoa(workerSrc) },
      }),
    }),
    target,
  );
  if (response.status !== 200) {
    return { status: response.status, text: await response.text(), deployment: undefined };
  }
  const events = (await readAllEvents(response)) as Array<{ event: string; deployment?: string }>;
  return {
    status: response.status,
    text: JSON.stringify(events),
    deployment: events.find(({ event }) => event === 'done')?.deployment,
  };
}

function resourceRows(projectId: string) {
  return env.db
    .select({ type: resources.type, cfId: resources.cf_id })
    .from(resources)
    .where(eq(resources.project_id, projectId));
}

const namespaceOf = (project: { id: string }) => project.id.replace('_', '-');

describe('AI Search namespaces in managed deployments', () => {
  it('gives two projects that use the same names a namespace each', async () => {
    const user = await createTestUser(env.db);
    const first = await createTestProject(env.db, user.id, 'chat-one');
    const second = await createTestProject(env.db, user.id, 'chat-two');
    const aiSearch = fakeAiSearchApi();
    const cloudflare = aiSearch.install();

    expect((await deploy(first, user, { aiSearch: 'SEARCH' })).deployment).toBeDefined();
    expect((await deploy(second, user, { aiSearch: 'SEARCH' })).deployment).toBeDefined();

    expect(namespaceOf(first)).toMatch(/^proj-[a-z0-9]{12}$/);
    expect([...aiSearch.namespaces.keys()]).toEqual([namespaceOf(first), namespaceOf(second)]);
    expect(await uploadedBindings(cloudflare)).toEqual([
      [{ type: 'ai_search_namespace', name: 'SEARCH', namespace: namespaceOf(first) }],
      [{ type: 'ai_search_namespace', name: 'SEARCH', namespace: namespaceOf(second) }],
    ]);
  });

  it('refuses a manifest that names a namespace instead of a binding', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'chat-reach');
    const aiSearch = fakeAiSearchApi();
    const cloudflare = aiSearch.install();

    const refused = await deploy(project, user, {
      aiSearch: { binding: 'SEARCH', namespace: 'proj-other0000000' },
    });

    expect(refused.status).toBe(400);
    expect(refused.text).toContain('bindings.aiSearch must be a valid binding name');
    expect(await uploadedBindings(cloudflare)).toEqual([]);
    expect(aiSearch.calls).toEqual([]);
  });

  it('keeps the indexes across a deploy, a renamed binding and a rollback', async () => {
    const user = await createTestUser(env.db, 'chat-keeper', 'github', undefined, 'solo');
    const project = await createTestProject(env.db, user.id, 'chat-keep');
    const aiSearch = fakeAiSearchApi();
    const cloudflare = aiSearch.install();
    const first = await deploy(project, user, { aiSearch: 'SEARCH' });
    // The app creates its index at run time, on first use.
    aiSearch.seed(namespaceOf(project), 'messages');
    aiSearch.calls.length = 0;

    const second = await deploy(project, user, { aiSearch: 'MESSAGE_SEARCH' });
    expect(second.deployment).toBeDefined();
    const rollback = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/rollback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deploymentId: first.deployment }),
      }),
      withAiSearch(true),
    );

    expect(rollback.status, await rollback.text()).toBe(200);
    expect((await uploadedBindings(cloudflare)).flat().map(({ namespace }) => namespace)).toEqual([
      namespaceOf(project),
      namespaceOf(project),
    ]);
    expect([...(aiSearch.namespaces.get(namespaceOf(project))?.keys() ?? [])]).toEqual([
      'messages',
    ]);
    expect(aiSearch.calls).toEqual([]);
    expect(await resourceRows(project.id)).toEqual([
      { type: 'ai-search', cfId: namespaceOf(project) },
    ]);
  });

  it('adopts the namespace of a deploy that stopped before recording it', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'chat-retry');
    const aiSearch = fakeAiSearchApi();
    aiSearch.install();
    aiSearch.seed(namespaceOf(project));

    expect((await deploy(project, user, { aiSearch: 'SEARCH' })).deployment).toBeDefined();
    expect(await resourceRows(project.id)).toEqual([
      { type: 'ai-search', cfId: namespaceOf(project) },
    ]);
  });

  it('reclaims a namespace when the create reply was lost and the project is deleted', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'chat-interrupted');
    const aiSearch = fakeAiSearchApi({ loseCreateReply: true });
    aiSearch.install();

    const failed = await deploy(project, user, { aiSearch: 'SEARCH' });
    expect(failed.text).toContain('Lost AI Search create reply');
    expect(aiSearch.namespaces.has(namespaceOf(project))).toBe(true);

    await removeProject(project.id, user.jwt);
    await runScheduledCleanup();
    expect(aiSearch.namespaces.size).toBe(0);
    expect(await pendingJobs(project.id)).toEqual([]);
  });

  it('recovers when the resource insert commits but its reply is lost', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'chat-insert');
    const aiSearch = fakeAiSearchApi();
    aiSearch.install();
    const insert = db.createResource;
    vi.spyOn(db, 'createResource').mockImplementationOnce(async (...args) => {
      await insert(...args);
      throw new Error('Lost resource insert reply');
    });

    const failed = await deploy(project, user, { aiSearch: 'SEARCH' });
    expect(failed.text).toContain('Lost resource insert reply');
    expect(await resourceRows(project.id)).toHaveLength(1);
    expect(aiSearch.calls).toEqual([]);

    expect((await deploy(project, user, { aiSearch: 'SEARCH' })).deployment).toBeDefined();
    expect(aiSearch.namespaces.has(namespaceOf(project))).toBe(true);
    expect(aiSearch.calls).toEqual([`GET namespaces/${namespaceOf(project)}`, 'POST namespaces']);
  });

  it('finds the last namespace after losing the create reply without creating it again', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'chat-last');
    const aiSearch = fakeAiSearchApi({ limit: 1, loseCreateReply: true });
    aiSearch.install();

    expect((await deploy(project, user, { aiSearch: 'SEARCH' })).deployment).toBeUndefined();
    expect((await deploy(project, user, { aiSearch: 'RENAMED' })).deployment).toBeDefined();
    expect((await deploy(project, user, { aiSearch: 'RENAMED' })).deployment).toBeDefined();
    expect(aiSearch.calls).toEqual(['POST namespaces', `GET namespaces/${namespaceOf(project)}`]);
  });

  it('keeps a namespace that an earlier platform version recorded', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'chat-upgraded');
    const aiSearch = fakeAiSearchApi({ limit: 1 });
    aiSearch.install();
    await deploy(project, user, { aiSearch: 'SEARCH' });
    await env.db
      .update(resources)
      .set({ metadata: { namespaceReady: true } })
      .where(eq(resources.project_id, project.id));
    aiSearch.calls.length = 0;

    expect((await deploy(project, user, { aiSearch: 'SEARCH' })).deployment).toBeDefined();
    expect((await deploy(project, user, { aiSearch: 'SEARCH' })).deployment).toBeDefined();
    expect(aiSearch.calls).toEqual([`GET namespaces/${namespaceOf(project)}`]);
  });

  it('says why a deploy fails when the account has no namespace left', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'chat-full');
    const aiSearch = fakeAiSearchApi({ limit: 1 });
    aiSearch.seed('proj-other0000000');
    aiSearch.install();

    const failed = await deploy(project, user, { aiSearch: 'SEARCH' });

    expect(failed.deployment).toBeUndefined();
    expect(failed.text).toContain('one of the 100 AI Search namespaces');
    expect(await resourceRows(project.id)).toEqual([]);
  });

  it.each([
    ['an installation without AI Search', () => withAiSearch(false)],
    ['the hosted platform', () => env],
  ])('refuses an AI Search binding on %s before provisioning', async (_case, target) => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'chat-off');
    const aiSearch = fakeAiSearchApi();
    aiSearch.install();

    const refused = await deploy(project, user, { aiSearch: 'SEARCH' }, target());

    expect(refused.status).toBe(501);
    expect(refused.text).toContain('does not enable AI Search');
    expect(aiSearch.calls).toEqual([]);
    expect(await resourceRows(project.id)).toEqual([]);
  });

  it('gives an app without the binding no namespace, binding or AI Search call', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'no-search');
    const aiSearch = fakeAiSearchApi();
    const cloudflare = aiSearch.install();

    expect((await deploy(project, user, { kv: ['KV'] })).deployment).toBeDefined();

    expect(await uploadedBindings(cloudflare)).toEqual([[]]);
    expect(aiSearch.calls).toEqual([]);
    expect((await resourceRows(project.id)).map(({ type }) => type)).toEqual(['kv']);
  });

  it('advertises AI Search only when the operator enables it', async () => {
    const capabilities = async (target: TestEnv) =>
      (await app.fetch(new Request('https://api.test/capabilities'), target)).json();
    expect(await capabilities(env)).toMatchObject({ aiSearch: false });
    expect(await capabilities(withAiSearch(true))).toMatchObject({ aiSearch: true });
  });
});

async function removeProject(projectId: string, jwt: string) {
  const response = await app.fetch(
    new Request(`http://localhost/projects/${projectId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${jwt}` },
    }),
    env,
  );
  expect(response.status, await response.text()).toBe(200);
}

async function deletedProject(slug: string, aiSearch: ReturnType<typeof fakeAiSearchApi>) {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, slug);
  await env.db.insert(resources).values({
    id: 'res_ai_search',
    project_id: project.id,
    type: 'ai-search',
    cf_id: namespaceOf(project),
    binding_name: 'ai-search',
  });
  aiSearch.install();
  return { project, remove: () => removeProject(project.id, user.jwt) };
}

async function runScheduledCleanup() {
  await env.db.execute(sql`UPDATE project_cleanup_jobs SET next_attempt_at = now()`);
  await tick();
}

/** A scheduled run that keeps each job's own time for its next attempt. */
async function tick() {
  await scheduled(
    { cron: FAST_CRON, scheduledTime: Date.now() } as ScheduledController,
    env as unknown as Parameters<typeof scheduled>[1],
    createMockExecutionContext(),
  );
}

async function pendingJobs(projectId: string) {
  const { rows } = await env.db.execute<{ kind: string; last_error: string | null }>(sql`
    SELECT kind, last_error FROM project_cleanup_jobs WHERE project_id = ${projectId}
  `);
  return rows;
}

describe('AI Search namespaces when a project is deleted', () => {
  it('deletes every index and the namespace, and leaves other projects alone', async () => {
    const aiSearch = fakeAiSearchApi();
    const { project, remove } = await deletedProject('search-delete', aiSearch);
    aiSearch.seed(namespaceOf(project), ...Array.from({ length: 120 }, (_, n) => `index-${n}`));
    aiSearch.seed('proj-other0000000', 'messages');

    await remove();
    expect(aiSearch.calls).toEqual([]);
    await runScheduledCleanup();
    expect(aiSearch.calls.length).toBeLessThanOrEqual(100);
    expect(await pendingJobs(project.id)).toEqual([
      { kind: 'ai-search-namespace', last_error: null },
    ]);
    await runScheduledCleanup();

    expect(await pendingJobs(project.id)).toEqual([]);
    expect([...aiSearch.namespaces.keys()]).toEqual(['proj-other0000000']);
    expect(aiSearch.namespaces.get('proj-other0000000')?.size).toBe(1);
  });

  it('waits while Cloudflare is still deleting an index', async () => {
    const aiSearch = fakeAiSearchApi({ slow: true });
    const { project, remove } = await deletedProject('search-slow', aiSearch);
    aiSearch.seed(namespaceOf(project), 'messages');

    await remove();
    await runScheduledCleanup();
    expect(await pendingJobs(project.id)).toEqual([
      { kind: 'ai-search-namespace', last_error: null },
    ]);

    aiSearch.settle();
    await runScheduledCleanup();
    expect(await pendingJobs(project.id)).toEqual([]);
    expect(aiSearch.namespaces.size).toBe(0);
  });

  it.each([
    ['its stored files', '/r2/buckets/', 'ai-search-namespace'],
    ['its search indexes', '/ai-search/', 'cf-resource'],
  ])('deletes the rest while Cloudflare refuses to delete %s', async (_case, refused, deleted) => {
    const aiSearch = fakeAiSearchApi();
    const { project, remove } = await deletedProject('search-and-files', aiSearch);
    aiSearch.seed(namespaceOf(project), 'messages');
    await env.db.insert(resources).values({
      id: 'res_storage',
      project_id: project.id,
      type: 'r2',
      cf_id: `${namespaceOf(project)}-storage`,
      binding_name: 'STORAGE',
    });
    const forward = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const { pathname } = new URL(input instanceof Request ? input.url : String(input));
        if (pathname.includes(refused)) {
          return cfError('Internal error', 500);
        }
        // An empty bucket, which Cloudflare deletes at once.
        return pathname.includes('/r2/buckets/')
          ? cfSuccess(pathname.endsWith('/objects') ? [] : {})
          : forward(input, init);
      }),
    );

    await remove();
    expect(await pendingJobs(project.id)).toHaveLength(2);
    // One step runs at a time. A refused one waits, so it can't keep the other from its turn.
    await runScheduledCleanup();
    await tick();

    const left = await pendingJobs(project.id);
    expect(left).toHaveLength(1);
    expect(left[0].kind).not.toBe(deleted);
    expect(left[0].last_error).toContain('Internal error');
  });

  it('treats a namespace that is already gone as deleted', async () => {
    const aiSearch = fakeAiSearchApi();
    const { project, remove } = await deletedProject('search-gone', aiSearch);

    await remove();
    await runScheduledCleanup();

    expect(await pendingJobs(project.id)).toEqual([]);
  });
});
