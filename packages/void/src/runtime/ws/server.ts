import { VoidHeader } from '@void/edge';
import {
  APP_SOCKET_TAG,
  isWebSocketUpgrade,
  readAppCallHeaders,
  setAppCallHeaders,
} from '@void/edge/app-call';
import type { DeliveredAppCall } from '@void/edge/app-call';
import { DurableObject as CloudflareDurableObject } from 'cloudflare:workers';
import { appOnlyOnRequestError } from '../../shared/app-only-websocket.ts';
import type { StandardSchemaV1 } from '../../standard-schema.ts';
import { readAppCallScope, recordAppCallScope } from '../app-call/state.ts';
import type { VoidAuthEnv, VoidAuthRuntimeOptions } from '../auth/better-auth-shared.ts';
import type { AuthState, AuthUser } from '../auth/index.ts';
import { FORWARDED_SESSION_HEADER, requestSessionCookies } from '../auth/response.ts';
import { withAuthState } from '../auth/state.ts';
import { withRuntimeEnv } from '../env/runtime.ts';
import type { CloudEnv } from '../handler/index.ts';
import { separateTransactionPools } from '../request-scope.ts';
import { HEARTBEAT_PING, HEARTBEAT_PONG } from './heartbeat.ts';
import type {
  AnyWebSocketDefinition,
  RoomActionContext,
  RoomContext,
  RoomController,
  SocketContext,
  WebSocketConnection,
  WebSocketInstanceKey,
} from './index.ts';

export type WebSocketRouteMeta = {
  name?: string;
  key?: WebSocketInstanceKey;
  pattern: string;
  params: Array<string>;
  className: string;
  bindingName: string;
  /** `room` routes accept `getRoom()` actions; `socket` routes do not. */
  mode?: 'room' | 'socket';
  /**
   * The projects that may open this route, by their `callers` name, when its file has `allowApps`.
   * It then takes those apps and nobody else.
   */
  apps?: Record<string, string>;
};

export type WebSocketDurableObjectInstance = {
  fetch(request: Request): Promise<Response>;
  /** Server-only RPC used by `getRoom()`. Never reachable from a client message or HTTP request. */
  __voidRoomAction?(request: RoomActionRequest): Promise<unknown>;
  /** Server-only RPC between rooms: see `#countAppSockets`. */
  __voidCountAppSockets?(room: string, count: number, at: number): Promise<boolean>;
  /** Server-only RPC that rooms from before WebSocket calls don't have: see `forwardWebSocketRequest`. */
  __voidTakesApps?(): Promise<boolean>;
  alarm?(): Promise<void>;
  webSocketMessage(
    webSocket: WebSocket,
    message: string | ArrayBuffer | ArrayBufferView,
  ): Promise<void>;
  webSocketClose(
    webSocket: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void>;
};

type RoomNamespace = {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): Required<WebSocketDurableObjectInstance>;
};

type RoomActionRequest = {
  name: string;
  args: Array<unknown>;
  /** Instance id the caller addressed, so actions see the same `id` clients do. */
  id: string;
  params: Record<string, string>;
};

export type WebSocketDurableObjectClass = {
  new (state: DurableObjectState, env: Record<string, unknown>): WebSocketDurableObjectInstance;
};

// `void/testing` resolves a user apart from the session, as `t.run()` accepts them. A symbol
// marks the pair, so it takes no property name from an app's custom session.
const SEPARATE_USER: unique symbol = Symbol('void.ws.separateUser');
type SeparateUser = { [SEPARATE_USER]: AuthUser | null; state: AuthState | null };

/** @internal */
export function __separateUser(user: AuthUser | null, state: AuthState | null): SeparateUser {
  return { [SEPARATE_USER]: user, state };
}

type ResolveVoidAuthState = (
  request: Request,
  env: VoidAuthEnv,
  runtime: VoidAuthRuntimeOptions,
) => Promise<AuthState | SeparateUser | null>;

type StoredConnection = {
  id: string;
  params: Record<string, string>;
  roomId: string;
  user: AuthUser | null;
  authState?: AuthState | null;
  state?: unknown;
  /** The app that opened this connection with `callApp()`. It has no user. */
  app?: ConnectedApp;
  /**
   * Whether the room closed this connection. `readyState` can't tell: a client that closes, or
   * breaks off, can be past 1 before its last messages are handled. Set from the start, as an
   * attachment at its size limit couldn't take one more field.
   */
  closed?: boolean;
};

