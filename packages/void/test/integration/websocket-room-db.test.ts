import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { build } from 'vite';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { drizzlePlugin } from '../../src/plugin-drizzle.ts';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const source = (file: string) =>
  fileURLToPath(new URL(`../../src/runtime/${file}`, import.meta.url));

type Reply = { type: string; text: string; fresh: boolean; bookmark: unknown };

let directory: string | undefined;
let runtime: Miniflare | undefined;
afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
  if (directory) {
    await rm(directory, { recursive: true, force: true });
  }
});

// Rooms run in a Durable Object, outside the Worker's fetch handler. Each callback must
// enter Void's request scope itself, or `setSession()` throws and sessions leak between
// messages.
describe('void/db inside a room', () => {
  it.each(['runtime', 'generated'] as const)(
    'reads and writes from onMessage and actions with the %s client',
    async (module) => {
      directory = await mkdtemp(join(tmpdir(), 'void-room-db-'));
      const routes = join(directory, 'routes');
      const output = join(directory, 'output');
      await mkdir(routes);
      await mkdir(join(directory, 'middleware'));

      // `fresh` shows that no earlier callback's D1 session reached this one.
      await writeFile(
        join(routes, 'notes.ws.ts'),
        `import { db, getBookmark, setSession, sql } from 'void/db';
const schema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
export default {
  __kind: 'room',
  messages: { client: schema, server: schema },
  async onMessage(ctx, message) {
    const fresh = getBookmark() === null;
    setSession('first-primary');
    await db.run(sql\`INSERT INTO notes (room, text) VALUES (\${ctx.id}, \${message.text})\`);
    await ctx.connection.send({ type: 'saved', text: message.text, fresh, bookmark: getBookmark() });
  },
  actions: {
    async list(ctx) {
      const fresh = getBookmark() === null;
      setSession('first-primary');
      const rows = await db.all(sql\`SELECT text FROM notes WHERE room = \${ctx.id} ORDER BY id\`);
      return { rows, fresh, bookmark: getBookmark() };
    },
  },
};
`,
      );
      await writeFile(
        join(routes, 'list.ts'),
        `import { getRoom } from ${JSON.stringify(source('ws/room.ts'))};
export async function GET(c) {
  const room = getRoom('/notes/:room', { params: { room: new URL(c.req.url).searchParams.get('room') } });
  return Response.json(await room.actions.list());
}
`,
      );

      const scan: ScanResult = {
        routes: [
          {
            pattern: '/list',
            methods: ['GET'],
            params: [],
            catchAll: false,
            env: null,
            filePath: 'list.ts',
          },
        ],
        websockets: [
          {
            pattern: '/notes/:room',
            methods: [],
            params: ['room'],
            catchAll: false,
            env: null,
            filePath: 'notes.ws.ts',
            className: 'NotesWs',
            bindingName: 'NOTES_WS',
            mode: 'room',
            hasAuthGate: false,
          },
        ],
        middleware: [],
        jobs: [],
        queues: [],
        pages: { pages: [], layouts: [], namedLayouts: [] },
      };
      const runtimeEnvPath = source('env/runtime.ts');
      const routeTable = join(directory, 'generated-routes.ts');
      await writeFile(
        routeTable,
        compileRouteTable(scan, routes, join(directory, 'middleware'), directory, directory, null, {
          runtimeEnvPath,
          webSocketRuntimePath: source('ws/server.ts'),
          projectRoot: directory,
          homeDir: directory,
          reactRefresh: false,
          auth: null,
        }),
      );
      const entry = join(directory, 'worker.ts');
      await writeFile(entry, compileWorkerEntry({ webSocketClasses: ['NotesWs'], runtimeEnvPath }));

      await build({
        configFile: false,
        logLevel: 'silent',
        plugins: [
          {
            name: 'void-room-db-test',
            enforce: 'pre',
            resolveId(id) {
              if (id === 'virtual:void-routes') {
                return routeTable;
              }
              if (id.endsWith('/dist/runtime/db/session.mjs')) {
                return source('db/session.ts');
              }
              if (id === 'void/db' && module === 'runtime') {
                return source('db/index.ts');
              }
            },
          },
          ...(module === 'generated'
            ? [
                drizzlePlugin(directory, false, 'sqlite', {
                  d1BindingName: 'DB',
                  forceVirtualDb: true,
                }),
              ]
            : []),
        ],
        ssr: { noExternal: true },
        build: {
          outDir: output,
          ssr: entry,
          target: 'esnext',
          rollupOptions: {
            external: [/^cloudflare:/, /^node:/],
            output: { entryFileNames: 'worker.mjs', codeSplitting: false },
          },
        },
      });

      runtime = new Miniflare(
        convertV4MiniflareOptions({
          compatibilityDate: '2026-07-01',
          compatibilityFlags: ['nodejs_compat'],
          modules: true,
          modulesRoot: output,
          scriptPath: join(output, 'worker.mjs'),
          d1Databases: ['DB'],
          durableObjects: { NOTES_WS: { className: 'NotesWs', useSQLite: true } },
        }),
      );
      const database = await runtime.getD1Database('DB');
      await database
        .prepare('CREATE TABLE notes (id INTEGER PRIMARY KEY, room TEXT NOT NULL, text TEXT)')
        .run();
      const url = await runtime.ready;

      const response = await runtime.dispatchFetch(new URL('/notes/lobby', url), {
        headers: { Upgrade: 'websocket' },
      });
      expect(response.status).toBe(101);
      const socket = response.webSocket!;
      const replies: Array<Reply> = [];
      const received = new Promise<void>((resolve) => {
        socket.addEventListener('message', (event) => {
          replies.push(JSON.parse(String(event.data)) as Reply);
          if (replies.length === 2) {
            resolve();
          }
        });
      });
      socket.accept();
      // Sent together, so the two callbacks can overlap in the Durable Object.
      socket.send(JSON.stringify({ text: 'one' }));
      socket.send(JSON.stringify({ text: 'two' }));
      await Promise.race([
        received,
        new Promise((_, reject) => {
          setTimeout(
            () => reject(new Error(`Room replied to ${replies.length} of 2 messages`)),
            5000,
          );
        }),
      ]);

      expect(replies.map((reply) => reply.text).sort()).toEqual(['one', 'two']);
      for (const reply of replies) {
        expect(reply).toMatchObject({ type: 'saved', fresh: true });
        expect(typeof reply.bookmark).toBe('string');
      }

      const listed = await runtime.dispatchFetch(new URL('/list?room=lobby', url));
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as {
        rows: Array<{ text: string }>;
        fresh: boolean;
        bookmark: unknown;
      };
      expect(body.rows.map((row) => row.text).sort()).toEqual(['one', 'two']);
      expect(body.fresh).toBe(true);
      expect(typeof body.bookmark).toBe('string');

      socket.close(1000, 'done');
    },
    30_000,
  );
});
