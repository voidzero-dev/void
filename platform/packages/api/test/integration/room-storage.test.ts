import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { APP_SOCKET_TAG } from '@void/edge/app-call';
import { eq } from 'drizzle-orm';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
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
import { durableObjectWorkerName } from '../../src/provisioning/durable-objects.ts';
import { deployments, projectCleanupJobs, projects, resources } from '../../src/schema.ts';
import {
  clearTables,
  createTestProject,
  createTestProjectSecret,
  createTestUser,
  mockCfApi,
  readAllEvents,
  setupEnv,
  skipOrphanSweepDelay,
  teardownEnv,
} from './helpers.ts';
import type { MockCfApiHandle, TestEnv } from './helpers.ts';

const voidRuntime = join(import.meta.dirname, '../../../../../packages/void/src/runtime');
const runtimeImport = (path: string) => JSON.stringify(join(voidRuntime, path));
const context = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

let env: TestEnv;
let directory: string;
let roomWorker: string;

/**
 * A Worker with one real `defineRoom()` route that saves every message in the room's SQLite, and
 * one real live stream at `/live`.
 */
async function buildRoomWorker(): Promise<string> {
  const entry = join(directory, 'entry.ts');
  await writeFile(
    entry,
    `import { defineRoom } from ${runtimeImport('ws/index.ts')};
import { getRoom } from ${runtimeImport('ws/room.ts')};
import { __registerWebSocketRoutes, createWebSocketDurableObject, forwardWebSocketRequest } from ${runtimeImport('ws/server.ts')};
import { defineLiveStream } from ${runtimeImport('live/index.ts')};
import { createLiveDurableObject } from ${runtimeImport('live/server.ts')};

const any = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
const room = defineRoom({
  messages: { client: any, server: any },
  async onMessage(ctx, event) {
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS messages (text TEXT)');
    ctx.storage.sql.exec('INSERT INTO messages VALUES (?)', event.text);
    await ctx.room.broadcast({ saved: event.text });
  },
  onRequest(ctx) {
    const tables = ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'messages'").toArray();
    const messages = tables.length ? ctx.storage.sql.exec('SELECT text FROM messages').toArray() : [];
    return Response.json({ code: 'CODE_VERSION', messages: messages.map(({ text }) => text) });
  },
  actions: {
    announce: (ctx, text) => ctx.room.broadcast({ announced: text }),
  },
});
const route = { pattern: '/chat/:room', params: ['room'], className: 'ChatWs', bindingName: 'ChatWs', mode: 'room' };
export const ChatWs = createWebSocketDurableObject(room, route);
__registerWebSocketRoutes([route]);

const news = defineLiveStream({ id: 'news', allowAnonymousControl: true });
export const VoidLiveStreamDurableObject = createLiveDurableObject();

export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/announce') {
      await getRoom('/chat/[room]', { params: { room: 'general' }, env }).actions.announce(searchParams.get('text'));
      return new Response('announced');
    }
    if (pathname === '/live') {
      const ctx = { env, req: { raw: request } };
      if (request.method === 'PUT') {
        await news.withEnv(env).publish('headlines', await request.json());
        return new Response('published');
      }
      return request.method === 'POST' ? news.control(ctx) : news.connect(ctx);
    }
    return forwardWebSocketRequest(request, env, route);
  },
};
`,
  );
  await build({
    configFile: false,
    logLevel: 'silent',
    ssr: { noExternal: true },
    build: {
      outDir: join(directory, 'dist'),
      ssr: entry,
      target: 'esnext',
      rollupOptions: {
        external: [/^cloudflare:/, /^node:/],
        output: { entryFileNames: 'index.js', codeSplitting: false },
      },
    },
  });
  // Deploys send modules through `btoa`, which takes one byte per character.
  return readFile(join(directory, 'dist/index.js'), 'latin1');
}

beforeAll(async () => {
  env = await setupEnv();
  directory = await mkdtemp(join(tmpdir(), 'void-room-storage-'));
  roomWorker = await buildRoomWorker();
}, 60_000);
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The body of the last upload of a script. */
function lastUpload(cf: MockCfApiHandle, script: string): FormData {
  const uploads: Array<FormData> = [];
  for (const [url, init] of cf.mock.calls) {
    const request = init as RequestInit | undefined;
    if (String(url).endsWith(`/scripts/${script}`) && request?.body instanceof FormData) {
      uploads.push(request.body);
    }
  }
  return uploads.at(-1)!;
}