/** `project` is what this app's `callers` gave the name when the connection opened. */
type CallingApp = { name: string; project: string; depth: number };
type ConnectedApp = CallingApp & { closeAt: number };

/**
 * A connection from another app closes 45 to 60 minutes after it opened, so its caller is checked
 * again. A suspended or deleted caller keeps one no longer. They don't all close at once.
 */
const APP_SOCKET_LIFETIME_MS = 60 * 60_000;
/** How long one keeps its place in `onBeforeConnect`. Its caller gives up long before. */
const APP_SOCKET_OPENING_MS = 60_000;
/** The open connections one app may hold to one route, as for `void/live`. */
const MAX_APP_SOCKETS = 1000;
/** Names the instance of a room's own class that counts one app's connections to all of them. */
const APP_SOCKET_COUNTER = '__void:app-sockets:';
/** What it keeps, as one value: that is read and written for every connection. */
type AppSocketRooms = Record<string, { count: number; at: number; until: number }>;

/**
 * Whether `route` takes a WebSocket from `app`, or from a person without one. With `allowApps` it
 * takes the listed apps and nobody else: people could otherwise pose as one of them. Without it, no
 * app may open one. Asked for each new connection, and for each open one when its room wakes.
 */
function admits(route: WebSocketRouteMeta, app: CallingApp | undefined): boolean {
  return route.apps
    ? Object.entries(route.apps).some(
        ([name, project]) => name === app?.name && project === app.project,
      )
    : !app;
}

/** The answer to a request `route` doesn't take. A file with `allowApps` takes only WebSockets. */
function refuse(
  request: Request,
  route: WebSocketRouteMeta,
  app: CallingApp | undefined,
): Response | undefined {
  const taken = isWebSocketUpgrade(request) ? admits(route, app) : !route.apps;
  return taken
    ? undefined
    : new Response('Only an app that allowApps lists can open this WebSocket.', { status: 403 });
}

/** The raw params of `pathname`, or `null` when it doesn't match `pattern`. */
function matchRoute(pattern: string, pathname: string): Record<string, string> | null {
  const patternSegments = pattern.split('/').filter(Boolean);
  const pathSegments = pathname.split('/').filter(Boolean);
  const params: Record<string, string> = {};

  let i = 0;
  for (; i < patternSegments.length; i++) {
    const patternSegment = patternSegments[i];
    const pathSegment = pathSegments[i];

    if (patternSegment === '*') {
      return params;
    }

    if (patternSegment.endsWith('{.+}') && patternSegment.startsWith(':')) {
      params[patternSegment.slice(1, -4)] = pathSegments.slice(i).join('/');
      return params;
    }

    if (pathSegment === null || pathSegment === undefined) {
      return null;
    }

    if (patternSegment.startsWith(':')) {
      params[patternSegment.slice(1)] = pathSegment;
      continue;
    }

    if (patternSegment !== pathSegment) {
      return null;
    }
  }

  return i === pathSegments.length ? params : null;
}

/**
 * The decoded params of `request`, `{}` when it doesn't match `route`, or `null` when a
 * param holds a malformed percent escape, which can't name an instance.
 */
function getRouteParams(
  request: Request,
  route: WebSocketRouteMeta,
): Record<string, string> | null {
  const { pathname } = new URL(request.url);
  const params = matchRoute(route.pattern, pathname) ?? {};
  try {
    return Object.fromEntries(
      Object.entries(params).map(([name, value]) => [name, decodeURIComponent(value)]),
    );
  } catch {
    return null;
  }
}

export function buildWebSocketInstanceId(
  route: Pick<WebSocketRouteMeta, 'params' | 'key'>,
  params: Record<string, string>,
): string {
  if (route.key) {
    const key = route.key({ params });
    if (typeof key !== 'string') {
      throw new Error('ws: key must return a string synchronously.');
    }
    if (key.startsWith(APP_SOCKET_COUNTER)) {
      throw new Error('ws: key returned a name that Void uses.');
    }
    return key;
  }
  if (route.params.length === 0) {
    return 'default';
  }
  const entries = route.params.map((name) => [name, params[name] ?? ''] as const);
  if (entries.length > 1 && entries.some(([, value]) => value.includes('&'))) {
    // Keep unambiguous legacy identities. Ambiguous tuples must not adopt the
    // old shared object's data, or collide with literal percent-encoded values.
    return `v2:${JSON.stringify(entries)}`;
  }
  return route.params.map((name) => `${name}=${params[name] ?? ''}`).join('&');
}

