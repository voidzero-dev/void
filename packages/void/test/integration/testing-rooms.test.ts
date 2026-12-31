import { once } from 'node:events';
import { mkdir, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { analyzeApplicationSync } from '../../src/application-analysis.ts';
import { readConfig } from '../../src/config.ts';
import { getSession, getUser } from '../../src/runtime/auth/index.ts';
import type { AuthState } from '../../src/runtime/auth/index.ts';
import type { RoomActionContext } from '../../src/runtime/ws/index.ts';
import { createTestEnv } from '../../src/testing/index.ts';
import type { TestEnv, TestRoomPath } from '../../src/testing/index.ts';
import { ROUTE_HEADER } from '../../src/testing/room-build.ts';
import { testEnvMiniflare } from '../../src/testing/rooms.ts';

declare module 'void/routes' {
  interface WebSocketRouteMap {
    '/testing-entry': {
      params: Record<never, never>;
      client: { type: 'who' };
      server: { app: string | null };
    };
    '/testing-plain': {
      params: Record<never, never>;
      client: { type: 'ping' };
      server: { type: 'pong' };
      actions: {
        limit: (context: RoomActionContext) => number;
        token: (context: RoomActionContext) => string;
        send: (context: RoomActionContext) => Promise<string>;
      };
    };
    '/testing-bytes': {
      params: Record<never, never>;
      client: Uint8Array | { type: 'echo'; bytes: Array<number> };
      server: Uint8Array | { type: 'received'; bytes: Array<number> };
    };
    '/testing-slow': {
      params: Record<never, never>;
      client: string;
      server: string;
      actions: {
        closeWhileValidating: (context: RoomActionContext) => Promise<void>;
        handled: (context: RoomActionContext) => Array<string>;
      };
    };
    '/testing/[room]': {
      params: { room: string };
      client: { type: 'say'; text: string };
      server: { type: 'said'; text: string; userId: string | null };
      actions: {
        kick: (context: RoomActionContext, userId: string) => { closed: number };
        closeAll: (context: RoomActionContext) => Array<string>;
        sendToEach: (context: RoomActionContext) => Promise<number>;
        has: (context: RoomActionContext, id: string) => boolean;
        whoami: (context: RoomActionContext) => string | null;
        names: (context: RoomActionContext) => Array<string | null>;
        sessions: (context: RoomActionContext) => Array<string | null>;
        sessionNames: (context: RoomActionContext) => Array<string | null>;
        limit: (context: RoomActionContext) => number;
        sawTestHeaders: (context: RoomActionContext) => boolean;
        stats: (context: RoomActionContext) => Promise<{
          id: string;
          joins?: number;
          lastClose?: number;
          closes?: number;
          notes: Array<string>;
          bookmark: string | null;
          connections: number;
          at: Date;
        }>;
      };
    };
  }
}

const packageRoot = join(import.meta.dirname, '../..');

// The room runs in workerd from the built package, as it does in an app.
const room = `import { literal, nullable, object, string } from 'valibot';
import { getSession, getUser } from 'void/auth';
import { env } from 'void/env';
import { db, getBookmark, setSession, sql } from 'void/db';
import { defineRoom } from 'void/ws';
import { label } from '~lib/label';

export default defineRoom({
  // Room names are case-insensitive, so two paths can reach one instance.
  key: ({ params }) => 'room=' + params.room.toLowerCase(),
  messages: {
    client: object({ type: literal('say'), text: string() }),
    server: object({ type: literal('said'), text: string(), userId: nullable(string()) }),
  },
  onBeforeConnect(ctx) {
    if (new URL(ctx.request.url).searchParams.has('banned')) {
      return new Response('Banned', { status: 403 });
    }
    if (new URL(ctx.request.url).searchParams.has('empty')) {
      return new Response(null, { status: 204 });
    }
    if (new URL(ctx.request.url).searchParams.has('cookies')) {
      const headers = new Headers();
      headers.append('set-cookie', 'a=1; Path=/');
      headers.append('set-cookie', 'b=2; Path=/');
      return new Response('Signed out', { status: 401, headers });
    }
  },
  async onConnect(ctx) {
    if (new URL(ctx.request.url).searchParams.has('explode')) {
      throw new Error('The room failed to connect');
    }
    ctx.connection.setState({
      userId: ctx.user?.id ?? null,
      name: ctx.user?.name ?? null,
      sessionId: getSession()?.session.id ?? null,
      sessionName: getSession()?.user.name ?? null,
      userName: getUser()?.name ?? null,
      seen: [...ctx.request.headers.keys()].some((name) => name.startsWith('x-void-test-')),
    });
    await ctx.storage.put('joins', ((await ctx.storage.get('joins')) ?? 0) + 1);
  },
  async onMessage(ctx, message) {
    if (message.text === 'boom') {
      throw new Error('The room broke');
    }
    setSession('first-primary');
    await db.run(sql\`INSERT INTO notes (room, text) VALUES (\${ctx.id}, \${message.text})\`);
    await ctx.room.broadcast({ type: 'said', text: label(message.text), userId: getUser()?.id ?? null });
  },
  async onClose(ctx, details) {
    await ctx.storage.put('lastClose', details?.code);
    await ctx.storage.put('closes', ((await ctx.storage.get('closes')) ?? 0) + 1);
  },
  actions: {
    closeAll(ctx) {
      return ctx.room.getConnections().map((connection) => {
        connection.close(4001, 'kicked');
        return connection.id;
      });
    },
    async sendToEach(ctx) {
      const connections = ctx.room.getConnections();
      for (const connection of connections) {
        await connection.send({ type: 'said', text: 'hi', userId: null });
      }
      return connections.length;
    },
    has(ctx, id) {
      return ctx.room.getConnection(id) !== undefined;
    },
    kick(ctx, userId) {
      let closed = 0;
      for (const connection of ctx.room.getConnections()) {
        if (connection.state?.userId === userId) {
          connection.close(4001, 'kicked');
          closed += 1;
        }
      }
      return { closed };
    },
    whoami() {
      return getUser()?.id ?? null;
    },
    limit() {
      return env.LIMIT;
    },
    sawTestHeaders(ctx) {
      return ctx.room.getConnections().some((connection) => connection.state?.seen);
    },
    names(ctx) {
      return ctx.room.getConnections().map((connection) => connection.state?.name);
    },
    sessions(ctx) {
      return ctx.room.getConnections().map((connection) => connection.state?.sessionId);
    },
    sessionNames(ctx) {
      return ctx.room
        .getConnections()
        .map((connection) => [connection.state?.userName, connection.state?.sessionName].join(' / '));
    },
    async stats(ctx) {
      const rows = await db.all(sql\`SELECT text FROM notes WHERE room = \${ctx.id} ORDER BY id\`);
      return {
        id: ctx.id,
        joins: await ctx.storage.get('joins'),
        lastClose: await ctx.storage.get('lastClose'),
        closes: await ctx.storage.get('closes'),
        notes: rows.map((row) => row.text),
        bookmark: getBookmark(),
        connections: ctx.room.getConnections().length,
        at: new Date(0),
      };
    },
  },
});
`;

// Bytes go to every other connection, and the sender hears back what the room received.
const bytesRoom = `import { array, instance, literal, number, object, union } from 'valibot';
import { defineRoom } from 'void/ws';

const message = union([instance(Uint8Array), object({ type: literal('echo'), bytes: array(number()) })]);

export default defineRoom({
  messages: {
    client: message,
    server: union([instance(Uint8Array), object({ type: literal('received'), bytes: array(number()) })]),
  },
  async onMessage(ctx, event) {
    if (event instanceof Uint8Array) {
      await ctx.room.broadcast(event, [ctx.connection.id]);
      await ctx.connection.send({ type: 'received', bytes: [...event] });
    } else {
      await ctx.connection.send(new Uint8Array(event.bytes));
    }
  },
});
`;

// Validating 'slow' ends only after the room has closed every connection.
const slowRoom = `import { defineRoom } from 'void/ws';

const validating = Promise.withResolvers();
const closed = Promise.withResolvers();
const handled = [];
const text = { '~standard': { version: 1, vendor: 'test', async validate(value) {
  if (value === 'slow') {
    validating.resolve();
    await closed.promise;
  }
  return { value };
} } };

export default defineRoom({
  messages: { client: text, server: text },
  onMessage(ctx, message) {
    handled.push(message);
  },
  actions: {
    async closeWhileValidating(ctx) {
      await validating.promise;
      for (const connection of ctx.room.getConnections()) {
        connection.close(4001, 'kicked');
      }
      closed.resolve();
    },
    handled: () => handled,
  },
});
`;

const ada = {
  id: 'u1',
  name: 'Ada',
  email: 'ada@example.com',
  emailVerified: true,
  image: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

let root: string;
let t: TestEnv;

beforeAll(async () => {
  root = await createPackageFixtureDir(packageRoot, 'testing-rooms-');
  await Promise.all(
    ['db/migrations', 'routes/testing', 'lib', 'modules'].map(async (directory) => {
      await mkdir(join(root, directory), { recursive: true });
    }),
  );
  // A linked node_modules, as in some workspaces: the build cache lives behind the link.
  await symlink(join(root, 'modules'), join(root, 'node_modules'), 'junction');
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), '{ "name": "fixture", "type": "module" }');
  await writeFile(
    join(root, 'vite.config.ts'),
    `export default { resolve: { alias: { '~lib': ${JSON.stringify(join(root, 'lib'))} } } };\n`,
  );
  await writeFile(
    join(root, 'void.config.ts'),
    "export default { auth: {}, callers: { 'front-door': 'front-door' } };\n",
  );
  await writeFile(
    join(root, 'routes/testing-entry.ws.ts'),
    `import { getCaller } from 'void';
import { defineRoom } from 'void/ws';
const anything = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
export const allowApps = ['front-door'];
export default defineRoom({
  messages: { client: anything, server: anything },
  async onMessage(ctx) {
    await ctx.connection.send({ app: getCaller()?.app ?? null });
  },
});
`,
  );
  await writeFile(
    join(root, 'env.ts'),
    "import { defineEnv, number } from 'void/env';\nexport default defineEnv({ LIMIT: number().default(10) });\n",
  );
  await writeFile(join(root, 'lib/label.ts'), 'export const label = (text: string) => text;\n');
  await writeFile(
    join(root, 'db/migrations/0001_notes.sql'),
    'CREATE TABLE notes (id INTEGER PRIMARY KEY, room TEXT NOT NULL, text TEXT NOT NULL);\n',
  );
  await writeFile(join(root, 'routes/testing/[room].ws.ts'), room);
  await writeFile(join(root, 'routes/testing-bytes.ws.ts'), bytesRoom);
  await writeFile(join(root, 'routes/testing-slow.ws.ts'), slowRoom);
  t = await createTestEnv({ root, rooms: true });
}, 60_000);
beforeEach(() => t.reset());
afterAll(async () => {
  await t?.dispose();
  await rm(root, { recursive: true, force: true });
});

