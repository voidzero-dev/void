/**
 * Rooms for `createTestEnv({ rooms: true })`. The app's WebSocket routes are built into a
 * Worker that runs in the test env's Miniflare as real Durable Objects. Nothing here is
 * part of the public API, so another runtime could back `room()` the same way.
 */
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Miniflare } from 'miniflare';
import { join } from 'pathslash';
import type { ApplicationAnalysis } from '../application-analysis.ts';
import { findEnvFileForPaths } from '../codegen/env-types.ts';
import { getDatabaseCasing } from '../config.ts';
import { bindingRuntimePlugin } from '../plugin-binding-runtime.ts';
import { drizzlePlugin } from '../plugin-drizzle.ts';
import { createBareVoidRedirectPlugin } from '../plugin-worker-environment.ts';
import type { AuthState, AuthUser } from '../runtime/auth/index.ts';
import { interpolateRouteParams } from '../runtime/routing/route-url.ts';
import { publicRoutePattern } from '../shared/route-segment.ts';

const CONNECTION_HEADER = 'x-void-test-connection';
const ROUTE_HEADER = 'x-void-test-route';
const AUTH_HEADER = 'x-void-test-auth';
const ERROR_HEADER = 'x-void-test-error';
const SETTLE_TIMEOUT_MS = 5000;

/** @internal The Miniflare behind each test env, so tests can evict a room. */
export const testEnvMiniflare: WeakMap<object, Miniflare> = new WeakMap();

const resolve = (specifier: string) =>
  JSON.stringify(fileURLToPath(import.meta.resolve(specifier)));