/** Present bracket parameters without changing the router's compiled patterns. */
function canonicalWebSocketPattern(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => {
      if (segment === '[...]') {
        return '*';
      }
      const param = segment.match(/^\[\.\.\.([^\]]+)\]$/);
      if (param) {
        return `:${param[1]}{.+}`;
      }
      const named = segment.match(/^\[([^\]]+)\]$/);
      return named ? `:${named[1]}` : segment;
    })
    .join('/');
}

/**
 * Route metadata for `getRoom()`. The generated route table registers it once per
 * worker, so server code can address the same instance a client's `connect()` does.
 * Shared through `globalThis` because dev can evaluate this module more than once.
 */
const WEB_SOCKET_ROUTES_SYMBOL: unique symbol = Symbol.for('void.webSocketRoutes.v1');
const sharedWebSocketRoutes = globalThis as {
  [WEB_SOCKET_ROUTES_SYMBOL]?: Map<string, WebSocketRouteMeta>;
};
const webSocketRoutes = (sharedWebSocketRoutes[WEB_SOCKET_ROUTES_SYMBOL] ??= new Map<
  string,
  WebSocketRouteMeta
>());

/** @internal Called by the generated route table. */
export function __registerWebSocketRoutes(routes: Array<WebSocketRouteMeta>): void {
  webSocketRoutes.clear();
  for (const route of routes) {
    webSocketRoutes.set(canonicalWebSocketPattern(route.pattern), route);
  }
}

/** @internal Route metadata registered by the generated route table. */
export function __getWebSocketRoute(pattern: string): WebSocketRouteMeta | undefined {
  return webSocketRoutes.get(canonicalWebSocketPattern(pattern));
}

/** A validated server event as a frame: bytes go out as a binary frame, anything else as JSON text. */
async function serializeServerEvent(
  schema: StandardSchemaV1,
  event: unknown,
): Promise<string | Uint8Array> {
  const result = await schema['~standard'].validate(event);
  if (result.issues) {
    throw new Error(
      `ws: Message validation failed: ${result.issues.map((issue) => issue.message).join('; ')}.`,
    );
  }
  return result.value instanceof Uint8Array ? result.value : JSON.stringify(result.value);
}

/** The bytes of a binary frame, for a client schema that accepts `Uint8Array`. */
function frameBytes(message: ArrayBuffer | ArrayBufferView): Uint8Array {
  return message instanceof ArrayBuffer
    ? new Uint8Array(message)
    : new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
}

function withConnectionAuth<T>(stored: StoredConnection, fn: () => Promise<T> | T): Promise<T> {
  if (stored.app) {
    // For `getCaller()`, and so a `callApp()` from a message still counts towards the depth limit.
    const { name: app, depth } = stored.app;
    recordAppCallScope({ incoming: { target: '', app, depth, person: null }, outgoing: null });
  }
  return Promise.resolve(withAuthState({ user: stored.user, state: stored.authState ?? null }, fn));
}

function getStoredConnection(webSocket: WebSocket): StoredConnection {
  const stored = (
    webSocket as {
      deserializeAttachment?: () => StoredConnection | undefined;
    }
  ).deserializeAttachment?.();

  if (stored) {
    return {
      ...stored,
      authState: stored.authState ?? null,
    };
  }

  return {
    id: crypto.randomUUID(),
    params: {},
    roomId: 'default',
    user: null,
    authState: null,
  };
}

function completeWebSocketClose(webSocket: WebSocket, code: number, reason: string): void {
  if (webSocket.readyState === 3) {
    return;
  }
  if ([1004, 1005, 1006, 1015].includes(code)) {
    webSocket.close();
  } else {
    webSocket.close(code, reason);
  }
}

function setStoredConnection(webSocket: WebSocket, data: StoredConnection): void {
  (
    webSocket as WebSocket & { serializeAttachment?: (value: StoredConnection) => void }
  ).serializeAttachment?.(data);
}

type CloseWebSocket = (webSocket: WebSocket, code?: number, reason?: string) => void;

/** Closes a connection for the room. The client may ignore that, so drop what it still sends. */
const closeForRoom: CloseWebSocket = (webSocket, code, reason) => {
  webSocket.close(code, reason);
  setStoredConnection(webSocket, { ...getStoredConnection(webSocket), closed: true });
};