/**
 * A client that sends only the frames a test writes. A sleeping browser never answers a close
 * either, and a client can choose not to.
 */
async function openRawSocket(
  path = '/testing/lobby',
  pattern = '/testing/[room]',
): Promise<Socket> {
  const upgrade = httpRequest(new URL(path, await testEnvMiniflare.get(t)?.ready), {
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': btoa('sixteen bytes ok'),
      [ROUTE_HEADER]: pattern,
    },
  }).end();
  const [, socket] = (await once(upgrade, 'upgrade')) as [unknown, Socket];
  onTestFinished(() => void socket.destroy());
  return socket;
}

/** Client frames with a mask of zeros, so the payload stays readable. */
const frame = (opcode: number, payload: Uint8Array) =>
  Uint8Array.of(0x80 | opcode, 0x80 | payload.length, 0, 0, 0, 0, ...payload);
const textFrame = (text: string) => frame(1, new TextEncoder().encode(text));
const say = (text: string) => textFrame(JSON.stringify({ type: 'say', text }));
const closeFrame = (code: number) => frame(8, Uint8Array.of(code >> 8, code & 255));

/** Evicts the lobby from memory and keeps its sockets, as when it hibernates. */
async function hibernate(): Promise<void> {
  const [route] = analyzeApplicationSync(root, { config: readConfig(root) }).websockets.filter(
    (websocket) => websocket.pattern.startsWith('/testing/'),
  );
  await testEnvMiniflare.get(t)?.unsafeEvictDurableObject('', route.className, {
    name: 'room=lobby',
    webSockets: 'hibernate',
  });
}

