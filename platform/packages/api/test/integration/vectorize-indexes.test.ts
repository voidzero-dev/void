import { eq, notInArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import app from '../../src/index.ts';
import { deployments, resources } from '../../src/schema.ts';
import {
  clearTables,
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

type FakeIndex = {
  dimensions: number;
  metric: string;
  metadata: Map<string, string>;
  deleted: boolean;
};

/**
 * Cloudflare's Vectorize REST API for the routes the platform calls, with the answers it gives:
 * 404 with code 3000 for a missing index, 410 with code 3005 for a deleted one, and a type name
 * with a capital in the metadata index list.
 */
function fakeVectorizeApi({ refuseMetadata = false, limit = 100, loseCreateReply = false } = {}) {
  const indexes = new Map<string, FakeIndex>();
  const calls: Array<string> = [];
  const json = (result: unknown) =>
    Response.json({ success: true, errors: [], messages: [], result });
  const failure = (status: number, code: number, message: string) =>
    Response.json({ success: false, errors: [{ code, message }], result: null }, { status });
  const handle = (url: URL, method: string, body: unknown): Response => {
    const [, path = ''] = url.pathname.split('/vectorize/v2/indexes');
    calls.push(`${method} ${path}`);
    const [, name, , action] = path.split('/');
    const input = body ? (JSON.parse(String(body)) as Record<string, unknown>) : {};
    if (name === undefined) {
      const { dimensions, metric } = input.config as FakeIndex;
      if (indexes.size >= limit) {
        return failure(400, 3999, 'vectorize.index.limit_reached');
      }
      indexes.set(String(input.name), { dimensions, metric, metadata: new Map(), deleted: false });
      if (loseCreateReply) {
        loseCreateReply = false;
        throw new Error('Lost Vectorize create reply');
      }
      return json(input);
    }
    const index = indexes.get(name);
    if (!index) {
      return failure(404, 3000, 'vectorize.index.not_found');
    }
    if (index.deleted) {
      return failure(410, 3005, 'vectorize.index.deleted');
    }
    if (action === 'create' && refuseMetadata) {
      return failure(400, 3999, 'vectorize.metadata_index.refused');
    }
    if (action === 'create') {
      index.metadata.set(String(input.propertyName), String(input.indexType));
      return json({ mutationId: 'm' });
    }
    if (action === 'list') {
      return json({
        metadataIndexes: [...index.metadata].map(([propertyName, type]) => ({
          propertyName,
          indexType: type[0].toUpperCase() + type.slice(1),
        })),
      });
    }
    if (method === 'DELETE') {
      index.deleted = true;
      return json(null);
    }
    return json({ name, config: { dimensions: index.dimensions, metric: index.metric } });
  };
  const cloudflare = mockCfApi();
  const forward = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.pathname.includes('/vectorize/')
        ? handle(url, init?.method ?? 'GET', init?.body)
        : forward(input, init);
    }),
  );
  return { calls, cloudflare, indexes };
}

async function uploadedIndexes(cloudflare: ReturnType<typeof mockCfApi>) {
  const names: Array<unknown> = [];
  for (const [url, init] of cloudflare.mock.calls) {
    const request = init as RequestInit | undefined;
    if (
      String(url).includes('/workers/dispatch/') &&
      request?.method === 'PUT' &&
      request.body instanceof FormData
    ) {
      const { bindings } = JSON.parse(await (request.body.get('metadata') as Blob).text()) as {
        bindings: Array<Record<string, unknown>>;
      };
      names.push(...bindings.filter(({ type }) => type === 'vectorize'));
    }
  }
  return names;
}

const products = { name: 'PRODUCTS', indexName: 'products', dimensions: 768, metric: 'cosine' };

async function deploy(
  project: { id: string },
  user: { jwt: string },
  vectorize: unknown,
  enabled = true,
  fields: Record<string, unknown> = {},
) {
  const response = await app.fetch(
    new Request(`http://localhost/projects/${project.id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: { assetManifestVersion: 2, version: 17, bindings: { vectorize }, ...fields },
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
    {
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
        vectorize: enabled,
      }),
    },
  );
  if (response.status !== 200) {
    return { status: response.status, done: false, text: await response.text() };
  }
  const events = (await readAllEvents(response)) as Array<{ event: string }>;
  return {
    status: response.status,
    done: events.some(({ event }) => event === 'done'),
    text: JSON.stringify(events),
  };
}

async function deleteProject(project: { id: string }, user: { jwt: string }) {
  const response = await app.fetch(
    new Request(`http://localhost/projects/${project.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${user.jwt}` },
    }),
    env,
  );
  expect(response.status, await response.text()).toBe(200);
}