function createConnection<ServerEvent>(
  webSocket: WebSocket,
  serverSchema: StandardSchemaV1,
  closeWebSocket: CloseWebSocket,
): WebSocketConnection<ServerEvent> {
  return {
    get id() {
      return getStoredConnection(webSocket).id;
    },
    get state() {
      return getStoredConnection(webSocket).state;
    },
    async send(event) {
      webSocket.send(await serializeServerEvent(serverSchema, event));
    },
    close(code, reason) {
      closeWebSocket(webSocket, code, reason);
    },
    setState(data) {
      const stored = getStoredConnection(webSocket);
      setStoredConnection(webSocket, { ...stored, state: data });
    },
  };
}

function createRoomController<ServerEvent>(
  state: DurableObjectState,
  serverSchema: StandardSchemaV1,
  closeWebSocket: CloseWebSocket,
): RoomController<ServerEvent> {
  // workerd keeps a closing socket in getWebSockets() (the one in onClose, or one this room just
  // closed), and send() throws on it. It has left the room.
  const openSockets = () => state.getWebSockets().filter((socket) => socket.readyState === 1);
  const connectionOf = (socket: WebSocket) =>
    createConnection<ServerEvent>(socket, serverSchema, closeWebSocket);
  return {
    async broadcast(event, excludeIds = []) {
      const payload = await serializeServerEvent(serverSchema, event);
      for (const socket of openSockets()) {
        if (!excludeIds.includes(getStoredConnection(socket).id)) {
          socket.send(payload);
        }
      }
    },
    getConnections() {
      return openSockets().map(connectionOf);
    },
    getConnection(id) {
      const socket = openSockets().find((item) => getStoredConnection(item).id === id);
      return socket ? connectionOf(socket) : undefined;
    },
  };
}

function createHookContext(
  definition: AnyWebSocketDefinition,
  state: DurableObjectState,
  env: Record<string, unknown>,
  request: Request,
  webSocket: WebSocket,
  stored: StoredConnection,
  closeWebSocket: CloseWebSocket,
): RoomContext | SocketContext {
  const serverSchema = definition.messages.server;
  const base = {
    id: stored.roomId,
    params: stored.params,
    user: stored.user,
    request,
    env: env as CloudEnv['Bindings'],
    storage: state.storage,
  };
  const connection = createConnection<unknown>(webSocket, serverSchema, closeWebSocket);
  return definition.__kind === 'room'
    ? {
        ...base,
        room: createRoomController<unknown>(state, serverSchema, closeWebSocket),
        connection,
      }
    : { ...base, socket: connection };
}

function assertDefinition(definition: AnyWebSocketDefinition): void {
  if (!definition?.messages?.client || !definition?.messages?.server) {
    throw new Error('ws: WebSocket routes must define both messages.client and messages.server.');
  }
}

