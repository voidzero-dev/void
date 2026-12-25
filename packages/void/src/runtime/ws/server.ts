import { VoidHeader } from '@void/edge';
import { isWebSocketUpgrade, readAppCallHeaders, setAppCallHeaders } from '@void/edge/app-call';
import { DurableObject as CloudflareDurableObject } from 'cloudflare:workers';
import type { StandardSchemaV1 } from '../../standard-schema.ts';
import { readAppCallScope, recordAppCallScope } from '../app-call/state.ts';
import type { VoidAuthEnv, VoidAuthRuntimeOptions } from '../auth/better-auth-shared.ts';
import type { AuthState, AuthUser } from '../auth/index.ts';
import { FORWARDED_SESSION_HEADER, requestSessionCookies } from '../auth/response.ts';
import { withAuthState } from '../auth/state.ts';
import { withRuntimeEnv } from '../env/runtime.ts';
import type { CloudEnv } from '../handler/index.ts';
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
};

/** `project` is what this app's `callers` gave the name when the connection opened. */
type ConnectedApp = { name: string; project: string; depth: number };

/** Whether this code still lets the app that opened a connection use the route. */
function isAppGranted(route: WebSocketRouteMeta, app: ConnectedApp | undefined): boolean {
  return (
    app !== undefined &&
    Object.hasOwn(route.apps ?? {}, app.name) &&
    route.apps?.[app.name] === app.project
  );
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

function createConnection<ServerEvent>(
  webSocket: WebSocket,
  serverSchema: StandardSchemaV1,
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
      webSocket.close(code, reason);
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
): RoomController<ServerEvent> {
  return {
    async broadcast(event, excludeIds = []) {
      const payload = await serializeServerEvent(serverSchema, event);
      for (const socket of state.getWebSockets()) {
        // workerd keeps a closing socket in getWebSockets() (the one in onClose, or one this
        // room just closed), and send() throws on it. It has left the room, so skip it.
        if (socket.readyState !== 1 || excludeIds.includes(getStoredConnection(socket).id)) {
          continue;
        }
        socket.send(payload);
      }
    },
    getConnections() {
      return state
        .getWebSockets()
        .map((socket) => createConnection<ServerEvent>(socket, serverSchema));
    },
    getConnection(id) {
      const socket = state.getWebSockets().find((item) => getStoredConnection(item).id === id);
      return socket ? createConnection<ServerEvent>(socket, serverSchema) : undefined;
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
  const connection = createConnection<unknown>(webSocket, serverSchema);
  return definition.__kind === 'room'
    ? { ...base, room: createRoomController<unknown>(state, serverSchema), connection }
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
  const instanceRoute = { ...route, key: definition.key };

  class VoidWebSocketDurableObject
    extends CloudflareDurableObject<Record<string, unknown>>
    implements WebSocketDurableObjectInstance
  {
    readonly state: DurableObjectState;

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
            room: createRoomController<unknown>(this.state, definition.messages.server),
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
      return createHookContext(definition, this.state, this.env, request, webSocket, stored);
    }

    async #handleFetch(request: Request): Promise<Response> {
      // forwardWebSocketRequest has already turned away a malformed path.
      const params = getRouteParams(request, route) ?? {};
      const roomId = buildWebSocketInstanceId(instanceRoute, params);
      // Only forwardWebSocketRequest sets this header, after stripping any copy a client sent.
      // Hooks see the request as the client sent it.
      const forwarded = request.headers.get(FORWARDED_SESSION_HEADER);
      const call = readAppCallHeaders(request.headers);
      const app = call ? { name: call.app, project: call.target, depth: call.depth } : undefined;
      request = withForwardedHeaders(request, undefined, null);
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
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];
        const stored: StoredConnection = {
          id: crypto.randomUUID(),
          params,
          roomId,
          user,
          authState,
          ...(app && { app }),
        };
        setStoredConnection(server, stored);

        const beforeConnectCtx = this.#context(request, server, stored);
        const decision = await withConnectionAuth(stored, () =>
          definition.onBeforeConnect?.(beforeConnectCtx as never),
        );
        if (decision instanceof Response) {
          return decision;
        }

        this.state.acceptWebSocket(server);

        const connectCtx = this.#context(request, server, stored);
        await withConnectionAuth(stored, () => definition.onConnect?.(connectCtx as never));

        return new Response(null, { status: 101, webSocket: client });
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
      let parsed: unknown;
      if (typeof message === 'string') {
        try {
          parsed = JSON.parse(message);
        } catch {
          webSocket.close(1007, 'Invalid JSON');
          return;
        }
      } else {
        parsed = frameBytes(message);
      }

      const result = await definition.messages.client['~standard'].validate(parsed);
      if (result.issues) {
        webSocket.close(1007, 'Invalid message');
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
      const request = new Request(`https://void.local${route.pattern}`);
      const ctx = this.#context(request, webSocket, stored);
      await withConnectionAuth(stored, () =>
        definition.onClose?.(ctx as never, { code, reason, wasClean }),
      );
    }
  }

  return VoidWebSocketDurableObject;
}

/** Keep a removed Durable Object class deployable without deleting its storage. */
export function createTombstoneDurableObject(className: string): WebSocketDurableObjectClass {
  return class VoidTombstoneDurableObject implements WebSocketDurableObjectInstance {
    constructor(
      public readonly state: DurableObjectState,
      public readonly env: Record<string, unknown>,
    ) {}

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
  const binding = env[route.bindingName] as DurableObjectNamespace | undefined;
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
): Promise<Response> {
  const params = getRouteParams(request, route);
  if (!params) {
    return new Response('Bad Request: malformed percent-encoding in the URL path.', {
      status: 400,
    });
  }
  const { app: name, depth = 0 } = readAppCallScope()?.incoming ?? {};
  const app = name === undefined ? undefined : { name, project: route.apps?.[name] ?? '', depth };
  // A route with `allowApps` takes the apps it lists and nobody else: anyone who can sign in could
  // otherwise pose as one of them. The route gate already refused an app no `allowApps` lists.
  if (route.apps && isWebSocketUpgrade(request) && !isAppGranted(route, app)) {
    return new Response('Only an app that allowApps lists can open this WebSocket.', {
      status: 403,
    });
  }
  const stub = getStub(env, route, params);
  if (!stub) {
    return new Response(`Missing Durable Object binding "${route.bindingName}"`, { status: 503 });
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
  app: ConnectedApp | null,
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