describe('TestEnv.room()', () => {
  it('runs connect and message hooks and broadcasts to every connection', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const first = await lobby.connect({ user: ada });
    const second = await lobby.connect();

    await first.send({ type: 'say', text: 'hi' });

    expect(first.received).toEqual([{ type: 'said', text: 'hi', userId: 'u1' }]);
    expect(second.received).toEqual([{ type: 'said', text: 'hi', userId: 'u1' }]);
    expect(await lobby.actions.stats()).toMatchObject({
      id: 'room=lobby',
      joins: 2,
      notes: ['hi'],
    });
  });

  it('shares void/db with t.run() and copies action results like RPC', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    await (await lobby.connect()).send({ type: 'say', text: 'one' });

    const stats = await lobby.actions.stats();
    const rows = await t.run(async () => {
      const { db, sql } = await import('../../src/runtime/db/index.ts');
      return db.all<{ text: string }>(sql`SELECT text FROM notes`);
    });

    expect(rows).toEqual([{ text: 'one' }]);
    expect(stats.at).toEqual(new Date(0));
    expect(typeof stats.bookmark).toBe('string');
  });

  it('uses the local database in a room when vars replaces it for t.run()', async () => {
    const statement = { bind: () => ({ all: async () => ({ results: [{ text: 'fake' }] }) }) };
    const DB = { withSession: () => ({ prepare: () => statement }) };
    await using replaced = await createTestEnv({ root, rooms: true, vars: { DB } });
    const lobby = replaced.room('/testing/[room]', { params: { room: 'lobby' } });
    await (await lobby.connect()).send({ type: 'say', text: 'local' });

    const rows = await replaced.run(async () => {
      const { db, sql } = await import('../../src/runtime/db/index.ts');
      return db.all<{ text: string }>(sql`SELECT text FROM notes`);
    });

    expect((await lobby.actions.stats()).notes).toEqual(['local']);
    expect(rows).toEqual([{ text: 'fake' }]);
    expect(replaced.env.DB).toBe(DB);
  });

  it('runs onClose for room-side closes and client closes', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const target = await lobby.connect({ user: ada });
    const bystander = await lobby.connect();

    expect(await lobby.actions.kick('u1')).toEqual({ closed: 1 });
    expect(target.closed).toEqual({ code: 4001, reason: 'kicked' });
    expect(bystander.closed).toBeNull();
    expect(await lobby.actions.stats()).toMatchObject({ lastClose: 4001, closes: 1 });

    await bystander.close(4000, 'bye');
    await bystander.close();
    expect(await lobby.actions.stats()).toMatchObject({ lastClose: 4000, closes: 2 });
    await expect(bystander.send({ type: 'say', text: 'late' })).rejects.toThrow(
      'testing: This connection is closed.',
    );
  });

  it('leaves out a connection the room closed before the browser answers', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    await openRawSocket();
    const [closed] = await lobby.actions.closeAll();
    const awake = await lobby.connect();

    expect(await lobby.actions.sendToEach()).toBe(1);
    expect(await lobby.actions.has(closed)).toBe(false);
    expect(awake.received).toEqual([{ type: 'said', text: 'hi', userId: null }]);
  });

  describe.each(['awake', 'hibernated'])(
    'messages around a close, in a room that is %s',
    (room) => {
      const lobby = () => t.room('/testing/[room]', { params: { room: 'lobby' } });

      it.each([
        ['connection.close()', 4001, () => lobby().actions.closeAll()],
        ['invalid JSON', 1007, (socket: Socket) => socket.write(textFrame('{'))],
      ] as const)('drops what a client sends after %s closed it', async (_way, code, close) => {
        const socket = await openRawSocket();
        socket.write(say('before'));
        await vi.waitFor(async () =>
          expect((await lobby().actions.stats()).notes).toEqual(['before']),
        );
        const closed = new Promise<void>((resolve) => {
          // The room's text is ASCII, so this byte only starts a close frame.
          socket.on('data', (data: Uint8Array) => data.includes(0x88) && resolve());
        });
        await close(socket);
        await closed;
        if (room === 'hibernated') {
          await hibernate();
        }

        // Answering the close at the end runs onClose, after every message.
        socket.write(Uint8Array.of(...say('after'), ...say('again'), ...closeFrame(code)));

        await vi.waitFor(async () =>
          expect(await lobby().actions.stats()).toMatchObject({ closes: 1, lastClose: code }),
        );
        expect((await lobby().actions.stats()).notes).toEqual(['before']);
      });

      it('delivers what a client sends right before it closes', async () => {
        const socket = await openRawSocket();
        if (room === 'hibernated') {
          await hibernate();
        }

        socket.write(
          Uint8Array.of(...say('one'), ...say('two'), ...say('three'), ...closeFrame(1000)),
        );

        await vi.waitFor(async () =>
          expect(await lobby().actions.stats()).toMatchObject({
            closes: 1,
            notes: ['one', 'two', 'three'],
          }),
        );
      });
    },
  );

  it('drops a message that is still being validated when the room closes its connection', async () => {
    const slow = t.room('/testing-slow');
    const socket = await openRawSocket('/testing-slow', '/testing-slow');
    socket.write(Uint8Array.of(...textFrame('"quick"'), ...textFrame('"slow"')));

    await slow.actions.closeWhileValidating();

    expect(await slow.actions.handled()).toEqual(['quick']);
  });

  it('closes a connection that sends an invalid message', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const socket = await lobby.connect();

    // @ts-expect-error The room validates like the deployed one.
    await socket.send({ type: 'shout' });

    expect(socket.closed).toEqual({ code: 1007, reason: 'Invalid message' });
    expect(await lobby.actions.stats()).toMatchObject({ notes: [], lastClose: 1007 });
  });

  it('sends and receives bytes, as connect() does', async () => {
    const bytes = t.room('/testing-bytes');
    const sender = await bytes.connect();
    const peer = await bytes.connect();

    await sender.send(new Uint8Array([0, 255]));
    await sender.send({ type: 'echo', bytes: [1, 2] });

    expect(sender.received).toEqual([
      { type: 'received', bytes: [0, 255] },
      new Uint8Array([1, 2]),
    ]);
    expect(peer.received).toEqual([new Uint8Array([0, 255])]);
  });

  it('connects as another app to a route with allowApps, and as nobody else', async () => {
    const entry = t.room('/testing-entry');
    const computer = await entry.connect({ caller: { app: 'front-door' } });
    await computer.send({ type: 'who' });
    expect(computer.received).toEqual([{ app: 'front-door' }]);
    expect((await entry.connect()).response?.status).toBe(403);
    expect((await entry.connect({ user: ada })).response?.status).toBe(403);
    expect((await entry.connect({ caller: { app: 'someone' } })).response?.status).toBe(403);
  });

  it('keeps connections that open at the same time apart', async () => {
    const entry = t.room('/testing-entry');
    const computers = await Promise.all(
      Array.from({ length: 6 }, () => entry.connect({ caller: { app: 'front-door' } })),
    );
    await Promise.all(computers.map((computer) => computer.send({ type: 'who' })));
    for (const computer of computers) {
      expect(computer.received).toEqual([{ app: 'front-door' }]);
      await computer.close();
    }
  });

  it('returns the onBeforeConnect response', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const rejected = await lobby.connect({ request: new Request('https://example.com/?banned') });

    expect(rejected.response?.status).toBe(403);
    expect(await rejected.response?.text()).toBe('Banned');
    expect(await lobby.actions.stats()).toMatchObject({ joins: undefined });

    const empty = await lobby.connect({ request: new Request('https://example.com/?empty') });
    expect(empty.response?.status).toBe(204);
    expect(empty.response?.body).toBeNull();

    const cookies = await lobby.connect({ request: new Request('https://example.com/?cookies') });
    expect(cookies.response?.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
  });

  it('runs actions without the caller’s user', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });

    expect(await t.run(() => lobby.actions.whoami(), { user: ada })).toBeNull();
  });

  it('reaches one room per id and empties rooms on reset', async () => {
    const first = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const second = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const other = t.room('/testing/[room]', { params: { room: 'other' } });
    const stale = await first.connect();
    await (await second.connect()).send({ type: 'say', text: 'hi' });

    expect(stale.received).toHaveLength(1);
    expect(await other.actions.stats()).toMatchObject({ joins: undefined, notes: [] });

    await t.reset();
    expect(await first.actions.stats()).toMatchObject({
      joins: undefined,
      notes: [],
      connections: 0,
    });
    expect(stale.closed).toEqual({ code: 1012, reason: 'Test env reset' });
  });

  it('rejects send() when onMessage throws', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const socket = await lobby.connect();

    await expect(socket.send({ type: 'say', text: 'boom' })).rejects.toThrow('The room broke');
    await socket.send({ type: 'say', text: 'still here' });
    expect(socket.received).toEqual([{ type: 'said', text: 'still here', userId: null }]);
  });

  describe('after the room hibernates', () => {
    const lobby = () => t.room('/testing/[room]', { params: { room: 'lobby' } });

    it('keeps settling', async () => {
      const socket = await lobby().connect();
      await socket.send({ type: 'say', text: 'before' });

      await hibernate();
      await socket.send({ type: 'say', text: 'after' });

      expect(socket.received.map((message) => message.text)).toEqual(['before', 'after']);
    }, 15_000);

    // The room forgets closed sockets when it hibernates, so the test must stop waiting on them.
    it('keeps settling after a connection sent and closed', async () => {
      const leaving = await lobby().connect();
      const staying = await lobby().connect();
      await leaving.send({ type: 'say', text: 'bye' });
      await leaving.close();

      await hibernate();
      await staying.send({ type: 'say', text: 'still here' });

      expect(staying.received.map((message) => message.text)).toEqual(['bye', 'still here']);
    }, 15_000);

    it('keeps settling after a client close', async () => {
      const leaving = await lobby().connect();
      const staying = await lobby().connect();
      await leaving.close();

      await hibernate();
      await staying.send({ type: 'say', text: 'still here' });

      expect(staying.received.map((message) => message.text)).toEqual(['still here']);
    }, 15_000);

    it('keeps settling after the room kicks a connection that sent', async () => {
      const kicked = await lobby().connect({ user: ada });
      const staying = await lobby().connect();
      await kicked.send({ type: 'say', text: 'hi' });
      await lobby().actions.kick('u1');

      await hibernate();
      await staying.send({ type: 'say', text: 'still here' });

      expect(kicked.closed).toEqual({ code: 4001, reason: 'kicked' });
      expect(staying.received.map((message) => message.text)).toEqual(['hi', 'still here']);
    }, 15_000);

    it('closes a connection that sent before hibernating', async () => {
      const socket = await lobby().connect();
      await socket.send({ type: 'say', text: 'one' });
      await socket.send({ type: 'say', text: 'two' });

      await hibernate();
      await socket.close();

      expect(await lobby().actions.stats()).toMatchObject({ closes: 1 });
    }, 15_000);

    it('lets the room kick a connection that sent before hibernating', async () => {
      const kicked = await lobby().connect({ user: ada });
      await kicked.send({ type: 'say', text: 'one' });
      await kicked.send({ type: 'say', text: 'two' });

      await hibernate();
      expect(await lobby().actions.kick('u1')).toEqual({ closed: 1 });

      expect(kicked.closed).toEqual({ code: 4001, reason: 'kicked' });
    }, 15_000);

    it('runs actions after a close', async () => {
      const leaving = await lobby().connect();
      await leaving.close();

      await hibernate();

      expect(await lobby().actions.stats()).toMatchObject({ closes: 1 });
    }, 15_000);
  });

  it('gives a user without a session, as t.run() does', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const signedIn = t.room('/testing/[room]', { params: { room: 'signed-in' } });
    await lobby.connect({ user: ada });
    await signedIn.connect({
      session: { user: ada, session: { id: 's1' } } as unknown as AuthState,
    });

    expect(await lobby.actions.names()).toEqual(['Ada']);
    expect(await lobby.actions.sessions()).toEqual([null]);
    expect(await signedIn.actions.sessions()).toEqual(['s1']);
    expect(await t.run(() => [getUser()?.id, getSession()], { user: ada })).toEqual(['u1', null]);
  });

  it('applies a user override to getUser() only, as t.run() does', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const session = { user: ada, session: { id: 's1' } } as unknown as AuthState;
    const user = { ...ada, name: 'Ada Lovelace' };
    await lobby.connect({ user, session });

    expect(await lobby.actions.names()).toEqual(['Ada Lovelace']);
    expect(await lobby.actions.sessionNames()).toEqual(['Ada Lovelace / Ada']);
    expect(
      await t.run(() => [getUser()?.name, getSession()?.user.name].join(' / '), { user, session }),
    ).toBe('Ada Lovelace / Ada');
  });

  it('passes a user with any name to the room', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const name = '山田 花子';

    await lobby.connect({ user: { ...ada, name } });

    expect(await t.run(() => lobby.actions.names())).toEqual([name]);
  });

  it('tracks connections by the room they reach', async () => {
    const upper = await t.room('/testing/[room]', { params: { room: 'Lobby' } }).connect({
      user: ada,
    });
    const lower = t.room('/testing/[room]', { params: { room: 'lobby' } });

    expect(await lower.actions.kick('u1')).toEqual({ closed: 1 });
    expect(upper.closed).toEqual({ code: 4001, reason: 'kicked' });
  });

  it('rejects connect() when the room throws', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });

    await expect(
      lobby.connect({ request: new Request('https://example.com/?explode') }),
    ).rejects.toThrow('The room failed to connect');
  });

  it('types params as required for a route that has them', () => {
    // @ts-expect-error -- '/testing/[room]' has a 'room' parameter.
    expect(() => t.room('/testing/[room]')).not.toThrow();
  });

  it('throws for a path with no room', () => {
    const path: string = '/testing/[nope]';
    expect(() => t.room(path as TestRoomPath)).toThrow(
      'testing: No room matches "/testing/[nope]". The app\'s rooms are /testing-bytes, /testing-entry, /testing-slow, /testing/[room].',
    );
  });

  it("loads env.ts and hides the test's headers from the room", async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    await lobby.connect({ user: ada });

    expect(await lobby.actions.limit()).toBe(10);
    expect(await lobby.actions.sawTestHeaders()).toBe(false);
  });

  it('rejects unknown actions', async () => {
    const actions = t.room('/testing/[room]', { params: { room: 'lobby' } })
      .actions as unknown as Record<string, () => Promise<unknown>>;
    await expect(actions.missing()).rejects.toThrow('ws: Unknown room action "missing".');
  });
});

