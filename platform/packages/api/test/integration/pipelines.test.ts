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
import app, { scheduled } from '../../src/index.ts';
import { resources } from '../../src/schema.ts';
import {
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

function platform(overrides: Partial<TestEnv> = {}, pipelines = true): TestEnv {
  return {
    ...env,
    PLATFORM_CAPABILITIES: JSON.stringify({
      ai: true,
      customDomains: true,
      email: false,
      githubActions: true,
      githubOAuth: true,
      googleOAuth: true,
      managedBuilds: true,
      sandbox: true,
      pipelines,
    }),
    ...overrides,
  };
}

type FakeObject = { id: string; name: string; body: Record<string, unknown> };
type SinkConfig = { bucket: string; path: string; credentials: Record<string, string> };

/**
 * Cloudflare's Pipelines REST API for the routes the platform calls, as measured: a sink's key is
 * checked against its bucket at once, and parts can only be deleted pipeline first, stream last. As
 * documented, a pipeline keeps using its sink as it was until `update_tables`.
 */
function fakePipelinesApi({
  goodKeys = [] as Array<string>,
  limit = 20,
  loseCreateReply = undefined as string | undefined,
  failedUpdates = 0,
  /** A call that Cloudflare carries out, but whose reply never arrives. */
  loseReply = undefined as string | undefined,
  /** A kind that someone else deletes just before the platform does. */
  goneBeforeDelete = undefined as string | undefined,
} = {}) {
  const store = { streams: [], sinks: [], pipelines: [] } as Record<string, Array<FakeObject>>;
  const calls: Array<string> = [];
  const json = (result: unknown) =>
    Response.json({ success: true, errors: [], messages: [], result });
  const failure = (status: number, code: number, message: string) =>
    Response.json({ success: false, errors: [{ code, message }], result: null }, { status });
  const refusedKey = ({ credentials }: SinkConfig) =>
    goodKeys.length > 0 && !goodKeys.includes(credentials.access_key_id)
      ? failure(422, 1012, 'could not authenticate against the bucket')
      : undefined;
  let next = 0;
  /** The sink settings a running pipeline writes with. */
  let writesWith: SinkConfig | undefined;
  const handle = (url: URL, method: string, body: unknown): Response => {
    const [, path] = url.pathname.split('/pipelines/v1/');
    const [kind, id, action] = path.split('/');
    const input = body ? (JSON.parse(String(body)) as Record<string, unknown>) : {};
    const call = [method, kind, action].filter(Boolean).join(' ');
    calls.push(call);
    const reply = answer(kind, id, action, url, method, input);
    if (call === loseReply) {
      loseReply = undefined;
      throw new Error(`Lost ${call} reply`);
    }
    return reply;
  };
  const answer = (
    kind: string,
    id: string | undefined,
    action: string | undefined,
    url: URL,
    method: string,
    input: Record<string, unknown>,
  ): Response => {
    const objects = store[kind];
    if (id === undefined) {
      if (method === 'GET') {
        const named = objects.filter(({ name }) => name === url.searchParams.get('name'));
        return json(
          named.map(({ id: found, name, body: { config } }) => ({ id: found, name, config })),
        );
      }
      const refused = kind === 'sinks' ? refusedKey(input.config as SinkConfig) : undefined;
      if (refused) {
        return refused;
      }
      if (objects.length >= limit) {
        return failure(422, 1099, 'limit reached.');
      }
      const created = { id: `${kind}-${next++}`, name: String(input.name), body: input };
      objects.push(created);
      if (kind === 'pipelines') {
        writesWith = structuredClone(sinkConfig());
      }
      if (loseCreateReply === kind) {
        loseCreateReply = undefined;
        throw new Error(`Lost ${kind} create reply`);
      }
      return json(created);
    }
    const index = objects.findIndex((object) => object.id === id);
    if (index < 0) {
      return failure(404, 1016, 'does not exist');
    }
    if (action === 'update_tables') {
      if (failedUpdates-- > 0) {
        return failure(500, 500, 'Internal Server Error');
      }
      writesWith = structuredClone(sinkConfig());
      return json(objects[index]);
    }
    if (method === 'PATCH') {
      const refused = refusedKey(input.config as SinkConfig);
      if (!refused) {
        Object.assign(objects[index].body.config as SinkConfig, input.config);
      }
      return refused ?? json({ id });
    }
    if (method === 'DELETE') {
      const base = objects[index].name.replace(/_[a-z]+$/, '');
      if (kind !== 'pipelines' && store.pipelines.some(({ name }) => name.startsWith(base))) {
        return failure(422, 1010, 'still in use and cannot be deleted');
      }
      objects.splice(index, 1);
      return goneBeforeDelete === kind ? failure(404, 1000, 'does not exist') : json({});
    }
    return json(objects[index]);
  };
  const cloudflare = mockCfApi();
  const forward = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/r2/buckets') && init?.method === 'POST') {
        return json({ name: (JSON.parse(String(init.body)) as { name: string }).name });
      }
      return url.pathname.includes('/pipelines/v1/')
        ? handle(url, init?.method ?? 'GET', init?.body)
        : forward(input, init);
    }),
  );
  const names = () =>
    Object.values(store)
      .flat()
      .map(({ name }) => name);
  const sinkConfig = () => store.sinks[0]?.body.config as SinkConfig;
  return { calls, cloudflare, names, sinkConfig, store, writesWith: () => writesWith };
}