/** The generated Worker: the app's room classes, instrumented so tests can wait for them. */
function compileRoomWorker(app: ApplicationAnalysis): string {
  const routes = app.websockets;
  const envFile = findEnvFileForPaths(app.root, app.paths);
  const lines = [
    // Importing env.ts registers the schema. Preparing the env applies defaults and conversions,
    // as a framework Worker does; only a read of a value the test left out fails, so a test
    // needn't supply every production secret.
    ...(envFile
      ? [
          `import ${JSON.stringify(envFile)};`,
          `import { _prepareEnv as prepareEnv } from ${resolve('#self/env')};`,
        ]
      : ['const prepareEnv = async () => {};']),
    "import { WorkerEntrypoint } from 'cloudflare:workers';",
    `import { __getWebSocketRoute, __registerWebSocketRoutes, __separateUser, buildWebSocketInstanceId, createWebSocketDurableObject, forwardWebSocketRequest } from ${resolve('#self/runtime/ws-server')};`,
    `import { getRoom } from ${resolve('void/ws/server')};`,
    ...routes.map(
      (route, index) =>
        `import route${index} from ${JSON.stringify(join(app.paths.routesDir, route.filePath))};`,
    ),
    `
const instances = new Map();
// The test names each connection. The name rides in the attachment, which hibernation keeps.
const tokenOf = (webSocket) => webSocket.deserializeAttachment()?.__voidTestToken;
const reviveDates = (_key, value) =>
  value && typeof value === 'object' && typeof value.$date === 'string' ? new Date(value.$date) : value;
// Stands in for Better Auth: the test names the user and session. The room never sees the
// test's headers, so the user travels beside the request.
const authOf = new WeakMap();
const resolveAuthState = async (request) => {
  const auth = authOf.get(request);
  return auth ? __separateUser(auth.user, auth.state) : null;
};

function instrument(Base, binding) {
  return class extends Base {
    #inFlight = 0;
    #received = new Map();
    #closed = new Map();
    #errors = [];
    constructor(state, env) {
      super(state, env);
      instances.set(state.id.toString(), { binding, id: state.id });
    }
    async fetch(request) {
      const token = request.headers.get(${JSON.stringify(CONNECTION_HEADER)});
      const auth = request.headers.get(${JSON.stringify(AUTH_HEADER)});
      const headers = new Headers(request.headers);
      for (const name of [...headers.keys()]) {
        if (name.startsWith('x-void-test-')) headers.delete(name);
      }
      const forwarded = new Request(request, { headers });
      if (auth) authOf.set(forwarded, JSON.parse(decodeURIComponent(auth), reviveDates));
      const before = new Set(this.state.getWebSockets().map((webSocket) => webSocket.deserializeAttachment()?.id));
      const response = await super.fetch(forwarded);
      for (const webSocket of this.state.getWebSockets()) {
        const attachment = webSocket.deserializeAttachment();
        if (attachment && !before.has(attachment.id)) {
          webSocket.serializeAttachment({ ...attachment, __voidTestToken: token });
        }
      }
      return response;
    }
    async #track(fn) {
      this.#inFlight++;
      try {
        return await fn();
      } catch (error) {
        this.#errors.push(error);
        throw error;
      } finally {
        this.#inFlight--;
      }
    }
    // The count lives on the socket too: hibernation drops this object's fields but keeps the
    // attachment. The field covers sockets the room closed while handling the message.
    webSocketMessage(webSocket, message) {
      const token = tokenOf(webSocket);
      return this.#track(() => super.webSocketMessage(webSocket, message)).finally(() => {
        this.#received.set(token, (this.#received.get(token) ?? 0) + 1);
        try {
          const attachment = webSocket.deserializeAttachment();
          webSocket.serializeAttachment({ ...attachment, __voidTestReceived: (attachment.__voidTestReceived ?? 0) + 1 });
        } catch {}
      });
    }
    #receivedBy(token) {
      const counts = this.state
        .getWebSockets()
        .filter((webSocket) => tokenOf(webSocket) === token)
        .map((webSocket) => webSocket.deserializeAttachment()?.__voidTestReceived ?? 0);
      return Math.max(this.#received.get(token) ?? 0, ...counts);
    }
    webSocketClose(webSocket, code, reason, wasClean) {
      const token = tokenOf(webSocket);
      const attachment = webSocket.deserializeAttachment();
      if (attachment?.__voidTestReset) return;
      // A closed socket leaves getWebSockets(), so keep its count from before hibernating.
      this.#received.set(token, Math.max(this.#received.get(token) ?? 0, attachment?.__voidTestReceived ?? 0));
      return this.#track(() => super.webSocketClose(webSocket, code, reason, wasClean)).finally(() => {
        this.#closed.set(token, { code, reason });
      });
    }
    // Report whether the callbacks the test caused have finished. When they have, send each open
    // test socket a marker, so the test knows every earlier message has reached it. The test polls:
    // workerd holds back WebSocket events while a call to the object is running.
    async __voidTestSettle(expected, marker) {
      const ready =
        this.#inFlight === 0 &&
        Object.entries(expected.received).every(([token, count]) => this.#receivedBy(token) >= count) &&
        expected.closed.every((token) => this.#closed.has(token));
      if (!ready) return { value: null };
      const errors = this.#errors.splice(0);
      if (errors.length > 0) throw errors[0];
      // A socket the room closed waits for the client's answer before onClose runs.
      const open = [];
      const closing = [];
      for (const webSocket of this.state.getWebSockets()) {
        const token = tokenOf(webSocket);
        if (!token || this.#closed.has(token)) continue;
        try {
          webSocket.send(JSON.stringify({ __voidTestSettled: marker }));
          open.push(token);
        } catch {
          closing.push(token);
        }
      }
      return { value: { open, closing, closed: Object.fromEntries(this.#closed) } };
    }
    async __voidTestReset() {
      for (const webSocket of this.state.getWebSockets()) {
        webSocket.serializeAttachment({ ...webSocket.deserializeAttachment(), __voidTestReset: true });
        webSocket.close(1012, 'Test env reset');
      }
      this.#received.clear();
      this.#closed.clear();
      this.#errors = [];
      await this.state.storage.deleteAlarm();
      await this.state.storage.deleteAll();
    }
  };
}
`,
    ...routes.map(
      (route, index) =>
        `export const ${route.className} = instrument(createWebSocketDurableObject(route${index}, ${JSON.stringify(
          {
            pattern: route.pattern,
            params: route.params,
            className: route.className,
            bindingName: route.bindingName,
            mode: route.mode,
            ...(route.name !== undefined && { name: route.name }),
          },
        )}, ${app.authEnabled ? '{}, resolveAuthState' : 'undefined, undefined'}), ${JSON.stringify(route.bindingName)});`,
    ),
    `const routes = [${routes
      .map(
        (route, index) =>
          `{ ...${JSON.stringify({
            pattern: route.pattern,
            params: route.params,
            className: route.className,
            bindingName: route.bindingName,
            mode: route.mode,
          })}, key: route${index}.key }`,
      )
      .join(', ')}];
__registerWebSocketRoutes(routes);

function stubFor(env, path, params) {
  const route = __getWebSocketRoute(path);
  const namespace = env[route.bindingName];
  return namespace.get(namespace.idFromName(buildWebSocketInstanceId(route, params)));
}

export default class extends WorkerEntrypoint {
  async fetch(request) {
    try {
      await prepareEnv(this.env);
      return await forwardWebSocketRequest(request, this.env, __getWebSocketRoute(request.headers.get(${JSON.stringify(ROUTE_HEADER)})));
    } catch (error) {
      // Tell the test the room threw, rather than turned the connection away.
      const message = error instanceof Error ? error.message : String(error);
      return new Response(null, { status: 500, headers: { ${JSON.stringify(ERROR_HEADER)}: encodeURIComponent(message) } });
    }
  }
  async action(path, params, name, args) {
    await prepareEnv(this.env);
    return { value: await getRoom(path, { params, env: this.env }).actions[name](...args) };
  }
  room(path, params) {
    const route = __getWebSocketRoute(path);
    return JSON.stringify([route.bindingName, buildWebSocketInstanceId(route, params)]);
  }
  settle(path, params, expected, marker) {
    return stubFor(this.env, path, params).__voidTestSettle(expected, marker);
  }
  async reset() {
    await Promise.all([...instances.values()].map(({ binding, id }) => this.env[binding].get(id).__voidTestReset()));
  }
}
`,
  ];
  return lines.join('\n');
}

