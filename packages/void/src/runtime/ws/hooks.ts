/**
 * WebSocket route callbacks shared by the room's Durable Object and `void/testing`.
 * Nothing here imports `cloudflare:workers`, so the test harness can run it in Node.
 */
import type { StandardSchemaV1 } from '../../standard-schema.ts';
import { authContext } from '../auth/index.ts';
import type { AuthState, AuthUser } from '../auth/index.ts';
import type { CloudEnv } from '../handler/index.ts';
import type {
  AnyWebSocketDefinition,
  RoomActionContext,
  RoomContext,
  RoomController,
  SocketContext,
  WebSocketConnection,
  WebSocketInstanceKey,
} from './index.ts';

export type StoredConnection = {
  id: string;
  params: Record<string, string>;
  roomId: string;
  user: AuthUser | null;
  authState?: AuthState | null;
  state?: unknown;
};

export type RoomActionRequest = {
  name: string;
  args: Array<unknown>;
  /** Instance id the caller addressed, so actions see the same `id` clients do. */
  id: string;
  params: Record<string, string>;
};

/** The parts of a server-side WebSocket that callbacks use. */
export type HookSocket = Pick<WebSocket, 'send' | 'close' | 'readyState'> & {
  serializeAttachment?(value: StoredConnection): void;
  deserializeAttachment?(): StoredConnection | undefined;
};

/** The parts of `DurableObjectState` that WebSocket callbacks use. */
export type RoomState = {
  readonly storage: DurableObjectStorage;
  acceptWebSocket(webSocket: HookSocket): void;
  getWebSockets(): Array<HookSocket>;
};

export function buildWebSocketInstanceId(
  route: { params: Array<string>; key?: WebSocketInstanceKey },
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

async function serializeServerEvent(schema: StandardSchemaV1, event: unknown): Promise<string> {
  const result = await schema['~standard'].validate(event);
  if (result.issues) {
    throw new Error(
      `ws: Message validation failed: ${result.issues.map((issue) => issue.message).join('; ')}.`,
    );
  }
  return JSON.stringify(result.value);
}

function parseIncomingMessage(message: string | ArrayBuffer | ArrayBufferView): string {
  if (typeof message === 'string') {
    return message;
  }
  if (message instanceof ArrayBuffer) {
    return new TextDecoder().decode(message);
  }
  return new TextDecoder().decode(
    message.buffer.slice(message.byteOffset, message.byteOffset + message.byteLength),
  );
}

export function withAuthState<T>(
  user: AuthUser | null,
  state: AuthState | null,
  fn: () => Promise<T> | T,
): Promise<T> {
  return Promise.resolve(authContext.run({ user: state?.user ?? user, state }, fn));
}

export function getStoredConnection(webSocket: HookSocket): StoredConnection {
  const stored = webSocket.deserializeAttachment?.();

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

export function completeWebSocketClose(webSocket: HookSocket, code: number, reason: string): void {
  if (webSocket.readyState === 3) {
    return;
  }
  if ([1004, 1005, 1006, 1015].includes(code)) {
    webSocket.close();
  } else {
    webSocket.close(code, reason);
  }
}

export function setStoredConnection(webSocket: HookSocket, data: StoredConnection): void {
  webSocket.serializeAttachment?.(data);
}

function createConnection<ServerEvent>(
  webSocket: HookSocket,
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
  state: RoomState,
  serverSchema: StandardSchemaV1,
): RoomController<ServerEvent> {
  return {
    async broadcast(event, excludeIds = []) {
      const payload = await serializeServerEvent(serverSchema, event);
      for (const socket of state.getWebSockets()) {
        const stored = getStoredConnection(socket);
        if (excludeIds.includes(stored.id)) {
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

export function createHookContext(
  definition: AnyWebSocketDefinition,
  state: RoomState,
  env: Record<string, unknown>,
  request: Request,
  webSocket: HookSocket,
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

/** Run `onBeforeConnect` and `onConnect` for an upgrade. A returned Response rejects it. */
export async function openWebSocket(
  definition: AnyWebSocketDefinition,
  state: RoomState,
  env: Record<string, unknown>,
  request: Request,
  webSocket: HookSocket,
  stored: StoredConnection,
): Promise<Response | undefined> {
  setStoredConnection(webSocket, stored);
  const authState = stored.authState ?? null;

  const beforeConnectCtx = createHookContext(definition, state, env, request, webSocket, stored);
  const decision = await withAuthState(stored.user, authState, () =>
    definition.onBeforeConnect?.(beforeConnectCtx as never),
  );
  if (decision instanceof Response) {
    return decision;
  }

  state.acceptWebSocket(webSocket);

  const connectCtx = createHookContext(definition, state, env, request, webSocket, stored);
  await withAuthState(stored.user, authState, () => definition.onConnect?.(connectCtx as never));
  return undefined;
}

/** Validate a client message and run `onMessage`. Invalid input closes the socket. */
export async function deliverWebSocketMessage(
  definition: AnyWebSocketDefinition,
  state: RoomState,
  env: Record<string, unknown>,
  webSocket: HookSocket,
  message: string | ArrayBuffer | ArrayBufferView,
  request: Request,
): Promise<void> {
  const stored = getStoredConnection(webSocket);
  const raw = parseIncomingMessage(message);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    webSocket.close(1007, 'Invalid JSON');
    return;
  }

  const result = await definition.messages.client['~standard'].validate(parsed);
  if (result.issues) {
    webSocket.close(1007, 'Invalid message');
    return;
  }

  const ctx = createHookContext(definition, state, env, request, webSocket, stored);
  await withAuthState(stored.user, stored.authState ?? null, () =>
    definition.onMessage?.(ctx as never, result.value as never),
  );
}

/** Finish a close and run `onClose`. */
export async function closeWebSocket(
  definition: AnyWebSocketDefinition,
  state: RoomState,
  env: Record<string, unknown>,
  webSocket: HookSocket,
  details: { code: number; reason: string; wasClean: boolean },
  request: Request,
): Promise<void> {
  completeWebSocketClose(webSocket, details.code, details.reason);
  const stored = getStoredConnection(webSocket);
  const ctx = createHookContext(definition, state, env, request, webSocket, stored);
  await withAuthState(stored.user, stored.authState ?? null, () =>
    definition.onClose?.(ctx as never, details),
  );
}

/** Run a named room action, as `getRoom().actions` does over RPC. */
export function runRoomAction(
  definition: AnyWebSocketDefinition,
  state: RoomState,
  env: Record<string, unknown>,
  request: RoomActionRequest,
): unknown {
  const actions = definition.__kind === 'room' ? definition.actions : undefined;
  const action =
    actions && Object.hasOwn(actions, request.name) ? actions[request.name] : undefined;
  if (typeof action !== 'function') {
    throw new Error(`ws: Unknown room action "${request.name}".`);
  }
  const context: RoomActionContext = {
    id: request.id,
    params: request.params,
    env: env as CloudEnv['Bindings'],
    storage: state.storage,
    room: createRoomController<unknown>(state, definition.messages.server),
  };
  const handler = action as (context: RoomActionContext, ...args: Array<unknown>) => unknown;
  return handler(context, ...request.args);
}