async function uploadedPipelines(cloudflare: ReturnType<typeof mockCfApi>) {
  const bindings: Array<Record<string, unknown>> = [];
  for (const [url, init] of cloudflare.mock.calls) {
    const request = init as RequestInit | undefined;
    if (
      String(url).includes('/workers/dispatch/') &&
      request?.method === 'PUT' &&
      request.body instanceof FormData
    ) {
      const metadata = JSON.parse(await (request.body.get('metadata') as Blob).text()) as {
        bindings: Array<Record<string, unknown>>;
      };
      bindings.push(...metadata.bindings.filter(({ type }) => type === 'pipelines'));
    }
  }
  return bindings;
}

async function deploy(
  project: { id: string },
  user: { jwt: string },
  pipeline = 'EVENTS',
  target = platform(),
  fields: Record<string, unknown> = {},
) {
  const response = await app.fetch(
    new Request(`http://localhost/projects/${project.id}/deploy`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          assetManifestVersion: 2,
          version: 18,
          bindings: { r2: ['STORAGE'], pipeline },
          ...fields,
        },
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
    target,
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
    platform(),
  );
  expect(response.status, await response.text()).toBe(200);
}

const pipelineRows = (projectId: string) =>
  env.db
    .select({ type: resources.type, cfId: resources.cf_id })
    .from(resources)
    .where(eq(resources.project_id, projectId))
    .then((rows) => rows.filter(({ type }) => type === 'pipeline'));

it('sends each project’s events to its own bucket', async () => {
  const user = await createTestUser(env.db);
  const first = await createTestProject(env.db, user.id, 'shop-one');
  const second = await createTestProject(env.db, user.id, 'shop-two');
  const { cloudflare, store } = fakePipelinesApi();

  expect(await deploy(first, user)).toMatchObject({ done: true });
  expect(await deploy(second, user)).toMatchObject({ done: true });

  const projects = [first, second];
  expect(store.streams.map(({ name }) => name)).toEqual(projects.map(({ id }) => `${id}_stream`));
  expect(store.sinks.map(({ body }) => (body.config as SinkConfig).bucket)).toEqual(
    projects.map(({ id }) => `${id.replace('_', '-')}-storage`),
  );
  expect(store.pipelines.map(({ body }) => body.sql)).toEqual(
    projects.map(({ id }) => `INSERT INTO ${id}_sink SELECT * FROM ${id}_stream`),
  );
  expect(await uploadedPipelines(cloudflare)).toEqual(
    store.streams.map(({ id }) => ({ type: 'pipelines', name: 'EVENTS', stream: id })),
  );
});

it('writes to the bucket an existing project already has', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  await env.db.insert(resources).values({
    id: 'res_storage',
    project_id: project.id,
    type: 'r2',
    cf_id: 'bucket-from-before',
    binding_name: 'STORAGE',
  });
  const { sinkConfig } = fakePipelinesApi();

  expect(await deploy(project, user)).toMatchObject({ done: true });

  expect(sinkConfig().bucket).toBe('bucket-from-before');
});

const withStorage = (...r2: Array<string>) => ({ bindings: { r2, pipeline: 'EVENTS' } });

it('stops a deploy whose storage is not the one the pipeline writes to', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { cloudflare, sinkConfig } = fakePipelinesApi();
  expect(await deploy(project, user)).toMatchObject({ done: true });
  const { bucket } = sinkConfig();
  const saved = await env.db.select().from(resources).where(eq(resources.project_id, project.id));

  const renamed = await deploy(project, user, 'EVENTS', platform(), withStorage('DATA'));

  expect(renamed.done).toBe(false);
  expect(renamed.text).toContain('storage bound as STORAGE, and this app binds DATA');
  // The live app still reads the old bucket, so nothing may change.
  expect(sinkConfig().bucket).toBe(bucket);
  expect(await uploadedPipelines(cloudflare)).toHaveLength(1);
  expect(await env.db.select().from(resources).where(eq(resources.project_id, project.id))).toEqual(
    saved,
  );

  const both = await deploy(project, user, 'EVENTS', platform(), withStorage('DATA', 'STORAGE'));
  expect(both).toMatchObject({ done: true });
  expect(sinkConfig().bucket).toBe(bucket);
});

