import type { WebSocketRouteMap } from 'void/routes';
import { isResourceName } from '../../shared/resource-name.ts';
import type { StandardSchemaV1 } from '../../standard-schema.ts';
import type { AuthUser } from '../auth/index.ts';
import type { CloudEnv } from '../handler/index.ts';
import { ReconnectPolicy } from '../reconnect.ts';
import { interpolateRouteParams } from '../routing/route-url.ts';
import { HEARTBEAT_PING, HEARTBEAT_PONG } from './heartbeat.ts';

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
  readonly name?: string | undefined;
  /** Optional instance key; preserve existing keys when renaming route parameters. */
  readonly key?: WebSocketInstanceKey | undefined;
  readonly messages: {
    client: ClientSchema;
    server: ServerSchema;
  };
  onBeforeConnect?:
    | ((
        ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>,
      ) => MaybePromise<Response | void>)
    | undefined;
  onConnect?:
    | ((ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>) => MaybePromise<void>)
    | undefined;
  onMessage?:
    | ((
        ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>,
        event: StandardSchemaV1.InferOutput<ClientSchema>,
      ) => MaybePromise<void>)
    | undefined;
  onClose?:
    | ((
        ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>,
        details?: { code: number; reason: string; wasClean: boolean },
      ) => MaybePromise<void>)
    | undefined;
  onRequest?:
    | ((ctx: RoomContext<StandardSchemaV1.InferInput<ServerSchema>>) => MaybePromise<Response>)
    | undefined;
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
  readonly name?: string | undefined;
  /** Optional instance key; preserve existing keys when renaming route parameters. */
  readonly key?: WebSocketInstanceKey | undefined;
  readonly messages: {
    client: ClientSchema;
    server: ServerSchema;
  };
  onBeforeConnect?:
    | ((
        ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>,
      ) => MaybePromise<Response | void>)
    | undefined;
  onConnect?:
    | ((ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>) => MaybePromise<void>)
    | undefined;
  onMessage?:
    | ((
        ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>,
        event: StandardSchemaV1.InferOutput<ClientSchema>,
      ) => MaybePromise<void>)
    | undefined;
  onClose?:
    | ((
        ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>,
        details?: { code: number; reason: string; wasClean: boolean },
      ) => MaybePromise<void>)
    | undefined;
  onRequest?:
    | ((ctx: SocketContext<StandardSchemaV1.InferInput<ServerSchema>>) => MaybePromise<Response>)
    | undefined;
};

export type AnyWebSocketDefinition =
  | RoomDefinition<StandardSchemaV1, StandardSchemaV1, RoomActions>
  | SocketDefinition;

export function defineRoom<
  ClientSchema extends StandardSchemaV1,
  ServerSchema extends StandardSchemaV1,
>(
  definition: RoomHooks<ClientSchema, ServerSchema> & { readonly actions?: undefined },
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
 * the browser's or undici's, satisfies it. `connect()` sets `binaryType` to `'arraybuffer'`,
 * so a binary message arrives as an `ArrayBuffer`.
 */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType?: string | undefined;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: 'message',
    listener: (event: { data: string | ArrayBuffer }) => void,
  ): void;
  addEventListener(
    type: 'close',
    listener: (event: {
      code?: number | undefined;
      reason?: string | undefined;
      wasClean?: boolean | undefined;
    }) => void,
  ): void;
  addEventListener(type: 'open' | 'error', listener: (event: unknown) => void): void;
}

export type ConnectCommonOptions = {
  baseURL?: string | undefined;
  reconnect?: boolean | undefined;
  reconnectDelayMs?: number | undefined;
  maxReconnectAttempts?: number | undefined;
  protocols?: string | Array<string> | undefined;
  /**
   * Creates the socket instead of `new WebSocket(url, protocols)`. Called on every connect
   * and reconnect with the resolved `ws:` or `wss:` URL. Use it where the global WebSocket
   * can't do what you need, such as sending headers from a server runtime. The socket must
   * implement the standard WebSocket API.
   */
  createWebSocket?:
    | ((url: string, protocols?: string | Array<string>) => WebSocketLike)
    | undefined;
  /**
   * Milliseconds the tab stays hidden before the socket is released, or `false` to keep it.
   * A released socket closes with 1000 and the status goes `paused`; sends are buffered, and
   * it reopens as soon as the tab is visible. A drop while hidden also waits for the tab.
   * With `reconnect: false` the socket is never released, since nothing would reopen it.
   * Default `false`.
   */
  releaseHiddenAfter?: number | false | undefined;
  /**
   * Checks that an open socket still reaches the room. `'wake'` pings once when the tab becomes
   * visible or the browser comes back online, the moments a socket may be half-open after a
   * laptop sleeps. A number also pings every that many milliseconds while the tab is visible.
   * A pong missing after 10 seconds counts as a drop. A server that isn't a Void room must answer
   * the raw text `void:ping` with `void:pong`. Default `false`.
   */
  heartbeat?: 'wake' | number | false | undefined;
};

