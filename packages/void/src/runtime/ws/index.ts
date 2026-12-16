import type { WebSocketRouteMap } from 'void/routes';
import { isResourceName } from '../../shared/resource-name.ts';
import type { StandardSchemaV1 } from '../../standard-schema.ts';
import type { AuthUser } from '../auth/index.ts';
import type { CloudEnv } from '../handler/index.ts';
import { ReconnectPolicy } from '../reconnect.ts';
import { interpolateRouteParams } from '../routing/route-url.ts';

type MaybePromise<T> = T | Promise<T>;
type ParamsRecord = Record<string, string>;

export type WebSocketInstanceKey = (context: { params: ParamsRecord }) => string;

type WsEntry<P extends keyof WebSocketRouteMap> = WebSocketRouteMap[P];
type ParamsOf<P extends keyof WebSocketRouteMap> =
  WsEntry<P> extends { params: infer T } ? T : Record<string, never>;
/**
 * The params of WebSocket route pattern `P`, such as `{ host: string }` for `/hosts/[host]`.
 * Hook and action contexts type `ctx.params` loosely; cast it to read the route's params.
 */
export type WebSocketParams<P extends keyof WebSocketRouteMap> = ParamsOf<P>;
type ClientEventOf<P extends keyof WebSocketRouteMap> =
  WsEntry<P> extends { client: infer T } ? T : never;
type ServerEventOf<P extends keyof WebSocketRouteMap> =
  WsEntry<P> extends { server: infer T } ? T : never;
type HasParams<P extends keyof WebSocketRouteMap> =
  ParamsOf<P> extends Record<string, never>
    ? false
    : [keyof ParamsOf<P>] extends [never]
      ? false
      : true;

export type WebSocketConnection<ServerEvent = unknown> = {
  readonly id: string;
  readonly state: unknown;
  send(event: ServerEvent): Promise<void>;
  close(code?: number, reason?: string): void;
  setState(data: unknown): void;
};

export type RoomController<ServerEvent = unknown> = {
  broadcast(event: ServerEvent, excludeIds?: Array<string>): Promise<void>;
  getConnections(): Iterable<WebSocketConnection<ServerEvent>>;
  getConnection(id: string): WebSocketConnection<ServerEvent> | undefined;
};

export type WebSocketBaseContext = {
  readonly id: string;
  readonly params: ParamsRecord;
  readonly user: AuthUser | null;
  /**
   * The HTTP request in `onBeforeConnect`, `onConnect` and `onRequest`. In `onMessage` and
   * `onClose` the connection can resume after hibernation, so this is a placeholder without
   * headers, cookies or query. Use `params`, `user` or the connection `state` there.
   */
  readonly request: Request;
  readonly env: CloudEnv['Bindings'];
  readonly storage: DurableObjectStorage;
};

export type RoomContext<ServerEvent = unknown> = WebSocketBaseContext & {
  readonly room: RoomController<ServerEvent>;
  readonly connection: WebSocketConnection<ServerEvent>;
};

/**
 * Context for a room action. An action runs for other server code, so it has no
 * request or user; `id` and `params` describe the addressed room instance.
 */
export type RoomActionContext = {
  /** Same instance id a connected client reads as `ctx.id`. */
  readonly id: string;
  readonly params: ParamsRecord;
  readonly env: CloudEnv['Bindings'];
  readonly storage: DurableObjectStorage;
  readonly room: RoomController<unknown>;
};

/**
 * Named server-side room actions. `Array<never>` accepts every annotated parameter
 * list, so each action keeps the parameters and return type its author declares.
 * Server events are validated at runtime, but an action's `ctx.room` is not typed
 * against `messages.server`.
 */
export type RoomActions = Record<
  string,
  (context: RoomActionContext, ...args: Array<never>) => unknown
>;

export type SocketContext<ServerEvent = unknown> = WebSocketBaseContext & {
  readonly socket: WebSocketConnection<ServerEvent>;
};

type RoomHooks<ClientSchema extends StandardSchemaV1, ServerSchema extends StandardSchemaV1> = {
  /** Optional persistent resource name. Pin the name reported by `void info` before moving this route. */
  readonly name?: string;
  /** Optional instance key; preserve existing keys when renaming route parameters. */
  readonly key?: WebSocketInstanceKey;
  readonly messages: {
    client: ClientSchema;
    server: ServerSchema;
  };
  onBeforeConnect?: (
    ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>,
  ) => MaybePromise<Response | void>;
  onConnect?: (ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>) => MaybePromise<void>;
  onMessage?: (
    ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>,
    event: StandardSchemaV1.InferOutput<ClientSchema>,
  ) => MaybePromise<void>;
  onClose?: (
    ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>,
    details?: { code: number; reason: string; wasClean: boolean },
  ) => MaybePromise<void>;
  onRequest?: (
    ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>,
  ) => MaybePromise<Response>;
};