/** The module a room script was last uploaded with to export its class. */
function uploadedEntry(cf: MockCfApiHandle, script: string): Promise<string> {
  return (lastUpload(cf, script).get('__void_durable_entry.js') as Blob).text();
}

/** Fail the next upload of a script, as a Cloudflare error would. */
function failNextUpload(cf: MockCfApiHandle, script: string): void {
  const respond = cf.getMockImplementation() as typeof fetch;
  let failed = false;
  cf.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!failed && init?.method === 'PUT' && String(input).endsWith(`/scripts/${script}`)) {
      failed = true;
      return Response.json({ success: false, errors: [] }, { status: 500 });
    }
    return respond(input, init);
  });
}

async function createRoomProject() {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'room-app');
  const cf = mockCfApi();
  skipOrphanSweepDelay();
  const headers = { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' };

  async function activeId() {
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    return row.active_deployment_id!;
  }

  async function deploy(code: string, rooms: ReadonlyArray<string>) {
    return readAllEvents(
      await app.fetch(
        new Request(`http://localhost/projects/${project.id}/deploy`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            manifest: {
              version: 3,
              assetManifestVersion: 2,
              type: 'void',
              compatibilityDate: '2026-10-01',
              compatibilityFlags: ['nodejs_compat'],
              bindings: {},
              live: {
                bindingName: 'VOID_LIVE',
                className: 'VoidLiveStreamDurableObject',
                storage: 'sqlite',
                classes: ['VoidLiveStreamDurableObject'],
              },
              // The CLI leaves `websocket` out for an app without WebSocket routes.
              ...(rooms.length > 0 && {
                websocket: {
                  routes: rooms.map((className) => ({
                    pattern: '/chat/:room',
                    filePath: 'chat/[room].ws.ts',
                    className,
                    mode: 'room',
                    hasAuthGate: false,
                  })),
                  classes: rooms,
                },
              }),
            },
            assetManifest: {},
            workerFiles: {
              'index.js': btoa(roomWorker.replace('CODE_VERSION', code)),
            },
          }),
        }),
        env,
        context,
      ),
    );
  }

  return {
    project,
    cf,
    deploy,
    async publish(code: string, rooms: ReadonlyArray<string> = ['ChatWs']): Promise<string> {
      expect(await deploy(code, rooms)).toContainEqual(expect.objectContaining({ event: 'done' }));
      return activeId();
    },
    async rollback(deploymentId: string): Promise<void> {
      const response = await app.fetch(
        new Request(`http://localhost/projects/${project.id}/rollback`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ deploymentId }),
        }),
        env,
        context,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await activeId()).toBe(deploymentId);
    },
    async deleteProject(): Promise<void> {
      const response = await app.fetch(
        new Request(`http://localhost/projects/${project.id}`, { method: 'DELETE', headers }),
        env,
        context,
      );
      expect(response.status, await response.clone().text()).toBe(200);
    },
    /** The storage the script that serves the app binds for its room class. */
    async activeRoomStorage(): Promise<string | undefined> {
      const script = cf.state.hostScripts.get(`user-${project.slug}-${await activeId()}`)!;
      return script.bindings.find(({ name }) => name === 'ChatWs')?.namespace_id;
    },
    /**
     * Run deployments in workerd, by default the active one, as Cloudflare would: each app script,
     * and every script that owns storage it binds, with the code each was last uploaded with.
     */
    async run<T>(
      visit: (runtime: Miniflare) => Promise<T>,
      deploymentIds?: ReadonlyArray<string>,
    ): Promise<T> {
      const scripts = cf.state.hostScripts;
      const owners = new Map(
        [...scripts].flatMap(([scriptName, { classes }]) =>
          [...classes].map(([className, id]) => [id, { scriptName, className }] as const),
        ),
      );
      const names = new Set(
        (deploymentIds ?? [await activeId()]).map((id) => `user-${project.slug}-${id}`),
      );
      const workers = [];
      // Owners join the set while it is walked.
      for (const name of names) {
        const objects = scripts
          .get(name)!
          .bindings.filter(({ type }) => type === 'durable_object_namespace')
          .map(
            (binding) =>
              [
                binding.name!,
                {
                  ...owners.get(binding.namespace_id!)!,
                  useSQLite: true,
                  unsafeUniqueKey: binding.namespace_id!,
                },
              ] as const,
          );
        for (const [, { scriptName }] of objects) {
          names.add(scriptName);
        }
        const body = lastUpload(cf, name);
        const { main_module: main } = JSON.parse(await (body.get('metadata') as Blob).text()) as {
          main_module: string;
        };
        const modules = await Promise.all(
          [...body].flatMap(([path, part]) =>
            path !== 'metadata' && part instanceof Blob
              ? [part.text().then((contents) => ({ path, contents }))]
              : [],
          ),
        );
        workers.push({
          name,
          compatibilityDate: '2026-10-01',
          compatibilityFlags: ['nodejs_compat'],
          modulesRoot: join(directory, name),
          // Miniflare runs the first module as the main one.
          modules: [
            ...modules.filter(({ path }) => path === main),
            ...modules.filter(({ path }) => path !== main),
          ].map(({ path, contents }) => ({
            type: 'ESModule' as const,
            path: join(directory, name, path),
            contents,
          })),
          durableObjects: Object.fromEntries(objects),
        });
      }
      const runtime = new Miniflare(
        convertV4MiniflareOptions({
          resourcePersistencePath: join(directory, 'state', project.id),
          workers,
        }),
      );
      try {
        return await visit(runtime);
      } finally {
        await runtime.dispose();
      }
    },
  };
}

