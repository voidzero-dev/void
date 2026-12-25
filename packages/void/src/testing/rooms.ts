/**
 * The room driver for `createTestEnv({ rooms: true })`: real WebSockets and RPC calls to the
 * Worker from `room-build.ts`, running in the test env's Miniflare. Nothing here is part of
 * the public API, so another runtime could back `room()` the same way.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { deadline } from '@void/deploy-core/async';
import type { Miniflare } from 'miniflare';
import type { CallerName } from '../app-names.ts';
import type { AuthState, AuthUser } from '../runtime/auth/index.ts';
import { interpolateRouteParams } from '../runtime/routing/route-url.ts';
import { publicRoutePattern } from '../shared/route-segment.ts';
import {
  AUTH_HEADER,
  CALLER_HEADER,
  CONNECTION_HEADER,
  ERROR_HEADER,
  ROUTE_HEADER,
  SETTLE_TIMEOUT_MS,
} from './room-build.ts';

/** @internal The Miniflare behind each test env, so tests can evict a room. */
export const testEnvMiniflare: WeakMap<object, Miniflare> = new WeakMap();

export type TestConnectOptions = {
  /** The signed-in user that `getUser()` returns in the room. */
  user?: AuthUser | null | undefined;
  /** The session that `getSession()` returns in the room. Its user is the default `user`. */
  session?: AuthState | null | undefined;
  /**
   * The app that opens the connection with `callApp()`, by its name in `callers`. A route with
   * `allowApps` turns every other connection away.
   */
  caller?: { app: CallerName } | undefined;
  /** Headers and query string for the upgrade request that `onBeforeConnect` sees. */
  request?: Request | undefined;
};

export type TestConnectionHandle = {
  received: Array<unknown>;
  response: Response | null;
  closed: { code: number; reason: string } | null;
  send(event: unknown): Promise<void>;
  close(code?: number, reason?: string): Promise<void>;
};

type Connection = {
  token: string;
  socket: NonNullable<Awaited<ReturnType<Miniflare['dispatchFetch']>>['webSocket']>;
  received: Array<unknown>;
  sent: number;
  closed: CloseDetails | null;
  /** The client closed it, so the room runs `onClose` for it. */
  closing: boolean;
  markers: Map<number, () => void>;
  seen: Set<number>;
};

/**
 * Encode Dates so the user and session keep them, and percent-encode the JSON: header values
 * can't carry characters outside Latin-1, such as many display names.
 */
function encodeAuth(value: { user: AuthUser | null; state: AuthState | null }): string {
  return encodeURIComponent(
    JSON.stringify(
      value,
      function replacer(this: Record<string, unknown>, key: string, entry: unknown) {
        const raw = this[key];
        return raw instanceof Date ? { $date: raw.toISOString() } : entry;
      },
    ),
  );
}

type CloseDetails = { code: number; reason: string };

type SettleReport = {
  /** Test sockets that are open and were sent a marker. */
  open: Array<string>;
  /** Test sockets the room closed whose `onClose` hasn't run yet. */
  closing: Array<string>;
  /** Test sockets whose `onClose` has run, with the close the room saw. */
  closed: Record<string, CloseDetails>;
};

/** The default export of the generated Worker, as Miniflare exposes it to Node. */
type RoomWorker = {
  /** The Durable Object a path and params reach, after the route's `key`. */
  room(path: string, params: Record<string, string>): Promise<string>;
  action(...args: Array<unknown>): Promise<{ value: unknown }>;
  settle(...args: Array<unknown>): Promise<{ value: SettleReport | null }>;
  reset(): Promise<void>;
};

/** Ask until the room reports it has settled. */
async function poll(ask: () => Promise<{ value: SettleReport | null }>): Promise<SettleReport> {
  using settling = deadline(SETTLE_TIMEOUT_MS);
  for (;;) {
    const { value } = await ask();
    if (value) {
      return value;
    }
    if (settling.aborted) {
      throw new Error(
        `testing: The room did not finish handling the test's messages within ${SETTLE_TIMEOUT_MS / 1000} seconds.`,
      );
    }
    await sleep(2);
  }
}

