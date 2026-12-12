import { DurableObject as CloudflareDurableObject } from 'cloudflare:workers';
import type { VoidAuthEnv, VoidAuthRuntimeOptions } from '../auth/better-auth-shared.ts';
import type { AuthState } from '../auth/index.ts';
import { withRuntimeEnv } from '../env/runtime.ts';
import {
  buildWebSocketInstanceId,
  closeWebSocket,
  completeWebSocketClose,
  createHookContext,
  deliverWebSocketMessage,
  openWebSocket,
  runRoomAction,
  withAuthState,
} from './hooks.ts';
import type { RoomActionRequest, StoredConnection } from './hooks.ts';
import type { AnyWebSocketDefinition, WebSocketInstanceKey } from './index.ts';

export { buildWebSocketInstanceId };

export type WebSocketRouteMeta = {
  name?: string;
  key?: WebSocketInstanceKey;
  pattern: string;
  params: Array<string>;
  className: string;
  bindingName: string;
  /** `room` routes accept `getRoom()` actions; `socket` routes do not. */
  mode?: 'room' | 'socket';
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

export type WebSocketDurableObjectClass = {
  new (state: DurableObjectState, env: Record<string, unknown>): WebSocketDurableObjectInstance;
};

type ResolveVoidAuthState = (
  request: Request,
  env: VoidAuthEnv,
  runtime: VoidAuthRuntimeOptions,
) => Promise<AuthState | null>;

type RoomRouteMatch = { matched: boolean; params: Record<string, string> };

function matchRoute(pattern: string, pathname: string): RoomRouteMatch {
  const patternSegments = pattern.split('/').filter(Boolean);
  const pathSegments = pathname.split('/').filter(Boolean);
  const params: Record<string, string> = {};

  let i = 0;
  for (; i < patternSegments.length; i++) {
    const patternSegment = patternSegments[i];
    const pathSegment = pathSegments[i];

    if (patternSegment === '*') {
      return { matched: true, params };
    }

    if (patternSegment.endsWith('{.+}') && patternSegment.startsWith(':')) {
      params[patternSegment.slice(1, -4)] = decodeURIComponent(pathSegments.slice(i).join('/'));
      return { matched: true, params };
    }

    if (pathSegment === null || pathSegment === undefined) {
      return { matched: false, params: {} };
    }

    if (patternSegment.startsWith(':')) {
      params[patternSegment.slice(1)] = decodeURIComponent(pathSegment);
      continue;
    }

    if (patternSegment !== pathSegment) {
      return { matched: false, params: {} };
    }
  }

  if (i !== pathSegments.length) {
    return { matched: false, params: {} };
  }

  return { matched: true, params };
}

function getRouteMatch(request: Request, route: WebSocketRouteMeta): Record<string, string> | null {
  const { pathname } = new URL(request.url);
  const match = matchRoute(route.pattern, pathname);
  return match.matched ? match.params : null;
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
    }

    fetch(request: Request): Promise<Response> {
      return withRuntimeEnv(this.env, () => this.#handleFetch(request));
    }

    async __voidRoomAction(request: RoomActionRequest): Promise<unknown> {
      return withRuntimeEnv(this.env, () =>
        runRoomAction(definition, this.state, this.env, request),
      );
    }

    async #handleFetch(request: Request): Promise<Response> {
      const params = getRouteMatch(request, route) ?? {};
      const roomId = buildWebSocketInstanceId(instanceRoute, params);
      const authState =
        authRuntime && resolveAuthState
          ? await resolveAuthState(request, this.env, authRuntime)
          : null;
      const user = authState?.user ?? null;
      const stored: StoredConnection = {
        id: crypto.randomUUID(),
        params,
        roomId,
        user,
        authState,
      };
      const upgrade = request.headers.get('upgrade');

      if (upgrade?.toLowerCase() === 'websocket') {
        const pair = new WebSocketPair();
        const rejected = await openWebSocket(
          definition,
          this.state,
          this.env,
          request,
          pair[1],
          stored,
        );
        return rejected ?? new Response(null, { status: 101, webSocket: pair[0] });
      }

      const onRequest = definition.onRequest;
      if (!onRequest) {
        return new Response('Upgrade Required', { status: 426 });
      }

      const ctx = createHookContext(
        definition,
        this.state,
        this.env,
        request,
        new WebSocketPair()[1],
        stored,
      );
      return withAuthState(user, authState, () => onRequest.call(definition, ctx as never));
    }

    webSocketMessage(
      webSocket: WebSocket,
      message: string | ArrayBuffer | ArrayBufferView,
    ): Promise<void> {
      return withRuntimeEnv(this.env, () =>
        deliverWebSocketMessage(
          definition,
          this.state,
          this.env,
          webSocket,
          message,
          new Request(`https://void.local${route.pattern}`),
        ),
      );
    }

    webSocketClose(
      webSocket: WebSocket,
      code: number,
      reason: string,
      wasClean: boolean,
    ): Promise<void> {
      return withRuntimeEnv(this.env, () =>
        closeWebSocket(
          definition,
          this.state,
          this.env,
          webSocket,
          { code, reason, wasClean },
          new Request(`https://void.local${route.pattern}`),
        ),
      );
    }
  }

  return VoidWebSocketDurableObject;
}

/** Keep a removed WebSocket Durable Object class deployable without deleting its storage. */
export function createWebSocketTombstoneDurableObject(
  className: string,
): WebSocketDurableObjectClass {
  return class VoidWebSocketTombstoneDurableObject implements WebSocketDurableObjectInstance {
    constructor(
      public readonly state: DurableObjectState,
      public readonly env: Record<string, unknown>,
    ) {}

    async fetch(): Promise<Response> {
      return new Response(`WebSocket route ${className} has been removed.`, { status: 410 });
    }

    async webSocketMessage(webSocket: WebSocket): Promise<void> {
      webSocket.close(1012, 'WebSocket route removed');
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
  const params = getRouteMatch(request, route) ?? {};
  const stub = getStub(env, route, params);
  if (!stub) {
    return new Response(`Missing Durable Object binding "${route.bindingName}"`, { status: 503 });
  }
  return stub.fetch(request);
}
