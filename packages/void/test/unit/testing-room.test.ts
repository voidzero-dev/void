import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { literal, nullable, object, string } from 'valibot';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { getUser } from '../../src/runtime/auth/index.ts';
import { db, getBookmark, setSession, sql } from '../../src/runtime/db/index.ts';
import { defineRoom } from '../../src/runtime/ws/index.ts';
import { createTestEnv } from '../../src/testing/index.ts';
import type { TestEnv } from '../../src/testing/index.ts';

const ClientMessage = object({ type: literal('say'), text: string() });
const ServerMessage = object({
  type: literal('said'),
  text: string(),
  userId: nullable(string()),
});

const chat = defineRoom({
  messages: { client: ClientMessage, server: ServerMessage },
  onBeforeConnect(ctx) {
    if (new URL(ctx.request.url).searchParams.has('banned')) {
      return new Response('Banned', { status: 403 });
    }
  },
  async onConnect(ctx) {
    ctx.connection.setState({ userId: ctx.user?.id ?? null });
    await ctx.storage.put('joins', ((await ctx.storage.get<number>('joins')) ?? 0) + 1);
  },
  async onMessage(ctx, message) {
    setSession('first-primary');
    await db.run(sql`INSERT INTO notes (room, text) VALUES (${ctx.id}, ${message.text})`);
    await ctx.room.broadcast({ type: 'said', text: message.text, userId: getUser()?.id ?? null });
  },
  async onClose(ctx, details) {
    await ctx.storage.put('lastClose', details?.code);
  },
  actions: {
    async kick(ctx, userId: string) {
      let closed = 0;
      for (const connection of ctx.room.getConnections()) {
        if ((connection.state as { userId?: string } | undefined)?.userId === userId) {
          connection.close(4001, 'kicked');
          closed += 1;
        }
      }
      return { closed };
    },
    async stats(ctx) {
      const rows = await db.all<{ text: string }>(
        sql`SELECT text FROM notes WHERE room = ${ctx.id} ORDER BY id`,
      );
      return {
        id: ctx.id,
        params: ctx.params,
        joins: await ctx.storage.get<number>('joins'),
        lastClose: await ctx.storage.get<number>('lastClose'),
        notes: rows.map((row) => row.text),
        bookmark: getBookmark(),
      };
    },
  },
});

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
  root = mkdtempSync(join(tmpdir(), 'void-testing-room-'));
  mkdirSync(join(root, 'db/migrations'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{ "name": "fixture", "type": "module" }');
  writeFileSync(
    join(root, 'db/migrations/0001_notes.sql'),
    'CREATE TABLE notes (id INTEGER PRIMARY KEY, room TEXT NOT NULL, text TEXT NOT NULL);\n',
  );
  t = await createTestEnv({ root });
});
beforeEach(() => t.reset());
afterAll(async () => {
  await t.dispose();
  rmSync(root, { recursive: true, force: true });
});

describe('TestEnv.room()', () => {
  it('runs connect and message hooks and broadcasts to every connection', async () => {
    const room = t.room(chat, { params: { room: 'lobby' } });
    const first = await room.connect({ user: ada });
    const second = await room.connect();

    await first.send({ type: 'say', text: 'hi' });

    expect(room.id).toBe('room=lobby');
    expect(first.state).toEqual({ userId: 'u1' });
    expect(first.received).toEqual([{ type: 'said', text: 'hi', userId: 'u1' }]);
    expect(second.received).toEqual([{ type: 'said', text: 'hi', userId: 'u1' }]);
    expect(await room.storage.get('joins')).toBe(2);
  });

  it('runs actions with the room id, params, storage and void/db', async () => {
    const room = t.room(chat, { params: { room: 'lobby' } });
    const socket = await room.connect({ user: ada });
    await socket.send({ type: 'say', text: 'one' });
    await socket.send({ type: 'say', text: 'two' });

    const stats = await room.actions.stats();

    expect(stats).toMatchObject({
      id: 'room=lobby',
      params: { room: 'lobby' },
      joins: 1,
      notes: ['one', 'two'],
    });
    expect(typeof stats.bookmark).toBe('string');
  });

  it('lets an action close connections', async () => {
    const room = t.room(chat, { params: { room: 'lobby' } });
    const target = await room.connect({ user: ada });
    const bystander = await room.connect();

    expect(await room.actions.kick('u1')).toEqual({ closed: 1 });
    expect(target.closed).toEqual({ code: 4001, reason: 'kicked' });
    expect(bystander.closed).toBeNull();

    await bystander.send({ type: 'say', text: 'still here' });
    expect(target.received).toEqual([]);
    expect(bystander.received).toHaveLength(1);
  });

  it('closes a connection that sends an invalid message', async () => {
    const room = t.room(chat, { params: { room: 'lobby' } });
    const socket = await room.connect();

    // @ts-expect-error The harness validates like the deployed room.
    await socket.send({ type: 'shout' });

    expect(socket.closed).toEqual({ code: 1007, reason: 'Invalid message' });
    expect((await room.actions.stats()).notes).toEqual([]);
  });

  it('returns the onBeforeConnect response and keeps the connection out', async () => {
    const room = t.room(chat, { params: { room: 'lobby' } });
    const rejected = await room.connect({
      request: new Request('https://example.com/chat/lobby?banned'),
    });
    const member = await room.connect();
    await member.send({ type: 'say', text: 'hi' });

    expect(rejected.response?.status).toBe(403);
    expect(rejected.received).toEqual([]);
    expect(await room.storage.get('joins')).toBe(1);
  });

  it('runs onClose when the client closes', async () => {
    const room = t.room(chat, { params: { room: 'lobby' } });
    const socket = await room.connect();
    await socket.close(4000, 'bye');

    expect(socket.closed).toEqual({ code: 4000, reason: 'bye' });
    expect((await room.actions.stats()).lastClose).toBe(4000);
  });

  it('keeps rooms apart and rejects unknown actions', async () => {
    const lobby = t.room(chat, { params: { room: 'lobby' } });
    const other = t.room(chat, { params: { room: 'other' } });
    await (await lobby.connect()).send({ type: 'say', text: 'hi' });

    expect((await other.actions.stats()).notes).toEqual([]);
    const actions = other.actions as unknown as Record<string, () => Promise<unknown>>;
    await expect(actions.missing()).rejects.toThrow('ws: Unknown room action "missing".');
  });
});