/** @internal Drive the rooms of a Worker built by `buildRoomWorker()`. */
export async function createRoomDriver(
  miniflare: Miniflare,
  options: { auth: boolean },
): Promise<{
  connect(
    path: string,
    params: Record<string, string>,
    options: TestConnectOptions,
  ): Promise<TestConnectionHandle>;
  action(
    path: string,
    params: Record<string, string>,
    name: string,
    args: Array<unknown>,
    // oxlint-disable-next-line quality/no-unknown-returns -- `TestRoom` types the result from the app's routes.
  ): Promise<unknown>;
  reset(): Promise<void>;
  /** Mark open connections closed when the env goes away. */
  dispose(): void;
}> {
  const groups = new Map<string, Array<Connection>>();
  let marker = 0;
  const fetcher: unknown = await miniflare.getWorker();
  const worker = fetcher as RoomWorker;

  // Group connections by the Durable Object they reach. A route's `key` can send two paths to
  // one instance, and a close or broadcast there reaches both.
  const rooms = new Map<string, string>();
  async function roomOf(path: string, params: Record<string, string>): Promise<string> {
    const request = JSON.stringify([path, params]);
    const room = rooms.get(request) ?? (await worker.room(publicRoutePattern(path), params));
    rooms.set(request, room);
    return room;
  }

  async function settle(path: string, params: Record<string, string>): Promise<void> {
    const room = await roomOf(path, params);
    const connections = groups.get(room) ?? [];
    const closing = new Set<string>();
    // A room-side close reaches `onClose` only after the client answers, so settle again.
    for (let round = 0; round < 10; round++) {
      const expected = {
        received: Object.fromEntries(
          connections.map((connection) => [connection.token, connection.sent]),
        ),
        closed: connections
          .filter((connection) => connection.closing || closing.has(connection.token))
          .map((connection) => connection.token),
      };
      const id = ++marker;
      const report = await poll(() =>
        worker.settle(publicRoutePattern(path), params, expected, id),
      );
      // Miniflare's socket in Node can be slow to see a close, so the room reports it.
      for (const connection of connections) {
        connection.closed ??= report.closed[connection.token] ?? null;
      }
      // Stop waiting on connections the room has finished closing: their counts live only in
      // the object's memory, which hibernation clears.
      groups.set(
        room,
        (groups.get(room) ?? []).filter((connection) => !report.closed[connection.token]),
      );
      const open = new Set(report.open);
      await Promise.all(
        connections
          .filter((connection) => open.has(connection.token))
          .map(
            (connection) =>
              new Promise<void>((resolve) => {
                if (connection.seen.delete(id)) {
                  resolve();
                } else {
                  connection.markers.set(id, resolve);
                }
              }),
          ),
      );
      const fresh = report.closing.filter((token) => !closing.has(token));
      if (fresh.length === 0) {
        return;
      }
      for (const token of fresh) {
        closing.add(token);
      }
    }
  }

  return {
    async connect(path, params, connectOptions) {
      const pattern = publicRoutePattern(path);
      const token = crypto.randomUUID();
      const url = new URL(interpolateRouteParams(pattern, params, true), 'https://void.test');
      const headers = new Headers(
        connectOptions.request ? [...connectOptions.request.headers] : [],
      );
      if (connectOptions.request) {
        url.search = new URL(connectOptions.request.url).search;
      }
      headers.set('upgrade', 'websocket');
      headers.set(ROUTE_HEADER, pattern);
      headers.set(CONNECTION_HEADER, token);
      if (connectOptions.caller) {
        headers.set(CALLER_HEADER, connectOptions.caller.app);
      }
      const session = connectOptions.session ?? null;
      const user =
        connectOptions.user === undefined ? (session?.user ?? null) : connectOptions.user;
      if ((user || session) && !options.auth) {
        // Without auth, a room never has a user, so a test that passes one would pass wrongly.
        throw new Error(
          'testing: This app has no auth, so a room connection has no user or session.',
        );
      }
      if (user || session) {
        headers.set(AUTH_HEADER, encodeAuth({ user, state: session }));
      }
      const response = await miniflare.dispatchFetch(url, { headers: Object.fromEntries(headers) });
      const socket = response.webSocket;
      const error = response.headers.get(ERROR_HEADER);
      if (error !== null) {
        throw new Error(decodeURIComponent(error));
      }
      if (!socket) {
        // A Response can't have a body with a null-body status, not even an empty one.
        const body = [204, 205, 304].includes(response.status)
          ? null
          : await response.arrayBuffer();
        return {
          received: [],
          response: new Response(body, {
            status: response.status,
            // Pairs, not an object: an object keeps only the last Set-Cookie.
            headers: [...response.headers],
          }),
          closed: null,
          send: () => Promise.reject(new Error('testing: The room turned this connection away.')),
          close: async () => {},
        };
      }
      const connection: Connection = {
        token,
        socket,
        received: [],
        sent: 0,
        closed: null,
        closing: false,
        markers: new Map(),
        seen: new Set(),
      };
      socket.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') {
          connection.received.push(new Uint8Array(event.data));
          return;
        }
        const data = JSON.parse(event.data) as unknown;
        const settled = (data as { __voidTestSettled?: number } | null)?.__voidTestSettled;
        if (typeof settled !== 'number') {
          connection.received.push(data);
        } else if (connection.markers.has(settled)) {
          connection.markers.get(settled)?.();
          connection.markers.delete(settled);
        } else {
          connection.seen.add(settled);
        }
      });
      socket.accept();
      const room = await roomOf(path, params);
      groups.set(room, [...(groups.get(room) ?? []), connection]);
      await settle(path, params);
      return {
        received: connection.received,
        response: null,
        get closed() {
          return connection.closed;
        },
        async send(event) {
          if (connection.closed || connection.closing) {
            throw new Error('testing: This connection is closed.');
          }
          connection.sent++;
          // Copied so the view has a plain ArrayBuffer, as Miniflare's socket requires.
          socket.send(event instanceof Uint8Array ? new Uint8Array(event) : JSON.stringify(event));
          await settle(path, params);
        },
        async close(code = 1000, reason = '') {
          if (connection.closed || connection.closing) {
            return;
          }
          connection.closing = true;
          connection.closed = { code, reason };
          socket.close(code, reason);
          await settle(path, params);
        },
      };
    },
    async action(path, params, name, args) {
      const { value } = await worker.action(publicRoutePattern(path), params, name, args);
      await settle(path, params);
      return value;
    },
    async reset() {
      await worker.reset();
      for (const connection of [...groups.values()].flat()) {
        connection.closed ??= { code: 1012, reason: 'Test env reset' };
      }
      groups.clear();
    },
    dispose() {
      for (const connection of [...groups.values()].flat()) {
        connection.closed ??= { code: 1001, reason: 'Test env disposed' };
      }
    },
  };
}