const rows = (projectId: string) =>
  env.db
    .select({ type: resources.type, cfId: resources.cf_id, name: resources.binding_name })
    .from(resources)
    .where(eq(resources.project_id, projectId));

const cloudflareName = (project: { id: string }, indexName = 'products') =>
  `${project.id.replace('_', '-')}-${indexName}`;

it('gives two projects that use the same name an index each', async () => {
  const user = await createTestUser(env.db);
  const first = await createTestProject(env.db, user.id, 'shop-one');
  const second = await createTestProject(env.db, user.id, 'shop-two');
  const { cloudflare, indexes } = fakeVectorizeApi();
  const entry = { ...products, metadataIndexes: { category: 'string' } };

  expect(await deploy(first, user, [entry])).toMatchObject({ done: true });
  expect(await deploy(second, user, [entry])).toMatchObject({ done: true });

  expect([...indexes.keys()]).toEqual([cloudflareName(first), cloudflareName(second)]);
  expect(indexes.get(cloudflareName(first))).toMatchObject({
    dimensions: 768,
    metric: 'cosine',
    metadata: new Map([['category', 'string']]),
  });
  expect(await uploadedIndexes(cloudflare)).toEqual([
    { type: 'vectorize', name: 'PRODUCTS', index_name: cloudflareName(first) },
    { type: 'vectorize', name: 'PRODUCTS', index_name: cloudflareName(second) },
  ]);
});

it('keeps names that differ only in a hyphen or underscore apart', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { indexes } = fakeVectorizeApi();
  const result = await deploy(project, user, [
    { ...products, indexName: 'my_index' },
    { ...products, name: 'OTHER', indexName: 'my-index', dimensions: 1024 },
  ]);
  expect(result).toMatchObject({ done: true });
  // By name: the deploy creates them at the same time, so either can be first.
  expect(new Map([...indexes].map(([name, { dimensions }]) => [name, dimensions]))).toEqual(
    new Map([
      [cloudflareName(project, 'my_index'), 768],
      [cloudflareName(project, 'my-index'), 1024],
    ]),
  );
});

it('binds the index in the script of void/live as well as the app', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { cloudflare } = fakeVectorizeApi();

  const result = await deploy(project, user, [products], true, {
    live: {
      bindingName: 'VOID_LIVE',
      className: 'VoidLiveStreamDurableObject',
      storage: 'sqlite',
      classes: ['VoidLiveStreamDurableObject'],
    },
  });

  expect(result).toMatchObject({ done: true });
  const index = { type: 'vectorize', name: 'PRODUCTS', index_name: cloudflareName(project) };
  expect(await uploadedIndexes(cloudflare)).toEqual([index, index]);
});

it('keeps the index when the binding is renamed, and adds new metadata indexes', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls, indexes } = fakeVectorizeApi();
  await deploy(project, user, [{ ...products, metadataIndexes: { category: 'string' } }]);
  calls.length = 0;

  const again = await deploy(project, user, [
    { ...products, name: 'CATALOG', metadataIndexes: { category: 'string', price: 'number' } },
  ]);

  expect(again).toMatchObject({ done: true });
  const path = `/${cloudflareName(project)}`;
  expect(calls).toEqual([
    `GET ${path}`,
    `GET ${path}/metadata_index/list`,
    `POST ${path}/metadata_index/create`,
  ]);
  expect(indexes.size).toBe(1);
  expect(await rows(project.id)).toEqual([
    { type: 'vectorize', cfId: cloudflareName(project), name: 'products' },
  ]);
});

it('stops a deploy that asks for other dimensions, and keeps the vectors', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { cloudflare, indexes } = fakeVectorizeApi();
  await deploy(project, user, [products]);

  const changed = await deploy(project, user, [{ ...products, dimensions: 1024 }]);

  expect(changed.done).toBe(false);
  expect(changed.text).toContain('created with 768 dimensions');
  // The error names the app's index, not the platform's.
  expect(changed.text).toContain(String.raw`\"products\"`);
  expect(indexes.get(cloudflareName(project))).toMatchObject({ dimensions: 768, deleted: false });
  expect(await uploadedIndexes(cloudflare)).toHaveLength(1);
});