it('writes to the new storage when the first deploy failed before the app could send', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { sinkConfig, store, writesWith } = fakePipelinesApi({ loseCreateReply: 'pipelines' });
  expect(await deploy(project, user)).toMatchObject({ done: false });

  const renamed = await deploy(project, user, 'EVENTS', platform(), withStorage('DATA'));

  expect(renamed).toMatchObject({ done: true });
  expect(sinkConfig().bucket).toMatch(/-data$/);
  expect(writesWith()?.bucket).toBe(sinkConfig().bucket);
  expect(Object.values(store).map((objects) => objects.length)).toEqual([1, 1, 1]);
});

it('binds the pipeline in the script of void/live as well as the app', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { cloudflare, store } = fakePipelinesApi();

  const result = await deploy(project, user, 'EVENTS', platform(), {
    live: {
      bindingName: 'VOID_LIVE',
      className: 'VoidLiveStreamDurableObject',
      storage: 'sqlite',
      classes: ['VoidLiveStreamDurableObject'],
    },
  });

  expect(result).toMatchObject({ done: true });
  const pipeline = { type: 'pipelines', name: 'EVENTS', stream: store.streams[0].id };
  expect(await uploadedPipelines(cloudflare)).toEqual([pipeline, pipeline]);
});

it('keeps the pipeline when the binding is renamed', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls, cloudflare } = fakePipelinesApi();
  await deploy(project, user);
  calls.length = 0;

  expect(await deploy(project, user, 'CLICKS')).toMatchObject({ done: true });

  expect(calls).toEqual([]);
  const [before, after] = await uploadedPipelines(cloudflare);
  expect(after).toEqual({ ...before, name: 'CLICKS' });
});

it('says which R2 key to replace, and finishes the pipeline once it is', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { cloudflare, store } = fakePipelinesApi({ goodKeys: ['another-key'] });

  const failed = await deploy(project, user);

  expect(failed.done).toBe(false);
  expect(failed.text).toContain('could not authenticate against the bucket');
  // Deleting a project would not help here.
  expect(failed.text).toContain('needs an R2 key that opens every bucket');
  expect(failed.text).toContain('#r2-upload-credentials');
  expect(failed.text).not.toContain('can have 20 of each');

  const replaced = platform({ R2_ACCESS_KEY_ID: 'another-key' });
  expect(await deploy(project, user, 'EVENTS', replaced)).toMatchObject({ done: true });
  expect(Object.values(store).map((objects) => objects.length)).toEqual([1, 1, 1]);
  expect(await uploadedPipelines(cloudflare)).toEqual([
    { type: 'pipelines', name: 'EVENTS', stream: store.streams[0].id },
  ]);
});

it('deletes the stream of a deploy that failed halfway with the project', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { names } = fakePipelinesApi({ goodKeys: ['another-key'] });
  expect(await deploy(project, user)).toMatchObject({ done: false });

  await deleteProject(project, user);

  expect(names()).toEqual([]);
});

describe.each(['streams', 'sinks', 'pipelines'])(
  'when the reply to creating %s is lost',
  (kind) => {
    it('deletes every part with the project', async () => {
      const user = await createTestUser(env.db);
      const project = await createTestProject(env.db, user.id, 'shop');
      const { names } = fakePipelinesApi({ loseCreateReply: kind });
      expect((await deploy(project, user)).text).toContain(`Lost ${kind} create reply`);

      await deleteProject(project, user);

      expect(names()).toEqual([]);
    });

    it('finishes on the next deploy, even with the account’s last slot', async () => {
      const user = await createTestUser(env.db);
      const project = await createTestProject(env.db, user.id, 'shop');
      const { cloudflare, store } = fakePipelinesApi({ limit: 1, loseCreateReply: kind });
      expect(await deploy(project, user)).toMatchObject({ done: false });

      expect(await deploy(project, user)).toMatchObject({ done: true });

      expect(Object.values(store).map((objects) => objects.length)).toEqual([1, 1, 1]);
      expect(await uploadedPipelines(cloudflare)).toEqual([
        { type: 'pipelines', name: 'EVENTS', stream: store.streams[0].id },
      ]);
    });
  },
);

