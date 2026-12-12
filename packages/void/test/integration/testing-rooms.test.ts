import { mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { analyzeApplicationSync } from '../../src/application-analysis.ts';
import { readConfig } from '../../src/config.ts';
import type { RoomActionContext } from '../../src/runtime/ws/index.ts';
import { createTestEnv } from '../../src/testing/index.ts';
import type { TestEnv } from '../../src/testing/index.ts';
import { testEnvMiniflare } from '../../src/testing/rooms.ts';

declare module 'void/routes' {
  interface WebSocketRouteMap {
    '/testing/[room]': {
      params: { room: string };
      client: { type: 'say'; text: string };
      server: { type: 'said'; text: string; userId: string | null };
      actions: {
        kick: (context: RoomActionContext, userId: string) => { closed: number };
        whoami: (context: RoomActionContext) => string | null;
        names: (context: RoomActionContext) => Array<string | null>;
        stats: (context: RoomActionContext) => Promise<{
          id: string;
          joins?: number;
          lastClose?: number;
          closes?: number;
          notes: Array<string>;
          bookmark: string | null;
          at: Date;
        }>;
      };
    };
  }
}

const packageRoot = join(import.meta.dirname, '../..');

// The room runs in workerd from the built package, as it does in an app.
const room = `import { literal, nullable, object, string } from 'valibot';
import { getUser } from 'void/auth';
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
  },
  async onConnect(ctx) {
    ctx.connection.setState({ userId: ctx.user?.id ?? null, name: ctx.user?.name ?? null });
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
    names(ctx) {
      return ctx.room.getConnections().map((connection) => connection.state?.name);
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
        at: new Date(0),
      };
    },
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
  root = createPackageFixtureDir(packageRoot, 'testing-rooms-');
  for (const directory of ['db/migrations', 'routes/testing', 'lib', 'modules']) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  // A linked node_modules, as in some workspaces: the build cache lives behind the link.
  symlinkSync(join(root, 'modules'), join(root, 'node_modules'), 'junction');
  symlinkSync(packageRoot, join(root, 'node_modules/void'), 'junction');
  writeFileSync(join(root, 'package.json'), '{ "name": "fixture", "type": "module" }');
  writeFileSync(
    join(root, 'vite.config.ts'),
    `export default { resolve: { alias: { '~lib': ${JSON.stringify(join(root, 'lib'))} } } };\n`,
  );
  writeFileSync(join(root, 'lib/label.ts'), 'export const label = (text: string) => text;\n');
  writeFileSync(
    join(root, 'db/migrations/0001_notes.sql'),
    'CREATE TABLE notes (id INTEGER PRIMARY KEY, room TEXT NOT NULL, text TEXT NOT NULL);\n',
  );
  writeFileSync(join(root, 'routes/testing/[room].ws.ts'), room);
  t = await createTestEnv({ root, rooms: true });
}, 60_000);
beforeEach(() => t.reset());
afterAll(async () => {
  await t?.dispose();
  rmSync(root, { recursive: true, force: true });
});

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

  it('closes a connection that sends an invalid message', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const socket = await lobby.connect();

    // @ts-expect-error The room validates like the deployed one.
    await socket.send({ type: 'shout' });

    expect(socket.closed).toEqual({ code: 1007, reason: 'Invalid message' });
    expect(await lobby.actions.stats()).toMatchObject({ notes: [], lastClose: 1007 });
  });

  it('returns the onBeforeConnect response', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const rejected = await lobby.connect({ request: new Request('https://example.com/?banned') });

    expect(rejected.response?.status).toBe(403);
    expect(await rejected.response?.text()).toBe('Banned');
    expect(await lobby.actions.stats()).toMatchObject({ joins: undefined });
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
    expect(await first.actions.stats()).toMatchObject({ joins: undefined, notes: [] });
    expect(stale.closed).toEqual({ code: 1012, reason: 'Test env reset' });
  });

  it('rejects send() when onMessage throws', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const socket = await lobby.connect();

    await expect(socket.send({ type: 'say', text: 'boom' })).rejects.toThrow('The room broke');
    await socket.send({ type: 'say', text: 'still here' });
    expect(socket.received).toEqual([{ type: 'said', text: 'still here', userId: null }]);
  });

  it('keeps settling after the room hibernates', async () => {
    const lobby = t.room('/testing/[room]', { params: { room: 'lobby' } });
    const socket = await lobby.connect();
    await socket.send({ type: 'say', text: 'before' });

    const [route] = analyzeApplicationSync(root, { config: readConfig(root) }).websockets;
    await testEnvMiniflare.get(t)?.unsafeEvictDurableObject('', route.className, {
      name: 'room=lobby',
      webSockets: 'hibernate',
    });
    await socket.send({ type: 'say', text: 'after' });

    expect(socket.received.map((message) => message.text)).toEqual(['before', 'after']);
  }, 15_000);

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

  it('rejects unknown actions', async () => {
    const actions = t.room('/testing/[room]', { params: { room: 'lobby' } })
      .actions as unknown as Record<string, () => Promise<unknown>>;
    await expect(actions.missing()).rejects.toThrow('ws: Unknown room action "missing".');
  });
});

describe('room build cache', () => {
  const builds = () => {
    const cache = join(root, 'node_modules/.cache/void/testing');
    return readdirSync(cache).flatMap((key) =>
      readdirSync(join(cache, key))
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
    const [built] = builds();
    const { mtimeMs } = statSync(built);
    await using cached = await createTestEnv({ root, rooms: true });
    expect(builds()).toEqual([built]);
    expect(statSync(built).mtimeMs).toBe(mtimeMs);
    expect(await said(cached)).toEqual(['hi']);

    const route = join(root, 'routes/testing/[room].ws.ts');
    writeFileSync(route, room.replace('label(message.text)', "label(message.text) + '!'"));
    await using edited = await createTestEnv({ root, rooms: true });
    expect(await said(edited)).toEqual(['hi!']);

    writeFileSync(
      join(root, 'lib/label.ts'),
      'export const label = (text: string) => text.toUpperCase();\n',
    );
    await using imported = await createTestEnv({ root, rooms: true });
    expect(await said(imported)).toEqual(['HI!']);
  }, 60_000);
});