/** Room definition with actions. Required here so `defineRoom()` can type action parameters. */
export interface RoomDefinitionInput<
  ClientSchema extends StandardSchemaV1,
  ServerSchema extends StandardSchemaV1,
  Actions extends RoomActions,
> extends RoomHooks<ClientSchema, ServerSchema> {
  readonly actions: Actions;
}

export interface RoomDefinition<
  ClientSchema extends StandardSchemaV1 = StandardSchemaV1,
  ServerSchema extends StandardSchemaV1 = StandardSchemaV1,
  Actions extends RoomActions = Record<never, never>,
> extends RoomHooks<ClientSchema, ServerSchema> {
  readonly __kind: 'room';
  readonly actions?: Actions;
}

export type SocketDefinition<
  ClientSchema extends StandardSchemaV1 = StandardSchemaV1,
  ServerSchema extends StandardSchemaV1 = StandardSchemaV1,
> = {
  readonly __kind: 'socket';
  /** Optional persistent resource name. Pin the name reported by `void info` before moving this route. */
  readonly name?: string;
  /** Optional instance key; preserve existing keys when renaming route parameters. */
  readonly key?: WebSocketInstanceKey;
  readonly messages: {
    client: ClientSchema;
    server: ServerSchema;
  };
  onBeforeConnect?: (
    ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>,
  ) => MaybePromise<Response | void>;
  onConnect?: (ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>) => MaybePromise<void>;
  onMessage?: (
    ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>,
    event: StandardSchemaV1.InferOutput<ClientSchema>,
  ) => MaybePromise<void>;
  onClose?: (
    ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>,
    details?: { code: number; reason: string; wasClean: boolean },
  ) => MaybePromise<void>;
  onRequest?: (
    ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>,
  ) => MaybePromise<Response>;
};

export type AnyWebSocketDefinition =
  | RoomDefinition<StandardSchemaV1, StandardSchemaV1, RoomActions>
  | SocketDefinition;

export function defineRoom<
  ClientSchema extends StandardSchemaV1,
  ServerSchema extends StandardSchemaV1,
>(
  definition: RoomHooks<ClientSchema, ServerSchema> & { readonly actions?: never },
): RoomDefinition<ClientSchema, ServerSchema>;
export function defineRoom<
  ClientSchema extends StandardSchemaV1,
  ServerSchema extends StandardSchemaV1,
  const Actions extends RoomActions,
>(
  definition: RoomDefinitionInput<ClientSchema, ServerSchema, Actions>,
): RoomDefinition<ClientSchema, ServerSchema, Actions>;
export function defineRoom(
  definition:
    | (RoomHooks<StandardSchemaV1, StandardSchemaV1> & { readonly actions?: never })
    | RoomDefinitionInput<StandardSchemaV1, StandardSchemaV1, RoomActions>,
): RoomDefinition<StandardSchemaV1, StandardSchemaV1, RoomActions> {
  assertResourceName(definition.name);
  return { ...definition, __kind: 'room' };
}

export function defineWebSocket<
  ClientSchema extends StandardSchemaV1,
  ServerSchema extends StandardSchemaV1,
>(
  definition: Omit<SocketDefinition<ClientSchema, ServerSchema>, '__kind'>,
): SocketDefinition<ClientSchema, ServerSchema> {
  assertResourceName(definition.name);
  return { ...definition, __kind: 'socket' };
}

function assertResourceName(name: string | undefined): void {
  if (name !== undefined && !isResourceName(name)) {
    throw new Error('ws: name must contain a word starting with a letter.');
  }
}

export type VoidSocketCloseEvent = {
  code?: number;
  reason?: string;
  wasClean?: boolean;
};

/**
 * The WebSocket members `connect()` uses. Any standard WebSocket implementation, such as
 * the browser's or undici's, satisfies it.
 */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { data: string }) => void): void;
  addEventListener(
    type: 'close',
    listener: (event: { code?: number; reason?: string; wasClean?: boolean }) => void,
  ): void;
  addEventListener(type: 'open' | 'error', listener: (event: unknown) => void): void;
}

export type ConnectCommonOptions = {
  baseURL?: string;
  reconnect?: boolean;
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  protocols?: string | Array<string>;
  /**
   * Creates the socket instead of `new WebSocket(url, protocols)`. Called on every connect
   * and reconnect with the resolved `ws:` or `wss:` URL. Use it where the global WebSocket
   * can't do what you need, such as sending headers from a server runtime. The socket must
   * implement the standard WebSocket API.
   */
  createWebSocket?: (url: string, protocols?: string | Array<string>) => WebSocketLike;
};

type ConnectOptions<P extends keyof WebSocketRouteMap> = ConnectCommonOptions &
  (HasParams<P> extends true ? { params: ParamsOf<P> } : { params?: never });

type ListenerSets<Event> = { [K in keyof ListenerMap<Event>]: Set<ListenerMap<Event>[K]> };

type ListenerMap<ServerEvent> = {
  message: (event: ServerEvent) => void;
  open: () => void;
  close: (event: VoidSocketCloseEvent) => void;
  error: (error: unknown) => void;
};