export function createWebSocketDurableObject(
  definition: AnyWebSocketDefinition,
  route: WebSocketRouteMeta,
  authRuntime?: VoidAuthRuntimeOptions,
  resolveAuthState?: ResolveVoidAuthState,
): WebSocketDurableObjectClass {
  assertDefinition(definition);
  if (definition.name !== route.name) {
    throw new Error(
      'ws: name must be statically discoverable in the route definition. Run void info to inspect this route.',
    );
  }
  if (route.apps && definition.onRequest) {
    throw appOnlyOnRequestError(route.pattern);
  }
  const instanceRoute = { ...route, key: definition.key };

  class VoidWebSocketDurableObject
    extends CloudflareDurableObject<Record<string, unknown>>
    implements WebSocketDurableObjectInstance
  {
    readonly state: DurableObjectState;
    /** Connections from apps that have a place but aren't accepted yet, and when each loses it. */
    readonly #opening = new Map<StoredConnection, number>();
    /** Numbers what this room tells the counter, across restarts too. */
    #countedAt = 0;
    /** The room's own alarm, which its app can't reach. */
    #alarm: Pick<DurableObjectStorage, 'setAlarm' | 'deleteAlarm'>;
    declare alarm?: () => Promise<void>;
    declare webSocketError?: (webSocket: WebSocket) => void;

    static {
      if (route.apps) {
        // No other room gets one, so the runtime keeps refusing the alarms their apps set.
        this.prototype.alarm = async function () {
          await this.#closeAppSocketsOnTime();
          // A room that restarted no longer knows which ones were opening.
          for (const project of new Set(Object.values(route.apps ?? {}))) {
            await this.#countAppSockets(project).catch(() => {});
          }
        };
        // The only event for a connection whose message was too large.
        this.prototype.webSocketError = function (webSocket) {
          this.#free(getStoredConnection(webSocket).app);
        };
      }
    }

    constructor(state: DurableObjectState, env: Record<string, unknown>) {
      // Extending `DurableObject` enables RPC, which is how `getRoom()` reaches actions.
      // Every other method stays `#`-private so it never joins that RPC surface.
      super(state, env);
      this.state = state;
      // connect() pings to find a half-open socket. The runtime answers without waking the
      // room, so neither onMessage nor the client schema ever sees the ping.
      state.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(HEARTBEAT_PING, HEARTBEAT_PONG),
      );
      separateTransactionPools(state.storage);
      this.#alarm = route.apps ? this.#keepAlarm(state.storage) : state.storage;
      // Before the event that woke the room reaches the app: a deploy may have changed `allowApps`.
      if (this.#closeEndedAppSockets().ended) {
        state.waitUntil(this.#closeAppSocketsOnTime());
      }
    }

    /** Closes a connection. The client may answer late or never, so its place is free from here. */
    readonly #close: CloseWebSocket = (webSocket, code, reason) => {
      closeForRoom(webSocket, code, reason);
      this.#free(getStoredConnection(webSocket).app);
    };

    /** A connection from `app` ended: gives its place back, and the timer goes to the next one. */
    #free(app: ConnectedApp | undefined): void {
      if (app) {
        this.state.waitUntil(this.#countAppSockets(app.project).catch(() => {}));
        this.state.waitUntil(this.#closeAppSocketsOnTime());
      }
    }

    /**
     * Closes the connections this code wouldn't take, or whose time is up, and frees their places.
     * One that takes too long to open loses its place too. Returns when the next one's time is up. With
     * `allowApps`, that includes people from before the file had it.
     */
    #closeEndedAppSockets() {
      let next = Number.POSITIVE_INFINITY;
      let ended = false;
      const projects = new Set<string>();
      for (const socket of this.state.getWebSockets(route.apps ? undefined : APP_SOCKET_TAG)) {
        const { app } = getStoredConnection(socket);
        if (socket.readyState !== 1) {
          continue;
        }
        if (app && admits(route, app) && app.closeAt > Date.now()) {
          next = Math.min(next, app.closeAt);
          continue;
        }
        ended = true;
        if (admits(route, app)) {
          closeForRoom(socket, 1012, 'reconnect');
        } else {
          closeForRoom(socket, 1008, 'not allowed');
        }
        if (app) {
          projects.add(app.project);
        }
      }
      for (const [{ app }, until] of this.#opening) {
        if (until > Date.now()) {
          next = Math.min(next, until);
        } else if (app) {
          projects.add(app.project);
        }
      }
      for (const project of projects) {
        this.state.waitUntil(this.#countAppSockets(project).catch(() => {}));
      }
      return { next, ended };
    }

    async #closeAppSocketsOnTime(): Promise<void> {
      const { next } = this.#closeEndedAppSockets();
      // Without one, nothing is left to wake the room for.
      await (Number.isFinite(next) ? this.#alarm.setAlarm(next) : this.#alarm.deleteAlarm());
    }

    /** The app can't replace or drop the alarm that closes connections on time. */
    #keepAlarm(
      storage: DurableObjectStorage,
    ): Pick<DurableObjectStorage, 'setAlarm' | 'deleteAlarm'> {
      const alarm = {
        setAlarm: storage.setAlarm.bind(storage),
        deleteAlarm: storage.deleteAlarm.bind(storage),
      };
      const thenKeep =
        <Args extends Array<unknown>, Value>(change: (...args: Args) => Promise<Value>) =>
        (...args: Args) =>
          change(...args).finally(() => this.#closeAppSocketsOnTime());
      Object.assign(storage, {
        setAlarm: () =>
          Promise.reject(new Error("ws: A WebSocket route with allowApps can't set an alarm.")),
        deleteAlarm: () => Promise.resolve(),
        deleteAll: thenKeep(storage.deleteAll.bind(storage)),
        transaction: thenKeep(storage.transaction.bind(storage)),
      });
      return alarm;
    }

    /**
     * Tells the counter how many connections `project` holds here, and returns whether it may. A
     * total per room, so computers that reconnect after a restart replace their own.
     */
    async #countAppSockets(project: string): Promise<boolean> {
      const rooms = this.env[route.bindingName] as RoomNamespace;
      const open = this.state
        .getWebSockets(APP_SOCKET_TAG)
        .filter((socket) => socket.readyState === 1)
        .map(getStoredConnection);
      for (const [stored, until] of this.#opening) {
        if (until <= Date.now()) {
          this.#opening.delete(stored);
        }
      }
      const count = [...open, ...this.#opening.keys()].filter(
        ({ app }) => app?.project === project,
      ).length;
      this.#countedAt = Math.max(Date.now(), this.#countedAt + 1);
      return await rooms
        .get(rooms.idFromName(`${APP_SOCKET_COUNTER}${project}`))
        .__voidCountAppSockets(this.state.id.toString(), count, this.#countedAt);
    }

    /** On the counter: takes a room's count unless it would pass the limit. */
    async __voidCountAppSockets(room: string, count: number, at: number): Promise<boolean> {
      const now = Date.now();
      const rooms = (await this.state.storage.get<AppSocketRooms>('rooms')) ?? {};
      let total = count;
      for (const [id, other] of Object.entries(rooms)) {
        if (other.until <= now) {
          delete rooms[id];
        } else if (id !== room) {
          total += other.count;
        }
      }
      const mine = rooms[room] ?? { count: 0, at: 0 };
      // Two of the room's totals overlapped, and the newer one, which counts what this one does, is here.
      if (mine.at > at) {
        return true;
      }
      if (total > MAX_APP_SOCKETS && count > mine.count) {
        return false;
      }
      // By then each of these has closed, even if the room went away without saying so. An empty
      // room stays a minute, for an older total that is still on its way.
      const until = now + (count > 0 ? APP_SOCKET_LIFETIME_MS : 60_000);
      rooms[room] = { count, at, until };
      await this.state.storage.put('rooms', rooms);
      return true;
    }

    async __voidTakesApps(): Promise<boolean> {
      return true;
    }

    fetch(request: Request): Promise<Response> {
      return withRuntimeEnv(this.env, () => this.#handleFetch(request), this.state);
    }

    async __voidRoomAction(request: RoomActionRequest): Promise<unknown> {
      return withRuntimeEnv(
        this.env,
        () => {
          const actions = definition.__kind === 'room' ? definition.actions : undefined;
          const action =
            actions && Object.hasOwn(actions, request.name) ? actions[request.name] : undefined;
          if (typeof action !== 'function') {
            throw new Error(`ws: Unknown room action "${request.name}".`);
          }
          const context: RoomActionContext = {
            id: request.id,
            params: request.params,
            env: this.env as CloudEnv['Bindings'],
            storage: this.state.storage,
            room: createRoomController<unknown>(
              this.state,
              definition.messages.server,
              this.#close,
            ),
          };
          const handler = action as (
            context: RoomActionContext,
            ...args: Array<unknown>
          ) => unknown;
          return handler(context, ...request.args);
        },
        this.state,
      );
    }

    #context(
      request: Request,
      webSocket: WebSocket,
      stored: StoredConnection,
    ): RoomContext | SocketContext {
      return createHookContext(
        definition,
        this.state,
        this.env,
        request,
        webSocket,
        stored,
        this.#close,
      );
    }

    async #handleFetch(request: Request): Promise<Response> {
      // forwardWebSocketRequest has already turned away a malformed path.
      const params = getRouteParams(request, route) ?? {};
      const roomId = buildWebSocketInstanceId(instanceRoute, params);
      // Only forwardWebSocketRequest sets this header, after stripping any copy a client sent.
      // Hooks see the request as the client sent it.
      const forwarded = request.headers.get(FORWARDED_SESSION_HEADER);
      const call = readAppCallHeaders(request.headers);
      const app: ConnectedApp | undefined = call
        ? {
            name: call.app,
            project: call.target,
            depth: call.depth,
            closeAt: Date.now() + Math.round(APP_SOCKET_LIFETIME_MS * (0.75 + Math.random() / 4)),
          }
        : undefined;
      request = withForwardedHeaders(request, undefined, null);
      // The Worker asked this too, but one from before a deploy can reach a room from after it.
      const refusal = refuse(request, route, app);
      if (refusal) {
        return refusal;
      }
      if (forwarded) {
        requestSessionCookies.set(request, forwarded);
      }
      const resolved =
        authRuntime && resolveAuthState && !app
          ? await resolveAuthState(request, this.env, authRuntime)
          : null;
      const { user, state: authState } =
        resolved && SEPARATE_USER in resolved
          ? { user: resolved[SEPARATE_USER], state: resolved.state }
          : { user: resolved?.user ?? null, state: resolved };

      if (isWebSocketUpgrade(request)) {
        const stored: StoredConnection = {
          id: crypto.randomUUID(),
          params,
          roomId,
          user,
          authState,
          closed: false,
          ...(app && { app }),
        };
        return app
          ? this.#connectApp(app.project, request, stored)
          : this.#connect(request, stored);
      }

      const onRequest = definition.onRequest;
      if (!onRequest) {
        return new Response('Upgrade Required', { status: 426 });
      }

      const stored: StoredConnection = {
        id: crypto.randomUUID(),
        params,
        roomId,
        user,
        authState,
      };
      const ctx = this.#context(request, new WebSocketPair()[1], stored);
      return withConnectionAuth(stored, () => onRequest.call(definition, ctx as never));
    }

    async #connect(request: Request, stored: StoredConnection): Promise<Response> {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      setStoredConnection(server, stored);

      const beforeConnectCtx = this.#context(request, server, stored);
      const decision = await withConnectionAuth(stored, () =>
        definition.onBeforeConnect?.(beforeConnectCtx as never),
      );
      if (decision instanceof Response) {
        return decision;
      }
      // The hook can finish after its deadline but before the alarm clears the reservation.
      if (stored.app && (this.#opening.get(stored) ?? 0) <= Date.now()) {
        return new Response('onBeforeConnect took over a minute.', {
          status: 503,
          headers: { 'Retry-After': '60' },
        });
      }

      this.state.acceptWebSocket(server, stored.app ? [APP_SOCKET_TAG] : []);
      // From here it counts as an open one.
      this.#opening.delete(stored);

      const connectCtx = this.#context(request, server, stored);
      try {
        if (stored.app) {
          // Sets its timer, as onConnect may never end.
          await this.#closeAppSocketsOnTime();
        }
        await withConnectionAuth(stored, () => definition.onConnect?.(connectCtx as never));
      } catch (error) {
        // The calling app gets an error and no socket, so nothing else would close this end.
        if (stored.app) {
          closeForRoom(server, 1011, 'onConnect failed');
        }
        throw error;
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    /** Connects when `project` may hold one more connection. */
    async #connectApp(
      project: string,
      request: Request,
      stored: StoredConnection,
    ): Promise<Response> {
      this.#opening.set(stored, Date.now() + APP_SOCKET_OPENING_MS);
      let opened = false;
      try {
        if (!(await this.#countAppSockets(project))) {
          return new Response(`Too many open connections (${MAX_APP_SOCKETS}).`, {
            status: 429,
            headers: { 'Retry-After': '60' },
          });
        }
        await this.#closeAppSocketsOnTime();
        const response = await this.#connect(request, stored);
        opened = response.status === 101;
        return response;
      } finally {
        this.#opening.delete(stored);
        if (!opened) {
          await this.#countAppSockets(project).catch(() => {});
          await this.#closeAppSocketsOnTime();
        }
      }
    }

    webSocketMessage(
      webSocket: WebSocket,
      message: string | ArrayBuffer | ArrayBufferView,
    ): Promise<void> {
      return withRuntimeEnv(
        this.env,
        () => this.#handleWebSocketMessage(webSocket, message),
        this.state,
      );
    }

    async #handleWebSocketMessage(
      webSocket: WebSocket,
      message: string | ArrayBuffer | ArrayBufferView,
    ): Promise<void> {
      const stored = getStoredConnection(webSocket);
      if (stored.closed) {
        return;
      }
      let parsed: unknown;
      if (typeof message === 'string') {
        try {
          parsed = JSON.parse(message);
        } catch {
          this.#close(webSocket, 1007, 'Invalid JSON');
          return;
        }
      } else {
        parsed = frameBytes(message);
      }

      const result = await definition.messages.client['~standard'].validate(parsed);
      // The room may have closed it while an async schema was still validating.
      if (getStoredConnection(webSocket).closed) {
        return;
      }
      if (result.issues) {
        this.#close(webSocket, 1007, 'Invalid message');
        return;
      }

      const request = new Request(`https://void.local${route.pattern}`);
      const ctx = this.#context(request, webSocket, stored);
      await withConnectionAuth(stored, () =>
        definition.onMessage?.(ctx as never, result.value as never),
      );
    }

    webSocketClose(
      webSocket: WebSocket,
      code: number,
      reason: string,
      wasClean: boolean,
    ): Promise<void> {
      return withRuntimeEnv(
        this.env,
        () => this.#handleWebSocketClose(webSocket, code, reason, wasClean),
        this.state,
      );
    }

    async #handleWebSocketClose(
      webSocket: WebSocket,
      code: number,
      reason: string,
      wasClean: boolean,
    ): Promise<void> {
      completeWebSocketClose(webSocket, code, reason);
      const stored = getStoredConnection(webSocket);
      // Before the hook, which may take long or throw.
      this.#free(stored.app);
      const request = new Request(`https://void.local${route.pattern}`);
      const ctx = this.#context(request, webSocket, stored);
      await withConnectionAuth(stored, () =>
        definition.onClose?.(ctx as never, { code, reason, wasClean }),
      );
    }
  }

  return VoidWebSocketDurableObject;
}