it('deletes an index whose create reply was lost when the project is deleted', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { indexes } = fakeVectorizeApi({ loseCreateReply: true });

  const failed = await deploy(project, user, [products]);
  expect(failed.text).toContain('Lost Vectorize create reply');
  await deleteProject(project, user);

  expect(indexes.get(cloudflareName(project))?.deleted).toBe(true);
});

it('finds the last index after losing its create reply, and finishes it', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls, cloudflare, indexes } = fakeVectorizeApi({ limit: 1, loseCreateReply: true });
  const entry = { ...products, metadataIndexes: { category: 'string' } };
  expect(await deploy(project, user, [entry])).toMatchObject({ done: false });

  expect(await deploy(project, user, [entry])).toMatchObject({ done: true });

  expect(calls.filter((call) => call === 'POST ')).toHaveLength(1);
  expect(indexes.get(cloudflareName(project))?.metadata).toEqual(new Map([['category', 'string']]));
  expect(await uploadedIndexes(cloudflare)).toEqual([
    { type: 'vectorize', name: 'PRODUCTS', index_name: cloudflareName(project) },
  ]);
});

it('keeps no record of an index that Cloudflare refused', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  fakeVectorizeApi({ limit: 0 });
  const refused = await deploy(project, user, [products]);
  expect(refused.text).toContain('limit_reached');
  expect(await rows(project.id)).toEqual([]);
});

it('leaves no index behind when a deploy that created it fails', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { indexes } = fakeVectorizeApi({ refuseMetadata: true });

  const failed = await deploy(project, user, [
    { ...products, metadataIndexes: { category: 'string' } },
  ]);
  expect(failed.done).toBe(false);
  expect(failed.text).toContain('metadata_index.refused');
  await deleteProject(project, user);

  expect(indexes.get(cloudflareName(project))?.deleted).toBe(true);
});

it('keeps an existing index when a new metadata index is refused', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { indexes } = fakeVectorizeApi({ refuseMetadata: true });
  expect(await deploy(project, user, [products])).toMatchObject({ done: true });

  const failed = await deploy(project, user, [
    { ...products, metadataIndexes: { category: 'string' } },
  ]);

  expect(failed.done).toBe(false);
  expect(indexes.get(cloudflareName(project))?.deleted).toBe(false);
});

it('creates nothing when any index or property conflicts, so a corrected deploy works', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls, indexes } = fakeVectorizeApi();
  const reviews = { ...products, name: 'REVIEWS', indexName: 'reviews' };
  await deploy(project, user, [{ ...products, metadataIndexes: { category: 'string' } }]);
  calls.length = 0;

  const refused = await deploy(project, user, [
    reviews,
    { ...products, metadataIndexes: { price: 'string', category: 'number' } },
  ]);

  expect(refused.text).toContain('as a string, but void.config.ts asks for a number');
  // Only an administrator can delete a metadata index on a platform.
  expect(refused.text).not.toMatch(/delete/i);
  expect(calls.filter((call) => call.startsWith('POST'))).toEqual([]);
  expect(await rows(project.id)).toHaveLength(1);
  const corrected = await deploy(project, user, [
    { ...reviews, dimensions: 1024 },
    { ...products, metadataIndexes: { price: 'number', category: 'string' } },
  ]);
  expect(corrected).toMatchObject({ done: true });
  expect(indexes.get(cloudflareName(project))?.metadata.get('price')).toBe('number');
});