describe('room build cache', () => {
  const builds = async () => {
    const cache = join(root, 'node_modules/.cache/void/testing');
    const keys = await readdir(cache);
    const entries = await Promise.all(keys.map((key) => readdir(join(cache, key))));
    return keys.flatMap((key, index) =>
      entries[index]
        .filter((name) => name !== 'manifest.json')
        .map((name) => join(cache, key, name, 'worker.mjs')),
    );
  };
  const said = async (env: TestEnv) => {
    const socket = await env.room('/testing/[room]', { params: { room: 'lobby' } }).connect();
    await socket.send({ type: 'say', text: 'hi' });
    return socket.received.map((message) => message.text);
  };

  it('reuses the build until a file it read changes', async () => {
    const [built] = await builds();
    const { mtimeMs } = await stat(built);
    await using cached = await createTestEnv({ root, rooms: true });
    expect(await builds()).toEqual([built]);
    expect((await stat(built)).mtimeMs).toBe(mtimeMs);
    expect(await said(cached)).toEqual(['hi']);

    const route = join(root, 'routes/testing/[room].ws.ts');
    await writeFile(route, room.replace('label(message.text)', "label(message.text) + '!'"));
    await using edited = await createTestEnv({ root, rooms: true });
    expect(await said(edited)).toEqual(['hi!']);

    await writeFile(
      join(root, 'lib/label.ts'),
      'export const label = (text: string) => text.toUpperCase();\n',
    );
    await using imported = await createTestEnv({ root, rooms: true });
    expect(await said(imported)).toEqual(['HI!']);
  }, 60_000);

  // A room that reads a ?raw import, an env file through import.meta.env, and a define that
  // the Vite config takes from process.env.
  const writeInputs = async (inputs: { greeting: string; suffix: string }) => {
    await writeFile(join(root, 'lib/greeting.txt'), inputs.greeting);
    await writeFile(join(root, '.env.test'), `VITE_SUFFIX=${inputs.suffix}\n`);
    await writeFile(
      join(root, 'vite.config.ts'),
      `export default {
  resolve: { alias: { '~lib': ${JSON.stringify(join(root, 'lib'))} } },
  define: { __STAMP__: JSON.stringify(process.env.VOID_TEST_STAMP ?? 'a') },
};
`,
    );
    await writeFile(
      join(root, 'routes/testing/[room].ws.ts'),
      `import greeting from '~lib/greeting.txt?raw';
${room.replace('label(message.text)', '[greeting, import.meta.env.VITE_SUFFIX, __STAMP__].join(" ")')}`,
    );
  };

  it('builds again when an env file changes', async () => {
    await writeInputs({ greeting: 'hello', suffix: 'one' });
    await using before = await createTestEnv({ root, rooms: true });
    expect(await said(before)).toEqual(['hello one a']);

    await writeInputs({ greeting: 'hello', suffix: 'two' });
    await using after = await createTestEnv({ root, rooms: true });
    expect(await said(after)).toEqual(['hello two a']);
  }, 30_000);

  it('builds again when a define value changes', async () => {
    await writeInputs({ greeting: 'hello', suffix: 'one' });
    await using before = await createTestEnv({ root, rooms: true });
    expect(await said(before)).toEqual(['hello one a']);

    process.env.VOID_TEST_STAMP = 'b';
    try {
      await using after = await createTestEnv({ root, rooms: true });
      expect(await said(after)).toEqual(['hello one b']);
    } finally {
      delete process.env.VOID_TEST_STAMP;
    }
  }, 30_000);

  it('builds again when a VITE_ variable in the shell changes', async () => {
    await writeInputs({ greeting: 'hello', suffix: 'one' });
    await using before = await createTestEnv({ root, rooms: true });
    expect(await said(before)).toEqual(['hello one a']);

    // Vite lets the shell override env files for variables with its prefix.
    process.env.VITE_SUFFIX = 'shell';
    try {
      await using after = await createTestEnv({ root, rooms: true });
      expect(await said(after)).toEqual(['hello shell a']);
    } finally {
      delete process.env.VITE_SUFFIX;
    }
  }, 30_000);

  it('builds again when a ?raw import changes', async () => {
    await writeInputs({ greeting: 'hello', suffix: 'one' });
    await using before = await createTestEnv({ root, rooms: true });
    expect(await said(before)).toEqual(['hello one a']);

    await writeInputs({ greeting: 'howdy', suffix: 'one' });
    await using after = await createTestEnv({ root, rooms: true });
    expect(await said(after)).toEqual(['howdy one a']);
  }, 30_000);

  // A room whose `whoami` action returns `value`.
  const writeAction = async (imports: string, value: string) =>
    await writeFile(
      join(root, 'routes/testing/[room].ws.ts'),
      `${imports}\n${room.replace('return getUser()?.id ?? null;', `return ${value};`)}`,
    );
  const whoami = (env: TestEnv) =>
    env.room('/testing/[room]', { params: { room: 'lobby' } }).actions.whoami();

  it('builds again when a shell variable an env file expands changes', async () => {
    await writeFile(join(root, '.env.test'), 'VITE_ROOM_LABEL=${APP_REGION}\n');
    await writeAction('', 'import.meta.env.VITE_ROOM_LABEL');
    try {
      process.env.APP_REGION = 'tokyo';
      await using before = await createTestEnv({ root, rooms: true });
      expect(await whoami(before)).toBe('tokyo');

      process.env.APP_REGION = 'london';
      await using after = await createTestEnv({ root, rooms: true });
      expect(await whoami(after)).toBe('london');
    } finally {
      delete process.env.APP_REGION;
    }
  }, 30_000);

  // Each process reads NODE_ENV once, as a test run does.
  it('builds again when NODE_ENV switches between processes', async () => {
    await writeAction('', '`${import.meta.env.PROD} ${process.env.NODE_ENV}`');
    await writeFile(
      join(root, 'prod.mjs'),
      `import { createTestEnv } from 'void/testing';
const t = await createTestEnv({ root: process.cwd(), rooms: true });
try {
  console.log(await t.room('/testing/[room]', { params: { room: 'lobby' } }).actions.whoami());
} finally {
  await t.dispose();
}
`,
    );
    const prod = async (nodeEnv: string) =>
      (
        await execFileAsync(process.execPath, ['prod.mjs'], {
          cwd: root,
          env: { ...process.env, NODE_ENV: nodeEnv },
          encoding: 'utf8',
        })
      ).trim();

    expect([
      await prod('test'),
      await prod('production'),
      await prod('test'),
      await prod('development'),
    ]).toEqual(['false test', 'true production', 'false test', 'false development']);
  }, 90_000);

  it('builds again when a package.json imports alias changes', async () => {
    const manifest = async (target: string) =>
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'fixture', type: 'module', imports: { '#config': target } }),
      );
    await writeFile(join(root, 'lib/config-a.ts'), "export const config = 'a';\n");
    await writeFile(join(root, 'lib/config-b.ts'), "export const config = 'b';\n");
    await writeAction("import { config } from '#config';", 'config');
    try {
      await manifest('./lib/config-a.ts');
      await using before = await createTestEnv({ root, rooms: true });
      expect(await whoami(before)).toBe('a');

      await manifest('./lib/config-b.ts');
      await using after = await createTestEnv({ root, rooms: true });
      expect(await whoami(after)).toBe('b');
    } finally {
      await writeFile(join(root, 'package.json'), '{ "name": "fixture", "type": "module" }');
    }
  }, 30_000);
});