async function readRoom(runtime: Miniflare): Promise<unknown> {
  return (await runtime.dispatchFetch('http://app.test/chat/general')).json();
}

/** Connect to the room, say something, and wait for the room to say it saved it. */
async function say(runtime: Miniflare, text: string): Promise<void> {
  const { webSocket } = await runtime.dispatchFetch('http://app.test/chat/general', {
    headers: { Upgrade: 'websocket' },
  });
  const saved = new Promise<string>((resolve) => {
    webSocket!.addEventListener('message', ({ data }) => resolve(String(data)), { once: true });
  });
  webSocket!.accept();
  webSocket!.send(JSON.stringify({ text }));
  expect(JSON.parse(await saved)).toEqual({ saved: text });
  webSocket!.close(1000);
}

describe('WebSocket room storage on managed deployments', () => {
  it('stays bound to the app across a deploy and a rollback', async () => {
    const { publish, rollback, activeRoomStorage } = await createRoomProject();
    const first = await publish('one');
    const storage = await activeRoomStorage();
    expect(storage).toEqual(expect.any(String));

    await publish('two');
    expect.soft(await activeRoomStorage(), 'after a deploy').toBe(storage);
    await rollback(first);
    expect(await activeRoomStorage(), 'after a rollback').toBe(storage);
  });

  it('keeps what a room saved when the app is deployed again and rolled back', async () => {
    const project = await createRoomProject();
    const first = await project.publish('one');
    await project.run((runtime) => say(runtime, 'before the deploy'));
    // A restart without a deploy already keeps it.
    expect(await project.run(readRoom)).toEqual({ code: 'one', messages: ['before the deploy'] });

    await project.publish('two');
    expect.soft(await project.run(readRoom), 'after a deploy').toEqual({
      code: 'two',
      messages: ['before the deploy'],
    });
    await project.run((runtime) => say(runtime, 'before the rollback'));

    await project.rollback(first);
    expect(await project.run(readRoom), 'after a rollback').toEqual({
      code: 'one',
      messages: ['before the deploy', 'before the rollback'],
    });
  }, 60_000);

  it('reaches a socket and a live stream opened before a deploy from the new release', async () => {
    const project = await createRoomProject();
    const first = await project.publish('one');
    const second = await project.publish('two');
    const page = 'http://app.test';
    await project.run(
      async (runtime) => {
        // The first script serves requests here, so these connect as they did before the deploy.
        const { webSocket } = await runtime.dispatchFetch(`${page}/chat/general`, {
          headers: { Upgrade: 'websocket' },
        });
        const heard: Array<unknown> = [];
        webSocket!.addEventListener('message', ({ data }) => heard.push(JSON.parse(String(data))));
        webSocket!.accept();
        const connectionId = crypto.randomUUID();
        const stream = await runtime.dispatchFetch(`${page}/live?connectionId=${connectionId}`);
        let events = '';
        const decoder = new TextDecoder();
        const read = async () => {
          for await (const chunk of stream.body!) {
            events += decoder.decode(chunk as Uint8Array, { stream: true });
          }
        };
        // The stream breaks off when the runtime stops.
        void read().catch(() => {});
        const subscribed = await runtime.dispatchFetch(`${page}/live`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            connectionId,
            operations: [{ kind: 'subscribe', id: 'first', topic: 'headlines' }],
          }),
        });
        expect(await subscribed.json()).toMatchObject({ accepted: true, results: [{ ok: true }] });

        const next = await runtime.getWorker(`user-${project.project.slug}-${second}`);
        await next.fetch(`${page}/announce?text=deployed`);
        await next.fetch(`${page}/live`, { method: 'PUT', body: JSON.stringify('deployed') });

        const heardBoth = () => heard.length > 0 && events.includes('"deployed"');
        await vi.waitUntil(heardBoth, { timeout: 5000 }).catch(() => {});
        expect.soft(heard).toEqual([{ announced: 'deployed' }]);
        expect(events).toContain('"data":"deployed"');
        webSocket!.close(1000);
      },
      [first, second],
    );
  }, 60_000);

  it('starts rooms empty on the first deploy after a platform upgrade, then keeps them', async () => {
    const { project, cf, deploy, publish, rollback, activeRoomStorage } = await createRoomProject();
    const first = await publish('one');
    const host = await durableObjectWorkerName(project.id, 'ChatWs');
    // Make it a deployment of an earlier platform release, whose script held its own rooms.
    const script = `user-${project.slug}-${first}`;
    cf.state.hostScripts.delete(host);
    cf.seedHostScript({
      scriptName: script,
      classes: { ChatWs: 'ns_before_upgrade' },
      bindings: [
        { type: 'plain_text', name: '__VOID_PROXY_TOKEN', text: 'mock-proxy-token' },
        {
          type: 'durable_object_namespace',
          name: 'ChatWs',
          class_name: 'ChatWs',
          namespace_id: 'ns_before_upgrade',
        },
      ],
    });
    const [{ manifest }] = await env.db.select().from(deployments).where(eq(deployments.id, first));
    const { durableObjects: _hosted, ...earlier } = JSON.parse(manifest!) as Record<
      string,
      unknown
    >;
    await env.db
      .update(deployments)
      .set({ manifest: JSON.stringify(earlier) })
      .where(eq(deployments.id, first));
    await env.db.delete(resources).where(eq(resources.project_id, project.id));
    const hostRelease = () =>
      cf.state.hostScripts
        .get(host)!
        .bindings.find(({ name }) => name === '__VOID_DURABLE_DEPLOYMENT')!.text;

    // A first deploy that fails after its rooms moved leaves the earlier deployment as it was.
    const put = env.ROUTING.put.bind(env.ROUTING);
    let failed = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
      if (key === project.slug && !failed) {
        failed = true;
        throw new Error('routing write failed');
      }
      return put(key, value, options);
    });
    expect(await deploy('failed', ['ChatWs'])).toContainEqual(
      expect.objectContaining({ event: 'error' }),
    );
    expect(failed).toBe(true);
    expect(await activeRoomStorage()).toBe('ns_before_upgrade');
    expect(hostRelease()).toBe('');

    const second = await publish('two');
    const storage = await activeRoomStorage();
    expect(storage).not.toBe('ns_before_upgrade');
    expect(hostRelease()).toBe(second);

    // The earlier deployment still serves its own rooms, and the lasting ones wait.
    await rollback(first);
    expect(await activeRoomStorage()).toBe('ns_before_upgrade');
    expect(hostRelease()).toBe('');

    const third = await publish('three');
    expect(await activeRoomStorage()).toBe(storage);
    expect(hostRelease()).toBe(third);
  });

  it('keeps the rooms of a removed route for when it returns, and closes its open sockets', async () => {
    const { project, cf, publish, activeRoomStorage } = await createRoomProject();
    await publish('one');
    const storage = await activeRoomStorage();
    await publish('removed', []);
    expect(await activeRoomStorage()).toBeUndefined();

    // A socket the room accepted before the deploy reaches the idle class with its next message.
    const host = await durableObjectWorkerName(project.id, 'ChatWs');
    const runtime = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-10-01',
        modules: [
          {
            type: 'ESModule',
            path: 'main.js',
            contents: `import { ChatWs as Idle } from './idle.js';
              export class ChatWs extends Idle {
                fetch() {
                  const [client, server] = Object.values(new WebSocketPair());
                  this.ctx.acceptWebSocket(server);
                  return new Response(null, { status: 101, webSocket: client });
                }
              }
              export default { fetch: (request, env) => env.ROOM.getByName('general').fetch(request) };`,
          },
          { type: 'ESModule', path: 'idle.js', contents: await uploadedEntry(cf, host) },
        ],
        durableObjects: { ROOM: { className: 'ChatWs', useSQLite: true } },
      }),
    );
    try {
      const { webSocket } = await runtime.dispatchFetch('http://app.test/', {
        headers: { Upgrade: 'websocket' },
      });
      const closed = new Promise<number>((resolve) => {
        webSocket!.addEventListener('close', ({ code }) => resolve(code), { once: true });
      });
      webSocket!.accept();
      webSocket!.send('hello');
      expect(await closed).toBe(1012);
    } finally {
      await runtime.dispose();
    }

    await publish('returned');
    expect(await activeRoomStorage()).toBe(storage);
  }, 30_000);

  it.each(['deploys', 'rolls back'])(
    '%s after a deploy failed before it created a new room script',
    async (action) => {
      const { project, cf, deploy, publish, rollback, activeRoomStorage } =
        await createRoomProject();
      const first = await publish('one', []);
      await publish('two', []);
      failNextUpload(cf, await durableObjectWorkerName(project.id, 'ChatWs'));
      expect(await deploy('three', ['ChatWs'])).toContainEqual(
        expect.objectContaining({ event: 'error', message: expect.stringContaining('HTTP 500') }),
      );

      await (action === 'deploys' ? publish('four', []) : rollback(first));

      await publish('five', ['ChatWs']);
      expect(await activeRoomStorage()).toEqual(expect.any(String));
    },
    30_000,
  );

  it('refuses a secret that has the name of a new class before it creates the class', async () => {
    const { project, cf, deploy } = await createRoomProject();
    await createTestProjectSecret(env.db, env, project.id, 'VOID_LIVE', 'value');
    expect(await deploy('one', ['ChatWs'])).toContainEqual(
      expect.objectContaining({
        event: 'error',
        message: expect.stringContaining('project secrets use binding names: VOID_LIVE.'),
      }),
    );
    expect([...cf.state.hostScripts.keys()]).toEqual([]);
    expect(
      await env.db.select().from(resources).where(eq(resources.project_id, project.id)),
    ).toEqual([]);
  });

  it("closes another app's quiet connection when its timer wakes a removed room", async () => {
    const { project, cf, publish } = await createRoomProject();
    await publish('one');
    await publish('two', []);
    const host = await durableObjectWorkerName(project.id, 'ChatWs');
    const runtime = new Miniflare(
      convertV4MiniflareOptions({
        name: 'app',
        compatibilityDate: '2026-10-01',
        modulesRoot: '/',
        modules: [
          {
            type: 'ESModule',
            path: '/main.js',
            // A room holds the connection, then the platform's class replaces it.
            contents: `import { DurableObject } from 'cloudflare:workers';
              import { ChatWs as Idle } from './idle.js';
              let removed = false;
              class Room extends DurableObject {
                async fetch() {
                  const [client, server] = Object.values(new WebSocketPair());
                  this.ctx.acceptWebSocket(server, ['${APP_SOCKET_TAG}']);
                  await this.ctx.storage.setAlarm(Date.now() + 1000);
                  return new Response(null, { status: 101, webSocket: client });
                }
                alarm() {}
              }
              export class ChatWs extends DurableObject {
                constructor(ctx, env) {
                  super(ctx, env);
                  const room = new (removed ? Idle : Room)(ctx, env);
                  room.left = async () => [ctx.getWebSockets().filter((ws) => ws.readyState === 1).length, await ctx.storage.getAlarm()];
                  Object.getPrototypeOf(room).inspect = function () { return this.left(); };
                  return room;
                }
              }
              export default {
                async fetch(request, env) {
                  const room = env.ROOM.getByName('general');
                  const { pathname } = new URL(request.url);
                  if (pathname === '/remove') { removed = true; return new Response(); }
                  return pathname === '/left' ? Response.json(await room.inspect()) : room.fetch(request);
                },
              };`,
          },
          { type: 'ESModule', path: '/idle.js', contents: await uploadedEntry(cf, host) },
        ],
        durableObjects: { ROOM: { className: 'ChatWs', useSQLite: true } },
      }),
    );
    try {
      const { webSocket } = await runtime.dispatchFetch('http://app.test/', {
        headers: { Upgrade: 'websocket' },
      });
      webSocket!.accept();
      await runtime.dispatchFetch('http://app.test/remove');
      await runtime.unsafeEvictDurableObject('app', 'ChatWs', { name: 'general' });
      // Nothing but the timer wakes it.
      await sleep(2000);
      const left = await runtime.dispatchFetch('http://app.test/left');
      expect(await left.json()).toEqual([0, null]);
    } finally {
      await runtime.dispose();
    }
  });

  it('deletes the room and live scripts with the project, also when a bucket is left to empty', async () => {
    const { project, cf, publish, deleteProject } = await createRoomProject();
    await publish('one');
    await env.db.insert(resources).values({
      id: 'res_room_bucket',
      project_id: project.id,
      type: 'r2',
      cf_id: 'room-bucket',
      binding_name: 'STORAGE',
    });

    await deleteProject();

    expect([...cf.state.hostScripts.keys()]).toEqual([]);
    expect(
      await env.db.select().from(resources).where(eq(resources.project_id, project.id)),
    ).toEqual([]);
    // Only the bucket, which is emptied in steps, is left for the scheduled cleanup.
    const jobs = await env.db
      .select({ payload: projectCleanupJobs.payload })
      .from(projectCleanupJobs);
    expect(jobs).toEqual([{ payload: { type: 'r2', cfId: 'room-bucket' } }]);
  });

  it('deploys as many classes as a project can have, and refuses one more', async () => {
    const { project, cf, deploy, publish } = await createRoomProject();
    // The live stream is the 32nd class.
    const rooms = Array.from({ length: 31 }, (_, index) => `Room${index}Ws`);
    const hosts = () =>
      [...cf.state.hostScripts.keys()].filter((name) => name.startsWith('void-do-'));
    const full = await publish('full', rooms);
    expect(hosts()).toHaveLength(32);

    expect(await deploy('over', [...rooms, 'OneMoreWs'])).toContainEqual(
      expect.objectContaining({
        event: 'error',
        message: expect.stringContaining('would have 33 Durable Object classes'),
      }),
    );
    expect(hosts()).toHaveLength(32);
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    expect(row.active_deployment_id).toBe(full);
  }, 60_000);

  it('uses no place in the limit for classes a failed deploy never tried to create', async () => {
    const { project, cf, deploy, publish } = await createRoomProject();
    // With the live stream, as many classes as a project can have.
    const rooms = Array.from({ length: 31 }, (_, index) => `Room${index}Ws`);
    failNextUpload(cf, await durableObjectWorkerName(project.id, 'Room0Ws'));
    expect(await deploy('full', rooms)).toContainEqual(
      expect.objectContaining({ event: 'error', message: expect.stringContaining('HTTP 500') }),
    );

    // The class whose upload failed is taken up again, and the others were never recorded.
    await publish('one room', ['Room0Ws']);
    await publish('another room', ['Room0Ws', 'OtherWs']);
  }, 60_000);

  it('uses no place in the limit for a class that failed and is not deployed again', async () => {
    const { project, cf, deploy, publish } = await createRoomProject();
    failNextUpload(cf, await durableObjectWorkerName(project.id, 'FailedWs'));
    expect(await deploy('failed', ['FailedWs'])).toContainEqual(
      expect.objectContaining({ event: 'error', message: expect.stringContaining('HTTP 500') }),
    );

    // With the live stream, exactly as many classes as a project can have.
    const rooms = Array.from({ length: 31 }, (_, index) => `Room${index}Ws`);
    await publish('full', rooms);
    // Now that every place is taken, the failed class is one over like any other.
    for (const className of ['FailedWs', 'OneMoreWs']) {
      expect(await deploy('over', [...rooms, className])).toContainEqual(
        expect.objectContaining({
          event: 'error',
          message: expect.stringContaining('would have 33 Durable Object classes'),
        }),
      );
    }
    await publish('still full', rooms);
  }, 60_000);

  it('refuses more classes than a project can have before it creates any', async () => {
    const { project, cf, deploy } = await createRoomProject();
    const rooms = Array.from({ length: 33 }, (_, index) => `Room${index}Ws`);
    expect(await deploy('one', rooms)).toContainEqual(
      expect.objectContaining({
        event: 'error',
        message: expect.stringContaining(
          'would have 34 Durable Object classes, and the limit is 32',
        ),
      }),
    );
    expect([...cf.state.hostScripts.keys()]).toEqual([]);
    expect(
      await env.db.select().from(resources).where(eq(resources.project_id, project.id)),
    ).toEqual([]);
  });
});