it('adds no metadata index after a newer deploy went live', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls } = fakeVectorizeApi();
  await deploy(project, user, [products]);
  const forward = globalThis.fetch;
  let release = () => {};
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = () => {};
  const atList = new Promise<void>((resolve) => {
    reached = resolve;
  });
  // Only the slow deploy asks for a metadata index, so only it reads the list.
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const response = await forward(input, init);
    if ((input instanceof Request ? input.url : String(input)).endsWith('/metadata_index/list')) {
      reached();
      await paused;
    }
    return response;
  });
  const slow = deploy(project, user, [{ ...products, metadataIndexes: { price: 'string' } }]);
  await atList;
  // The first deploy after ten minutes cancels it, and the next one takes over.
  for (const done of [false, true]) {
    await env.db
      .update(deployments)
      .set({ updated_at: new Date(Date.now() - 11 * 60_000).toISOString() })
      .where(notInArray(deployments.status, ['live', 'failed', 'canceled']));
    expect(await deploy(project, user, [products])).toMatchObject({ done });
  }
  calls.length = 0;
  release();

  expect(await slow).toMatchObject({ done: false });

  expect(calls).toEqual([]);
  vi.stubGlobal('fetch', forward);
  expect(
    await deploy(project, user, [{ ...products, metadataIndexes: { price: 'number' } }]),
  ).toMatchObject({ done: true });
});

it('opens no transaction for an index that needs no change', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls } = fakeVectorizeApi();
  const entry = { ...products, metadataIndexes: { category: 'string' } };
  const transactions = vi.spyOn(env.db, 'transaction');
  const count = async (vectorize: unknown) => {
    transactions.mockClear();
    expect(await deploy(project, user, vectorize)).toMatchObject({ done: true });
    return transactions.mock.calls.length;
  };
  const creating = await count([entry]);
  calls.length = 0;
  const unchanged = await count([entry]);
  expect(calls).toEqual([
    `GET /${cloudflareName(project)}`,
    `GET /${cloudflareName(project)}/metadata_index/list`,
  ]);
  const changing = await count([{ ...entry, metadataIndexes: { price: 'string' } }]);
  expect(changing).toBe(unchanged + 1);
  expect(creating).toBeGreaterThan(unchanged);
});

it('adds no metadata index when they would not all fit', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { indexes } = fakeVectorizeApi();
  const named = (prefix: string, count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [prefix + index, 'string']));
  await deploy(project, user, [{ ...products, metadataIndexes: named('old', 9) }]);

  const over = await deploy(project, user, [{ ...products, metadataIndexes: named('new', 2) }]);

  expect(over.text).toContain('would have 11 metadata indexes, and Cloudflare allows 10');
  expect(over.text).toContain('Set a new `index_name`');
  expect(indexes.get(cloudflareName(project))?.metadata.size).toBe(9);
  expect(
    await deploy(project, user, [{ ...products, metadataIndexes: named('new', 1) }]),
  ).toMatchObject({ done: true });
});

it('does not bring back an index deleted before its first deploy finished', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls, indexes } = fakeVectorizeApi({ loseCreateReply: true });
  expect(await deploy(project, user, [products])).toMatchObject({ done: false });
  const index = indexes.get(cloudflareName(project));
  if (index) {
    index.deleted = true;
  }
  calls.length = 0;

  const retried = await deploy(project, user, [products]);

  expect(retried.done).toBe(false);
  expect(retried.text).toContain('Set a new `index_name`');
  expect(calls).not.toContain('POST ');
  expect(await deploy(project, user, [{ ...products, indexName: 'products-2' }])).toMatchObject({
    done: true,
  });
});

it('does not bring back an index that was deleted', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls, indexes } = fakeVectorizeApi();
  expect(await deploy(project, user, [products])).toMatchObject({ done: true });
  // As after a project deletion that a running deploy has not noticed.
  const index = indexes.get(cloudflareName(project));
  if (index) {
    index.deleted = true;
  }
  calls.length = 0;

  const late = await deploy(project, user, [products]);

  expect(late.done).toBe(false);
  expect(late.text).toContain('Set a new `index_name`');
  expect(calls).not.toContain('POST ');
});

it('creates one index for two bindings, and binds both', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls, cloudflare, indexes } = fakeVectorizeApi();
  const first = { ...products, metadataIndexes: { category: 'string' } };
  const again = { ...first, name: 'AGAIN' };

  for (const _deploy of [1, 2]) {
    expect(await deploy(project, user, [first, again])).toMatchObject({ done: true });
  }

  expect(calls.filter((call) => call.startsWith('POST'))).toHaveLength(2);
  expect(indexes.get(cloudflareName(project))?.metadata).toEqual(new Map([['category', 'string']]));
  expect(await rows(project.id)).toHaveLength(1);
  const bound = await uploadedIndexes(cloudflare);
  expect(bound).toEqual(
    ['PRODUCTS', 'AGAIN', 'PRODUCTS', 'AGAIN'].map((name) => ({
      type: 'vectorize',
      name,
      index_name: cloudflareName(project),
    })),
  );
});