it('says how many projects can have a pipeline when no more fit', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  fakePipelinesApi({ limit: 0 });
  const failed = await deploy(project, user);
  expect(failed.text).toContain('limit reached. Each project');
  expect(failed.text).toContain('can have 20 of each');
  expect(await pipelineRows(project.id)).toEqual([]);
});

it('refuses a pipeline until the platform enables it', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls } = fakePipelinesApi();
  const refused = await deploy(project, user, 'EVENTS', platform({}, false));
  expect(refused.status).toBe(501);
  expect(refused.text).toContain('does not enable Basin Pipelines');
  expect(calls).toEqual([]);
});

it('deletes all three parts with the project, and only its own', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const other = await createTestProject(env.db, user.id, 'other');
  const { names } = fakePipelinesApi();
  await deploy(project, user);
  await deploy(other, user);

  await deleteProject(project, user);

  expect(names()).toEqual([`${other.id}_stream`, `${other.id}_sink`, `${other.id}_pipeline`]);
});

async function runHourly(target: TestEnv): Promise<void> {
  await scheduled(
    { cron: '0 * * * *', scheduledTime: Date.now() } as ScheduledController,
    target as unknown as Parameters<typeof scheduled>[1],
    createMockExecutionContext(),
  );
}

it.each(['PATCH sinks', 'POST pipelines update_tables'])(
  'goes back to the old R2 key after the reply to %s was lost',
  async (loseReply) => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'shop');
    const { calls, sinkConfig, writesWith } = fakePipelinesApi({ loseReply });
    await deploy(project, user);
    const old = sinkConfig().credentials;
    await runHourly(platform({ R2_SECRET_ACCESS_KEY: 'new-secret' }));
    expect(sinkConfig().credentials.secret_access_key).toBe('new-secret');

    // The administrator restores the old key and revokes the new one.
    await runHourly(platform());

    expect(sinkConfig().credentials).toEqual(old);
    expect(writesWith()?.credentials).toEqual(old);
    calls.length = 0;
    await runHourly(platform());
    expect(calls).toEqual([]);
  },
);

it.each(['pipelines', 'sinks', 'streams'])(
  'deletes the other parts when %s are already gone',
  async (goneBeforeDelete) => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'shop');
    const { names } = fakePipelinesApi({ goneBeforeDelete });
    expect(await deploy(project, user)).toMatchObject({ done: true });

    await deleteProject(project, user);

    expect(names()).toEqual([]);
  },
);

it('accepts another binding name for the bucket the pipeline writes to', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { sinkConfig } = fakePipelinesApi();
  // Bucket names are lowercase, so both names lead to the same one.
  await env.db.insert(resources).values({
    id: 'res_storage',
    project_id: project.id,
    type: 'r2',
    cf_id: `${project.id.replace('_', '-')}-storage`,
    binding_name: 'storage',
  });

  for (const name of ['STORAGE', 'STORAGE', 'storage', 'Storage']) {
    const deployed = await deploy(project, user, 'EVENTS', platform(), withStorage(name));
    expect(deployed, name).toMatchObject({ done: true });
  }

  expect(sinkConfig().bucket).toBe(`${project.id.replace('_', '-')}-storage`);
  expect((await deploy(project, user, 'EVENTS', platform(), withStorage('DATA'))).done).toBe(false);
});

it('gives every sink a replaced R2 key, once', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'shop');
  const { calls, cloudflare, sinkConfig, writesWith } = fakePipelinesApi({ failedUpdates: 1 });
  await deploy(project, user);
  const hourly = async (target: TestEnv) => {
    calls.length = 0;
    await runHourly(target);
    return calls;
  };

  // The sink was just created with this key.
  expect(await hourly(platform())).toEqual([]);

  // A rolled key keeps its ID.
  const rolled = platform({ R2_SECRET_ACCESS_KEY: 'rolled-secret' });
  expect(await hourly(rolled)).toContain('PATCH sinks');
  expect(sinkConfig()).toMatchObject({
    path: 'pipelines',
    credentials: { secret_access_key: 'rolled-secret' },
  });
  // Updating the pipeline failed, so the next run tries again.
  await hourly(rolled);
  expect(writesWith()?.credentials.secret_access_key).toBe('rolled-secret');
  expect(await hourly(rolled)).toEqual([]);

  // The refresh must not lose which stream the Worker binds.
  expect(await deploy(project, user, 'EVENTS', rolled)).toMatchObject({ done: true });
  const [before, after] = await uploadedPipelines(cloudflare);
  expect(after).toEqual(before);
});