/**
 * Keep a removed Durable Object class deployable without deleting its storage. A platform has its
 * own (`provisioning/durable-objects.ts` in its API), which must treat connections the same way.
 */
export function createTombstoneDurableObject(className: string): WebSocketDurableObjectClass {
  return class VoidTombstoneDurableObject implements WebSocketDurableObjectInstance {
    constructor(
      public readonly state: DurableObjectState,
      public readonly env: Record<string, unknown>,
    ) {
      const sockets = state.getWebSockets(APP_SOCKET_TAG);
      for (const socket of sockets.filter(({ readyState }) => readyState === 1)) {
        socket.close(1012, 'Durable Object class removed');
      }
      if (sockets.length > 0) {
        state.waitUntil(state.storage.deleteAlarm());
      }
    }

    /** The timer of those connections wakes this class, and closing them above is all there is to do. */
    async alarm(): Promise<void> {}

    async fetch(): Promise<Response> {
      return new Response(`${className} has been removed.`, { status: 410 });
    }

    async webSocketMessage(webSocket: WebSocket): Promise<void> {
      webSocket.close(1012, 'Durable Object class removed');
    }

    async webSocketClose(webSocket: WebSocket, code: number, reason: string): Promise<void> {
      completeWebSocketClose(webSocket, code, reason);
    }
  };
}

