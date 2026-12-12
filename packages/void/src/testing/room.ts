import type { AuthState, AuthUser } from '../runtime/auth/index.ts';
import { withRuntimeEnv } from '../runtime/env/runtime.ts';
import {
  buildWebSocketInstanceId,
  closeWebSocket,
  deliverWebSocketMessage,
  getStoredConnection,
  openWebSocket,
  runRoomAction,
} from '../runtime/ws/hooks.ts';
import type { RoomState, StoredConnection } from '../runtime/ws/hooks.ts';
import type {
  AnyWebSocketDefinition,
  RoomActionContext,
  RoomActions,
} from '../runtime/ws/index.ts';
/**
 * Room driver for `TestEnv.room()`. It runs a room definition's hooks and actions
 * through the same code as the room's Durable Object, with in-memory sockets and storage.
 */
import type { StandardSchemaV1 } from '../standard-schema.ts';

/** A room definition from `defineRoom()`. */
export type TestRoomDefinition = {
  readonly __kind: 'room';
  readonly key?: (context: { params: Record<string, string> }) => string;
  readonly messages: { client: StandardSchemaV1; server: StandardSchemaV1 };
  readonly actions?: RoomActions;
};

type ClientEvent<D> = D extends { messages: { client: infer C extends StandardSchemaV1 } }
  ? StandardSchemaV1.InferInput<C>
  : never;
type ServerEvent<D> = D extends { messages: { server: infer S extends StandardSchemaV1 } }
  ? StandardSchemaV1.InferOutput<S>
  : never;
type ActionsOf<D> = D extends { actions?: infer A } ? NonNullable<A> : never;
type ActionHandle<T> = T extends (context: RoomActionContext, ...args: infer A) => infer R
  ? (...args: A) => Promise<Awaited<R>>
  : never;

export type TestRoomOptions = {
  /** Route parameters, in route order. They decide the room id, as in `getRoom()`. */
  params?: Record<string, string>;
};

export type TestConnectOptions = {
  user?: AuthUser | null;
  session?: AuthState | null;
  /** The upgrade request that `onBeforeConnect` and `onConnect` see. */
  request?: Request;
};

export type TestConnection<D> = {
  readonly id: string;
  /** The value from `connection.setState()`. */
  readonly state: unknown;
  /** Events the room sent to this connection, including broadcasts. */
  readonly received: Array<ServerEvent<D>>;
  /** The Response from `onBeforeConnect`, when it rejected the connection. */
  readonly response: Response | null;
  /** How the room closed this connection, if it did. */
  readonly closed: { code?: number; reason?: string } | null;
  /** Send an event as the client would, through `messages.client` and `onMessage`. */
  send(event: ClientEvent<D>): Promise<void>;
  /** Close from the client side and run `onClose`. */
  close(code?: number, reason?: string): Promise<void>;
};

export type TestRoom<D> = {
  readonly id: string;
  /** In-memory key-value storage, shared by every hook and action of this room. */
  readonly storage: DurableObjectStorage;
  readonly actions: { [K in keyof ActionsOf<D>]: ActionHandle<ActionsOf<D>[K]> };
  connect(options?: TestConnectOptions): Promise<TestConnection<D>>;
};

const PLACEHOLDER_URL = 'https://void.local/';

class TestSocket {
  readyState: 0 | 1 | 2 | 3 = 1;
  readonly received: Array<unknown> = [];
  closed: { code?: number; reason?: string } | null = null;
  #attachment: StoredConnection | undefined;

  send(data: string): void {
    if (this.readyState !== 3) {
      this.received.push(JSON.parse(data));
    }
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.closed = { code, reason };
  }

  serializeAttachment(value: StoredConnection): void {
    this.#attachment = structuredClone(value);
  }

