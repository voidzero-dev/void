import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { deployments, projects, resources } from '../../src/schema.ts';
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
import type { MockCfApiHandle, TestEnv } from './helpers.ts';

const wsRuntime = join(import.meta.dirname, '../../../../../packages/void/src/runtime/ws');
const context = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

let env: TestEnv;
let directory: string;
let roomWorker: string;

/** A Worker with one real `defineRoom()` route that saves every message in the room's SQLite. */
async function buildRoomWorker(): Promise<string> {
  const entry = join(directory, 'entry.ts');
  await writeFile(
    entry,
    `import { defineRoom } from ${JSON.stringify(join(wsRuntime, 'index.ts'))};
import { createWebSocketDurableObject, forwardWebSocketRequest } from ${JSON.stringify(join(wsRuntime, 'server.ts'))};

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
});
const route = { pattern: '/chat/:room', params: ['room'], className: 'ChatWs', bindingName: 'ChatWs', mode: 'room' };
export const ChatWs = createWebSocketDurableObject(room, route);
export default { fetch: (request, env) => forwardWebSocketRequest(request, env, route) };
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
    /** The storage the script that serves the app binds for its room class. */
    async activeRoomStorage(): Promise<string | undefined> {
      const script = cf.state.hostScripts.get(`user-${project.slug}-${await activeId()}`)!;
      return script.bindings.find(({ name }) => name === 'ChatWs')?.namespace_id;
    },
    /**
     * Run the active deployment in workerd, as Cloudflare would: the app script, and the script
     * that owns the room storage the app binds, each with the code it was last uploaded with.
     */
    async run<T>(visit: (runtime: Miniflare) => Promise<T>): Promise<T> {
      const appScript = `user-${project.slug}-${await activeId()}`;
      const storage = (await this.activeRoomStorage())!;
      const [owner] = [...cf.state.hostScripts].find(([, { classes }]) =>
        [...classes.values()].includes(storage),
      )!;
      const worker = async (name: string) => {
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
        return {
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
          durableObjects: {
            ChatWs: {
              className: 'ChatWs',
              scriptName: owner,
              useSQLite: true,
              unsafeUniqueKey: storage,
            },
          },
        };
      };
      const runtime = new Miniflare(
        convertV4MiniflareOptions({
          resourcePersistencePath: join(directory, 'state', project.id),
          workers: await Promise.all([...new Set([appScript, owner])].map(worker)),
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

  it('starts rooms empty on the first deploy after a platform upgrade, then keeps them', async () => {
    const { project, cf, publish, rollback, activeRoomStorage } = await createRoomProject();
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

  it('refuses more classes than a project can have before it creates any', async () => {
    const { project, cf, deploy } = await createRoomProject();
    const rooms = Array.from({ length: 33 }, (_, index) => `Room${index}Ws`);
    expect(await deploy('one', rooms)).toContainEqual(
      expect.objectContaining({
        event: 'error',
        message: expect.stringContaining(
          'would have 33 Durable Object classes, and the limit is 32',
        ),
      }),
    );
    expect([...cf.state.hostScripts.keys()]).toEqual([]);
    expect(
      await env.db.select().from(resources).where(eq(resources.project_id, project.id)),
    ).toEqual([]);
  });
});