it('leaves an existing metadata index alone when it is named like an object method', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { indexes } = fakeVectorizeApi();
  await deploy(project, user, [{ ...products, metadataIndexes: { constructor: 'string' } }]);

  const next = await deploy(project, user, [
    { ...products, metadataIndexes: { category: 'string' } },
  ]);

  expect(next).toMatchObject({ done: true });
  expect([...indexes.get(cloudflareName(project))!.metadata.keys()]).toEqual([
    'constructor',
    'category',
  ]);
});

it('refuses Vectorize until the platform enables it', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls } = fakeVectorizeApi();
  const refused = await deploy(project, user, [products], false);
  expect(refused.status).toBe(501);
  expect(refused.text).toContain('does not enable Vectorize');
  expect(calls).toEqual([]);
});

it.each([
  ['a used index', false],
  ['an index that is already gone', true],
])('deletes %s with its project', async (_case, gone) => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { indexes } = fakeVectorizeApi();
  await deploy(project, user, [products]);
  const index = indexes.get(cloudflareName(project));
  if (index) {
    index.deleted = gone;
  }

  await deleteProject(project, user);

  expect(index?.deleted).toBe(true);
  const { rows: jobs } = await env.db.execute(
    `SELECT kind, last_error FROM project_cleanup_jobs WHERE project_id = '${project.id}'`,
  );
  expect(jobs).toEqual([]);
});

/** Breaks the call number `position` to the service: Cloudflare fails it, or only its reply is lost. */
function breakOneCall(position: number, carriedOut: boolean): () => number {
  const forward = globalThis.fetch;
  let count = 0;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/vectorize/') && count++ === position) {
      if (carriedOut) {
        await forward(input, init);
      }
      throw new Error('Broken call');
    }
    return forward(input, init);
  });
  return () => count;
}

it.each([true, false])(
  'recovers from any one broken call of a first deploy (carried out: %s)',
  async (carriedOut) => {
    const user = await createTestUser(env.db);
    for (let position = 0; ; position++) {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      skipOrphanSweepDelay();
      const project = await createTestProject(env.db, user.id, `shop-${position}`);
      const { indexes } = fakeVectorizeApi();
      const calls = breakOneCall(position, carriedOut);
      const first = await deploy(project, user, [
        { ...products, metadataIndexes: { a: 'string', b: 'number' } },
      ]);
      if (calls() <= position) {
        expect(first).toMatchObject({ done: true });
        expect(position).toBeGreaterThan(2);
        break;
      }
      expect(first, String(position)).toMatchObject({ done: false });

      expect(
        await deploy(project, user, [
          { ...products, metadataIndexes: { a: 'string', b: 'number' } },
        ]),
        String(position),
      ).toMatchObject({ done: true });
      const index = indexes.get(cloudflareName(project));
      expect(index?.metadata).toEqual(
        new Map([
          ['a', 'string'],
          ['b', 'number'],
        ]),
      );
      expect(indexes.size).toBe(1);
      await deleteProject(project, user);
      expect(index?.deleted).toBe(true);
    }
  },
  60_000,
);

it('takes one of two deploys at once', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { indexes } = fakeVectorizeApi();
  const both = await Promise.all([
    deploy(project, user, [{ ...products, metadataIndexes: { a: 'string', b: 'number' } }]),
    deploy(project, user, [{ ...products, metadataIndexes: { a: 'string', b: 'number' } }]),
  ]);
  expect(both.filter(({ done }) => done)).toHaveLength(1);
  expect(both.filter(({ status }) => status === 409)).toHaveLength(1);
  expect(
    await deploy(project, user, [{ ...products, metadataIndexes: { a: 'string', b: 'number' } }]),
  ).toMatchObject({ done: true });
  const index = indexes.get(cloudflareName(project));
  expect(index?.metadata).toEqual(
    new Map([
      ['a', 'string'],
      ['b', 'number'],
    ]),
  );
  expect(indexes.size).toBe(1);
  await deleteProject(project, user);
  expect(index?.deleted).toBe(true);
});
