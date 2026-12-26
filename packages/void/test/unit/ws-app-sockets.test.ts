import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { defineRoom } from '../../src/runtime/ws/index.ts';
import { createWebSocketDurableObject } from '../../src/runtime/ws/server.ts';
import type { StandardSchemaV1 } from '../../src/standard-schema.ts';
import { fakeWebSocketState } from '../helpers/websocket-state.ts';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const schema: StandardSchemaV1 = {
  '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
};
const MINUTE = 60_000;

/** The instance of a room's class that counts one app's connections, over storage that is counted. */
function createCounter() {
  const stored = new Map<string, unknown>();
  const rows = { read: 0, written: 0 };
  const storage = {
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    deleteAll: async () => {},
    transaction: async () => {},
    async get(key: string) {
      rows.read += 1;
      return structuredClone(stored.get(key));
    },
    async put(key: string, value: unknown) {
      rows.written += 1;
      stored.set(key, structuredClone(value));
    },
    async delete(key: string) {
      rows.written += 1;
      return stored.delete(key);
    },
    async list({ prefix }: { prefix: string }) {
      const found = [...stored].filter(([key]) => key.startsWith(prefix));
      rows.read += found.length;
      return new Map(found);
    },
  };
  const Room = createWebSocketDurableObject(
    defineRoom({ messages: { client: schema, server: schema } }),
    {
      pattern: '/computers/:computer',
      params: ['computer'],
      className: 'ComputersWs',
      bindingName: 'ComputersWs',
      apps: { 'front-door': 'front-door' },
    },
  );
  const counter = new Room(
    fakeWebSocketState({ storage: storage as unknown as DurableObjectStorage }),
    {},
  );
  let at = 0;
  return {
    rows,
    stored,
    /** A room's total, numbered as rooms number theirs. */
    report: (room: string, count: number, number = ++at) =>
      counter.__voidCountAppSockets!(room, count, number),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('reads and writes one row for each report, however many rooms are connected', async () => {
  const { rows, report } = createCounter();
  for (let room = 0; room < 300; room++) {
    expect(await report(`room-${room}`, 1)).toBe(true);
  }
  Object.assign(rows, { read: 0, written: 0 });
  await report('room-7', 0);
  await report('room-7', 1);
  expect(rows).toEqual({ read: 2, written: 2 });
});

it('forgets rooms without connections', async () => {
  const { stored, report } = createCounter();
  for (let room = 0; room < 50; room++) {
    await report(`room-${room}`, 1);
    await report(`room-${room}`, 0);
  }
  vi.advanceTimersByTime(2 * MINUTE);
  await report('room-last', 1);
  const kept = [...stored.values()].flatMap((value) => Object.keys(value as object));
  expect(kept).toEqual(['room-last']);
});

it('ignores a total that arrives after a newer one', async () => {
  const { report } = createCounter();
  await report('full', 999);
  // The room's only connection closed, and the report from before that comes in late.
  expect(await report('room', 0, 5000)).toBe(true);
  expect(await report('room', 1, 4000)).toBe(true);
  expect(await report('another', 1, 6000)).toBe(true);
});

it('holds a place for as long as its connection can last, and no longer', async () => {
  const { report } = createCounter();
  await report('full', 999);
  expect(await report('room', 1)).toBe(true);
  vi.advanceTimersByTime(50 * MINUTE);
  // It reconnected while the last one was closing, so the total didn't change.
  expect(await report('room', 1)).toBe(true);
  expect(await report('full', 999)).toBe(true);
  vi.advanceTimersByTime(50 * MINUTE);
  expect(await report('another', 1)).toBe(false);
  vi.advanceTimersByTime(11 * MINUTE);
  expect(await report('another', 1)).toBe(true);
});

it('refuses to start with an onRequest that the build could not see', () => {
  const room = (onRequest: (() => Response) | undefined, apps?: Record<string, string>) => () =>
    createWebSocketDurableObject(
      defineRoom({ messages: { client: schema, server: schema }, onRequest }),
      {
        pattern: '/computers/:computer',
        params: ['computer'],
        className: 'ComputersWs',
        bindingName: 'ComputersWs',
        ...(apps && { apps }),
      },
    );
  const answer = () => new Response();
  expect(room(answer, {})).toThrow("'/computers/:computer' has allowApps and onRequest");
  expect(room(undefined, {})).not.toThrow();
  expect(room(answer)).not.toThrow();
});
