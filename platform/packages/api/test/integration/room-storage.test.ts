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
import { projects } from '../../src/schema.ts';
import {
  cfSuccess,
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
  vi.unstubAllGlobals();
});

async function createRoomProject() {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'room-app');
  const cf = mockCfApi();
  // Answer as Cloudflare does: 404 for a script that does not exist yet, and JSON for an upload.
  const respond = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const read = /\/scripts\/([^/?]+)\/bindings$/.exec(url)?.[1];
    if (read && !cf.state.hostScripts.has(read)) {
      return Response.json(
        { success: false, errors: [{ code: 10_007, message: 'script not found' }] },
        { status: 404 },
      );
    }
    const response = await respond(input, init);
    return response.ok && init?.method === 'PUT' && /\/scripts\/[^/?]+$/.test(url)
      ? cfSuccess({})
      : response;
  });
  skipOrphanSweepDelay();
  const headers = { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' };

  async function activeId() {
    const [row] = await env.db.select().from(projects).where(eq(projects.id, project.id));
    return row.active_deployment_id!;
  }

  return {
    async publish(code: string): Promise<string> {
      const response = await app.fetch(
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
              websocket: {
                routes: [
                  {
                    pattern: '/chat/:room',
                    filePath: 'chat/[room].ws.ts',
                    className: 'ChatWs',
                    mode: 'room',
                    hasAuthGate: false,
                  },
                ],
                classes: ['ChatWs'],
              },
            },
            assetManifest: {},
            workerFiles: {
              'index.js': btoa(roomWorker.replace('CODE_VERSION', code)),
            },
          }),
        }),
        env,
        context,
      );
      expect(await readAllEvents(response)).toContainEqual(
        expect.objectContaining({ event: 'done' }),
      );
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
        const uploads: Array<FormData> = [];
        for (const [url, init] of cf.mock.calls) {
          const request = init as RequestInit | undefined;
          if (String(url).endsWith(`/scripts/${name}`) && request?.body instanceof FormData) {
            uploads.push(request.body);
          }
        }
        const body = uploads.at(-1)!;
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
});