/**
 * Build the app's WebSocket routes into a Worker with the app's Vite `resolve` and `define`
 * settings and Void's server plugins. Other plugins, including framework plugins, are left out:
 * rooms are server modules, and a framework plugin would set up a client build.
 */
export async function buildRoomWorker(app: ApplicationAnalysis, outDir: string): Promise<string> {
  const { build, loadConfigFromFile } = await import('vite');
  const entry = join(outDir, 'entry.mjs');
  writeFileSync(entry, compileRoomWorker(app));
  const loaded = await loadConfigFromFile(
    { command: 'build', mode: 'test' },
    undefined,
    app.root,
    'silent',
  );
  await build({
    root: app.root,
    configFile: false,
    logLevel: 'silent',
    mode: 'test',
    resolve: loaded?.config.resolve,
    define: loaded?.config.define,
    plugins: [
      createBareVoidRedirectPlugin(),
      bindingRuntimePlugin(app.bindingNames),
      drizzlePlugin(app.root, false, app.dialect, {
        d1BindingName: app.bindingNames?.d1,
        forceVirtualDb: app.authEnabled || app.bindingNames?.d1 !== undefined,
        casing: getDatabaseCasing(app.config),
      }),
    ],
    ssr: {
      noExternal: true,
      target: 'webworker',
      resolve: { conditions: ['workerd', 'worker', 'module', 'import'] },
    },
    build: {
      outDir: join(outDir, 'worker'),
      ssr: entry,
      target: 'esnext',
      minify: false,
      rollupOptions: {
        external: [/^cloudflare:/, /^node:/],
        output: { entryFileNames: 'worker.mjs', codeSplitting: false },
      },
    },
  });
  return join(outDir, 'worker', 'worker.mjs');
}

export type TestConnectOptions = {
  /** The signed-in user that `getUser()` returns in the room. */
  user?: AuthUser | null;
  /** The session that `getSession()` returns in the room. Its user is the default `user`. */
  session?: AuthState | null;
  /** Headers and query string for the upgrade request that `onBeforeConnect` sees. */
  request?: Request;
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
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    const { value } = await ask();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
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
        const data = JSON.parse(String(event.data)) as unknown;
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
          socket.send(JSON.stringify(event));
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