/**
 * Close codes 4000 to 4999 belong to the app. A room that closes with one is refusing the
 * connection, such as a revoked session, so reconnecting would only be refused again.
 */
function isRefusal(code: number | undefined): boolean {
  return code !== undefined && code >= 4000 && code <= 4999;
}

export class VoidSocket<P extends keyof WebSocketRouteMap & string> {
  private socket: WebSocketLike | null = null;
  private readonly listeners: ListenerSets<ServerEventOf<P>> = {
    message: new Set(),
    open: new Set(),
    close: new Set(),
    error: new Set(),
  };
  private readonly buffer: Array<ClientEventOf<P>> = [];
  private readonly policy: ReconnectPolicy;
  /** The first socket's errors reach the caller of `connect()`; later ones go to `error` listeners. */
  private opening = true;

  constructor(
    private readonly url: string,
    private readonly options: ConnectCommonOptions,
  ) {
    this.policy = new ReconnectPolicy({
      delay: options.reconnectDelayMs ?? 1000,
      maxAttempts: options.reconnect === false ? 0 : options.maxReconnectAttempts,
      // A hidden tab keeps its socket, and reconnects at once when it's visible again.
      releaseHiddenAfter: false,
      open: () => this.open(),
      release: () => {},
      onChange: () => {},
    });
    this.policy.start();
    this.opening = false;
  }

  private emit<K extends keyof ListenerMap<ServerEventOf<P>>>(
    type: K,
    value: Parameters<ListenerMap<ServerEventOf<P>>[K]>[0],
  ): void {
    for (const listener of this.listeners[type]) {
      listener(value as never);
    }
  }

  private createSocket(): WebSocketLike {
    const { createWebSocket, protocols } = this.options;
    if (createWebSocket) {
      return createWebSocket(this.url, protocols);
    }
    const WebSocketCtor = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    if (!WebSocketCtor) {
      throw new Error('ws: WebSocket is not available in this runtime.');
    }
    return new WebSocketCtor(this.url, protocols);
  }

  private open(): void {
    let socket: WebSocketLike;
    try {
      socket = this.createSocket();
    } catch (error) {
      if (this.opening) {
        throw error;
      }
      this.emit('error', error);
      this.policy.lost(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.socket = socket;
    socket.addEventListener('open', () => {
      this.policy.healthy();
      this.policy.opened();
      const queued = this.buffer.splice(0);
      for (const item of queued) {
        socket.send(JSON.stringify(item));
      }
      this.emit('open', undefined);
    });

    socket.addEventListener('message', (event: { data: string }) => {
      try {
        this.emit('message', JSON.parse(event.data) as ServerEventOf<P>);
      } catch (error) {
        this.emit('error', error);
      }
    });

    socket.addEventListener('error', (error) => {
      this.emit('error', error);
    });

    socket.addEventListener(
      'close',
      (event: { code?: number; reason?: string; wasClean?: boolean }) => {
        this.emit('close', {
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean,
        });
        if (this.socket !== socket) {
          return;
        }
        if (isRefusal(event.code)) {
          this.policy.stop();
        } else {
          this.policy.lost(new Error(`ws: connection closed (${event.code ?? 'no code'}).`));
        }
      },
    );
  }

  send(event: ClientEventOf<P>): void {
    if (this.socket?.readyState === 1) {
      this.socket.send(JSON.stringify(event));
      return;
    }
    this.buffer.push(event);
  }

  close(code?: number, reason?: string): void {
    this.policy.stop();
    this.socket?.close(code, reason);
  }

  on<K extends keyof ListenerMap<ServerEventOf<P>>>(
    type: K,
    handler: ListenerMap<ServerEventOf<P>>[K],
  ): () => void {
    this.listeners[type].add(handler as never);
    return () => {
      this.listeners[type].delete(handler as never);
    };
  }
}

function resolveBaseUrl(baseURL?: string): URL {
  if (baseURL) {
    return new URL(baseURL);
  }
  const location = (globalThis as { location?: { href: string } }).location;
  if (!location) {
    throw new Error('ws: connect() requires a browser-like runtime or an explicit "baseURL".');
  }
  return new URL(location.href);
}

export function connect<P extends keyof WebSocketRouteMap & string>(
  path: HasParams<P> extends false ? P : never,
): VoidSocket<P>;
export function connect<P extends keyof WebSocketRouteMap & string>(
  path: P,
  options: ConnectOptions<P>,
): VoidSocket<P>;
export function connect(
  path: string,
  options: ConnectCommonOptions & { params?: Record<string, string> } = {},
) {
  const base = resolveBaseUrl(options.baseURL);
  const resolvedPath = interpolateRouteParams(path, options.params);
  const url = new URL(resolvedPath, base);
  url.protocol = url.protocol === 'https:' || url.protocol === 'wss:' ? 'wss:' : 'ws:';
  return new VoidSocket(url.toString(), options);
}