function getStub(
  env: Record<string, unknown>,
  route: WebSocketRouteMeta,
  params: Record<string, string>,
) {
  const binding = env[route.bindingName] as RoomNamespace | undefined;
  if (!binding) {
    return null;
  }
  const id = binding.idFromName(buildWebSocketInstanceId(route, params));
  return binding.get(id);
}

export async function forwardWebSocketRequest(
  request: Request,
  env: Record<string, unknown>,
  route: WebSocketRouteMeta,
  call: Pick<DeliveredAppCall, 'app' | 'depth'> | null = readAppCallScope()?.incoming ?? null,
): Promise<Response> {
  const params = getRouteParams(request, route);
  if (!params) {
    return new Response('Bad Request: malformed percent-encoding in the URL path.', {
      status: 400,
    });
  }
  const app = call
    ? { name: call.app, project: route.apps?.[call.app] ?? '', depth: call.depth }
    : undefined;
  // Here too, as a rewrite can take a call anywhere after the route gate checked it.
  const refusal = refuse(request, route, app);
  if (refusal) {
    return refusal;
  }
  const stub = getStub(env, route, params);
  if (!stub) {
    return new Response(`Missing Durable Object binding "${route.bindingName}"`, { status: 503 });
  }
  // A busy room runs its old code for some minutes after a deploy. Code from before WebSocket calls
  // would take the app for a visitor and join it to the people there, so the room has to answer first.
  if (app && isWebSocketUpgrade(request) && !(await stub.__voidTakesApps().catch(() => false))) {
    return new Response('This WebSocket is still being deployed. Try again in a minute.', {
      status: 503,
      headers: { 'Retry-After': '60' },
    });
  }
  return stub.fetch(withForwardedHeaders(request, requestSessionCookies.get(request), app ?? null));
}

/**
 * `request` carrying only what the Worker itself tells the room: the session cookie its own lookup
 * set, and the app that is calling.
 */
function withForwardedHeaders(
  request: Request,
  cookie: string | undefined,
  app: CallingApp | null,
): Request {
  if (
    cookie === undefined &&
    !app &&
    !request.headers.has(FORWARDED_SESSION_HEADER) &&
    !request.headers.has(VoidHeader.CallerApp.name)
  ) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete(FORWARDED_SESSION_HEADER);
  headers.delete(VoidHeader.CallerTarget.name);
  headers.delete(VoidHeader.CallerApp.name);
  headers.delete(VoidHeader.CallerDepth.name);
  if (app) {
    const { name, project: target, depth } = app;
    setAppCallHeaders(headers, { target, app: name, depth, person: null });
  }
  if (cookie !== undefined) {
    headers.set(FORWARDED_SESSION_HEADER, cookie);
  }
  return new Request(request, { headers });
}