/**
 * Where a socket stands. `retryAt` is when it reconnects, in epoch milliseconds, and `close` is
 * the drop it's recovering from. `closed` means the app called `close()`, or
 * `maxReconnectAttempts` ran out.
 */
export type VoidSocketStatus =
  | { state: 'connecting' }
  | { state: 'open' }
  | { state: 'retrying'; retryAt: number; close: VoidSocketCloseEvent }
  | { state: 'paused' }
  | { state: 'closed' };

type ConnectOptions<P extends keyof WebSocketRouteMap> = ConnectCommonOptions &
  (HasParams<P> extends true ? { params: ParamsOf<P> } : { params?: undefined });

type ListenerSets<Event> = { [K in keyof ListenerMap<Event>]: Set<ListenerMap<Event>[K]> };

type ListenerMap<ServerEvent> = {
  message: (event: ServerEvent) => void;
  open: () => void;
  close: (event: VoidSocketCloseEvent) => void;
  error: (error: unknown) => void;
  status: (status: VoidSocketStatus) => void;
};

const PONG_TIMEOUT_MS = 10_000;

export class VoidSocket<P extends keyof WebSocketRouteMap & string> {
  private socket: WebSocketLike | null = null;
  private readonly listeners: ListenerSets<ServerEventOf<P>> = {
    message: new Set(),
    open: new Set(),
    close: new Set(),
    error: new Set(),
    status: new Set(),
  };
  private readonly buffer: Array<ClientEventOf<P>> = [];
  private readonly policy: ReconnectPolicy;
  /** The first socket's errors reach the caller of `connect()`; later ones go to `error` listeners. */
  private opening = true;
  private current: VoidSocketStatus = { state: 'connecting' };
  /** The drop the socket is recovering from, for `retrying`. */
  private lastClose: VoidSocketCloseEvent = {};
  private readonly heartbeat: 'wake' | number | false;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly url: string,
    private readonly options: ConnectCommonOptions,
  ) {
    const { releaseHiddenAfter = false } = options;
    if (
      releaseHiddenAfter !== false &&
      (!Number.isFinite(releaseHiddenAfter) || releaseHiddenAfter < 0)
    ) {
      throw new Error('ws: releaseHiddenAfter must be a non-negative finite number or false.');
    }
    const { heartbeat = false } = options;
    if (typeof heartbeat === 'number' && (!Number.isFinite(heartbeat) || heartbeat <= 0)) {
      throw new Error('ws: heartbeat must be a positive finite number, "wake" or false.');
    }
    this.heartbeat = heartbeat;
    this.policy = new ReconnectPolicy({
      delay: options.reconnectDelayMs ?? 1000,
      maxAttempts: options.reconnect === false ? 0 : options.maxReconnectAttempts,
      releaseHiddenAfter,
      open: () => this.open(),
      release: () => this.drop({ code: 1000, reason: 'tab hidden', wasClean: true }, true),
      onChange: () => this.update(),
      onWake: () => this.ping(),
    });
    this.policy.start();
    this.opening = false;
  }

  /** Where the socket stands now. A `status` listener hears every change after this. */
  get status(): VoidSocketStatus {
    return this.current;
  }

  private emit<K extends keyof ListenerMap<ServerEventOf<P>>>(
    type: K,
    value: Parameters<ListenerMap<ServerEventOf<P>>[K]>[0],
  ): void {
    for (const listener of this.listeners[type]) {
      // A previous listener may have closed the socket and already reported the new status.
      if (type === 'status' && value !== this.current) {
        break;
      }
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
      const failure = error instanceof Error ? error : new Error(String(error));
      // No socket opened, so `retrying` reports this failure as an abnormal close.
      this.lastClose = { code: 1006, reason: failure.message, wasClean: false };
      this.emit('error', error);
      this.policy.lost(failure);
      return;
    }
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    // A socket this client let go of, after a release or a missed pong, reports nothing.
    const current =
      <Event>(listener: (event: Event) => void) =>
      (event: Event) => {
        if (this.socket === socket) {
          listener(event);
        }
      };
    socket.addEventListener(
      'open',
      current(() => {
        // Flush first: a status or open listener that sends or closes comes after what was queued.
        const queued = this.buffer.splice(0);
        for (const item of queued) {
          socket.send(encodeClientEvent(item));
        }
        this.policy.healthy();
        this.policy.opened();
        if (this.policy.state === 'open') {
          this.emit('open', undefined);
        }
      }),
    );

    socket.addEventListener(
      'message',
      current((event: { data: string | ArrayBuffer }) => {
        if (typeof event.data !== 'string') {
          this.emit('message', new Uint8Array(event.data) as ServerEventOf<P>);
          return;
        }
        if (event.data === HEARTBEAT_PONG) {
          this.clearPong();
          this.schedulePing();
          return;
        }
        try {
          this.emit('message', JSON.parse(event.data) as ServerEventOf<P>);
        } catch (error) {
          this.emit('error', error);
        }
      }),
    );

    socket.addEventListener(
      'error',
      current((error: unknown) => {
        this.emit('error', error);
      }),
    );

    socket.addEventListener(
      'close',
      current((event: { code?: number; reason?: string; wasClean?: boolean }) => {
        this.clearHeartbeat();
        const close = { code: event.code, reason: event.reason, wasClean: event.wasClean };
        this.lastClose = close;
        // A close listener that calls close() stops the reconnect, as for a revoked session.
        this.emit('close', close);
        this.policy.lost(new Error(`ws: connection closed (${event.code ?? 'no code'}).`));
      }),
    );
  }

  /**
   * Lets go of the socket without waiting for its `close` event, which a half-open socket may
   * not fire for minutes, and reports `close` itself. `sendCode` closes the socket with that
   * code, for a room that can still hear it.
   */
  private drop(close: VoidSocketCloseEvent, sendCode = false): void {
    const socket = this.socket;
    this.socket = null;
    this.clearHeartbeat();
    if (sendCode) {
      socket?.close(close.code, close.reason);
    } else {
      socket?.close();
    }
    this.lastClose = close;
    this.emit('close', close);
  }

  /** Sends a ping unless one is waiting for its pong. */
  private ping(): void {
    if (this.heartbeat === false || this.pongTimer !== null) {
      return;
    }
    if (this.socket?.readyState !== 1) {
      return;
    }
    this.clearPingTimer();
    this.socket.send(HEARTBEAT_PING);
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      // The room's runtime always answers, so the socket no longer reaches it.
      this.drop({ code: 1006, reason: 'heartbeat timeout', wasClean: false });
      this.policy.lost(new Error('ws: heartbeat timeout.'));
    }, PONG_TIMEOUT_MS);
  }

  /** With a heartbeat interval, pings again after it while the socket is open and the tab visible. */
  private schedulePing(): void {
    const { heartbeat } = this;
    if (
      typeof heartbeat !== 'number' ||
      this.pingTimer !== null ||
      this.pongTimer !== null ||
      this.policy.state !== 'open' ||
      this.policy.hidden
    ) {
      return;
    }
    this.pingTimer = setTimeout(() => {
      this.pingTimer = null;
      this.ping();
    }, heartbeat);
  }

  private clearPingTimer(): void {
    if (this.pingTimer !== null) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearPong(): void {
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private clearHeartbeat(): void {
    this.clearPingTimer();
    this.clearPong();
  }

  /** Follows the reconnect policy: the status, and the heartbeat interval while it's open and visible. */
  private update(): void {
    const { state, retry } = this.policy;
    if (state === 'open' && !this.policy.hidden) {
      this.schedulePing();
    } else {
      this.clearPingTimer();
    }
    let next: VoidSocketStatus;
    if (state === 'retrying' && retry) {
      next = { state, retryAt: retry.at, close: this.lastClose };
    } else {
      next = { state } as VoidSocketStatus;
    }
    if (sameStatus(this.current, next)) {
      return;
    }
    this.current = next;
    this.emit('status', next);
  }

  send(event: ClientEventOf<P>): void {
    if (this.socket?.readyState === 1) {
      this.socket.send(encodeClientEvent(event));
      return;
    }
    this.buffer.push(event);
  }

  close(code?: number, reason?: string): void {
    this.clearHeartbeat();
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

/** Bytes go out as a binary frame, for a room whose client schema accepts `Uint8Array`; anything else as JSON text. */
function encodeClientEvent(event: unknown): string | Uint8Array {
  return event instanceof Uint8Array ? event : JSON.stringify(event);
}

function sameStatus(current: VoidSocketStatus, next: VoidSocketStatus): boolean {
  if (current.state !== next.state) {
    return false;
  }
  if (current.state === 'retrying' && next.state === 'retrying') {
    return current.retryAt === next.retryAt;
  }
  return true;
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