describe('rooms in an app without auth', () => {
  let plainRoot: string;
  let plain: TestEnv;

  beforeAll(async () => {
    plainRoot = await createPackageFixtureDir(packageRoot, 'testing-rooms-plain-');
    await mkdir(join(plainRoot, 'routes'), { recursive: true });
    await mkdir(join(plainRoot, 'node_modules'), { recursive: true });
    await symlink(packageRoot, join(plainRoot, 'node_modules/void'), 'junction');
    await writeFile(join(plainRoot, 'package.json'), '{ "name": "fixture", "type": "module" }');
    await writeFile(
      join(plainRoot, 'void.config.ts'),
      "export default { email: { from: 'config@example.com' } };\n",
    );
    await writeFile(
      join(plainRoot, 'env.ts'),
      "import { defineEnv, number, string } from 'void/env';\nexport default defineEnv({ LIMIT: number().default(10), TOKEN: string() });\n",
    );
    await writeFile(
      join(plainRoot, 'routes/testing-plain.ws.ts'),
      `import { literal, object } from 'valibot';
import { sendEmail } from 'void/email';
import { createEmailTestHarness } from 'void/email/testing';
import { env } from 'void/env';
import { defineRoom } from 'void/ws';

export default defineRoom({
  messages: { client: object({ type: literal('ping') }), server: object({ type: literal('pong') }) },
  actions: {
    limit: () => env.LIMIT,
    token: () => env.TOKEN,
    async send() {
      const inbox = createEmailTestHarness();
      try {
        const result = await sendEmail({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' });
        return result.ok ? inbox.messages[0].from.email : result.error.code;
      } finally {
        inbox.dispose();
      }
    },
  },
});
`,
    );
    plain = await createTestEnv({ root: plainRoot, rooms: true, vars: { LIMIT: '7' } });
  }, 60_000);
  afterAll(async () => {
    await plain?.dispose();
    await rm(plainRoot, { recursive: true, force: true });
  });

  it('sends from email.from in void.config.ts', async () => {
    expect(await plain.room('/testing-plain').actions.send()).toBe('config@example.com');
  });

  it('converts vars through env.ts', async () => {
    expect(await plain.room('/testing-plain').actions.limit()).toBe(7);
  });

  it('fails only the reads of env values the test left out', async () => {
    const room = plain.room('/testing-plain');

    expect((await room.connect()).response).toBeNull();
    await expect(room.actions.token()).rejects.toThrow(/TOKEN/);
  });

  it('refuses a user, which the room could never see', async () => {
    const room = plain.room('/testing-plain');

    await expect(room.connect({ user: ada })).rejects.toThrow(
      'testing: This app has no auth, so a room connection has no user or session.',
    );
    expect((await room.connect()).response).toBeNull();
  });
});