  deserializeAttachment(): StoredConnection | undefined {
    return structuredClone(this.#attachment);
  }
}

function createStorage(): DurableObjectStorage {
  const values = new Map<string, unknown>();
  const sortedKeys = () => [...values.keys()].sort();
  const storage = {
    async get(keys: string | Array<string>) {
      if (Array.isArray(keys)) {
        return new Map(
          keys
            .filter((key) => values.has(key))
            .map((key) => [key, structuredClone(values.get(key))]),
        );
      }
      return structuredClone(values.get(keys));
    },
    async put(keyOrEntries: string | Record<string, unknown>, value?: unknown) {
      const entries = typeof keyOrEntries === 'string' ? { [keyOrEntries]: value } : keyOrEntries;
      for (const [key, entry] of Object.entries(entries)) {
        values.set(key, structuredClone(entry));
      }
    },
    async delete(keys: string | Array<string>) {
      if (Array.isArray(keys)) {
        return keys.filter((key) => values.delete(key)).length;
      }
      return values.delete(keys);
    },
    async deleteAll() {
      values.clear();
    },
    async list(
      options: {
        prefix?: string;
        start?: string;
        end?: string;
        reverse?: boolean;
        limit?: number;
      } = {},
    ) {
      let keys = sortedKeys().filter(
        (key) =>
          (options.prefix === undefined || key.startsWith(options.prefix)) &&
          (options.start === undefined || key >= options.start) &&
          (options.end === undefined || key < options.end),
      );
      if (options.reverse) {
        keys = keys.reverse();
      }
      if (options.limit !== undefined) {
        keys = keys.slice(0, options.limit);
      }
      return new Map(keys.map((key) => [key, structuredClone(values.get(key))]));
    },
  };
  // oxlint-disable-next-line quality/no-chained-type-assertions -- Hooks reach only the key-value methods implemented here.
  return storage as unknown as DurableObjectStorage;
}

/** @internal Used by `TestEnv.room()`. */
export function createTestRoom<D extends TestRoomDefinition>(
  definition: D,
  env: Record<string, unknown>,
  options: TestRoomOptions = {},
): TestRoom<D> {
  const params = options.params ?? {};
  const id = buildWebSocketInstanceId({ params: Object.keys(params), key: definition.key }, params);
  const room: AnyWebSocketDefinition = definition;
  const sockets: Array<TestSocket> = [];
  const state: RoomState = {
    storage: createStorage(),
    acceptWebSocket(socket) {
      if (socket instanceof TestSocket) {
        sockets.push(socket);
      }
    },
    getWebSockets() {
      return sockets.filter((socket) => socket.readyState !== 3);
    },
  };
  const inRoom = <T>(fn: () => Promise<T>) => withRuntimeEnv(env, fn);
  const actions = new Proxy(
    {},
    {
      get(_target, name) {
        if (typeof name !== 'string' || name === 'then') {
          return undefined;
        }
        // Arguments and results cross RPC in the deployed room, so they are copied here too.
        return async (...args: Array<unknown>) =>
          structuredClone(
            await inRoom(() =>
              Promise.resolve(
                runRoomAction(room, state, env, { name, args: structuredClone(args), id, params }),
              ),
            ),
          );
      },
    },
  );

  return {
    id,
    storage: state.storage,
    actions: actions as TestRoom<D>['actions'],
    async connect(connectOptions = {}) {
      const socket = new TestSocket();
      const session = connectOptions.session ?? null;
      const stored: StoredConnection = {
        id: crypto.randomUUID(),
        params,
        roomId: id,
        user: connectOptions.user === undefined ? (session?.user ?? null) : connectOptions.user,
        authState: session,
      };
      const request =
        connectOptions.request ??
        new Request(PLACEHOLDER_URL, { headers: { upgrade: 'websocket' } });
      const response = await inRoom(() => openWebSocket(room, state, env, request, socket, stored));
      if (response) {
        socket.close();
        socket.closed = null;
      }
      return {
        get id() {
          return stored.id;
        },
        get state() {
          return getStoredConnection(socket).state;
        },
        received: socket.received as Array<ServerEvent<D>>,
        response: response ?? null,
        get closed() {
          return socket.closed;
        },
        send: (event) =>
          inRoom(() =>
            deliverWebSocketMessage(
              room,
              state,
              env,
              socket,
              JSON.stringify(event),
              new Request(PLACEHOLDER_URL),
            ),
          ),
        close: (code = 1000, reason = '') =>
          inRoom(() =>
            closeWebSocket(
              room,
              state,
              env,
              socket,
              { code, reason, wasClean: true },
              new Request(PLACEHOLDER_URL),
            ),
          ),
      };
    },
  };
}
