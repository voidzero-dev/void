import type { HTTPException } from 'hono/http-exception';
import type { AppName } from '../../app-names.ts';
import { readAppCallScope } from '../app-call/state.ts';
import { getUser } from '../auth/index.ts';
import type { AuthUser } from '../auth/index.ts';
import { getRawRuntimeEnv } from '../env/raw.ts';
import type { CloudContext, CloudEnv } from '../handler/index.ts';
import {
  LIVE_TOPIC_MAX_PARTS,
  LIVE_TOPIC_PART_SIZE,
  connectionInstanceName,
  internalUrl,
  topicDigest,
  topicInstanceName,
} from './names.ts';
import type {
  ConnectRequest,
  ControlRequest,
  LiveAppCallTerms,
  LiveRelayTarget,
} from './server-protocol.ts';

type MaybePromise<T> = T | Promise<T>;

export type LiveControlRequest = {
  connectionId: string;
  operations: Array<LiveControlOperation>;
  /**
   * The `generation` from the `ready` event of the stream these operations are for. The server
   * refuses the request with `CONNECTION_CLOSED` once that stream has closed.
   */
  generation?: number;
};

type ParsedControlOperation =
  | {
      ok: true;
      index: number;
      operation: LiveControlOperation;
    }
  | {
      ok: false;
      index: number;
      result: LiveControlOperationResult;
    };

type ParsedLiveControlRequest = {
  connectionId: string;
  operations: Array<ParsedControlOperation>;
  generation: number | undefined;
};

export type LiveControlOperation =
  | {
      kind: 'subscribe';
      id: string;
      topic: string;
      lastEventId?: string;
      /** The last `cursor` this subscription saw, so the result can say whether it missed events. */
      resume?: string;
      /**
       * When the data this subscription keeps up to date was read, in milliseconds since 1970 by the
       * server's clock, so the result can say whether the topic published after that. `resume` wins.
       */
      since?: number;
    }
  | {
      kind: 'unsubscribe';
      id: string;
    };

export type LiveControlErrorCode =
  | 'BAD_REQUEST'
  | 'CONNECTION_CLOSED'
  | 'CONNECTION_NOT_FOUND'
  | 'FORBIDDEN'
  | 'INVALID_SUBSCRIPTION_ID'
  | 'INVALID_TOPIC'
  | 'OWNER_MISMATCH'
  | 'SUBSCRIPTION_LIMIT'
  | 'TOPIC_FULL'
  | 'REVOKED'
  | 'PAYLOAD_TOO_LARGE'
  | 'INTERNAL_ERROR';

export type LiveControlError = {
  code: LiveControlErrorCode;
  message: string;
};

export type LiveControlOperationResult =
  | {
      ok: true;
      kind: 'subscribe' | 'unsubscribe';
      id: string;
      topic?: string;
      /** The topic's position when the subscription started. */
      cursor?: string;
      /** With `resume` or `since`: whether the topic published after that, or can't tell. */
      missed?: boolean;
    }
  | {
      ok: false;
      kind: 'subscribe' | 'unsubscribe';
      id: string;
      error: LiveControlError;
    };

export type LiveControlResponse =
  | {
      accepted: true;
      connectionId: string;
      results: Array<LiveControlOperationResult>;
    }
  | {
      accepted: false;
      error: LiveControlError;
    };

/** The data of the `ready` event a stream sends once it's connected. */
export type LiveReadyEvent = {
  /** The most operations one control request may carry. */
  maxOperationsPerControlRequest: number;
  /** Which of the connection's streams this is. Control requests send it back as `generation`. */
  generation: number;
};

export type LiveClientEvent<Data = unknown> = {
  subscriptionId: string;
  topic: string;
  type?: string;
  eventId?: string;
  /** The topic's position after this event. Void sends it back as `resume` after a reconnect. */
  cursor?: string;
  data: Data;
};

export type LivePublishOptions = {
  type?: string | undefined;
  eventId?: string | undefined;
};

export type LiveConnectOptions = {
  owner?: string | null | undefined;
  user?: unknown;
};

export type LiveControlOptions = LiveConnectOptions;

export type LiveHookContext = {
  request: Request;
  env: CloudEnv['Bindings'];
  user: AuthUser | unknown | null;
  owner: string | null;
};

export type LiveConnectHookContext = LiveHookContext & {
  connection: { id: string };
};

export type LiveSubscribeHookContext = LiveHookContext & {
  connection: { id: string };
  subscription: { id: string };
  topic: string;
  lastEventId?: string;
};

export type LiveStreamOptions = {
  id: string;
  allowAnonymousControl?: boolean | undefined;
  identifyConnection?:
    | ((ctx: LiveHookContext) => MaybePromise<string | null | undefined>)
    | undefined;
  onConnect?: ((ctx: LiveConnectHookContext) => MaybePromise<Response | void>) | undefined;
  /**
   * Decides who can read each topic. Without it, any connection that passes the owner check can
   * subscribe to any topic. Return nothing to allow a topic. To refuse it, return or throw a
   * `Response`, or throw Hono's `HTTPException`. After a 5xx, any other error or any other
   * return value, the client tries that topic again later. Any other status refuses it for good.
   * The topics of one request are checked at the same time.
   */
  onSubscribe?: ((ctx: LiveSubscribeHookContext) => MaybePromise<Response | void>) | undefined;
  limits?: { [Limit in keyof LiveLimits]?: LiveLimits[Limit] | undefined } | undefined;
  /**
   * Other apps' topics this stream relays, by each app's name in `apps`. A tab subscribes to
   * `<app>:<topic>` here, such as `dashboard:presence`, and the topic's Durable Object holds one
   * subscription to the other app's stream for all of them, as this app alone.
   */
  relay?: Partial<Record<AppName, LiveRelaySource>> | undefined;
};

/** Where a stream's relayed topics come from in one other app. */
export type LiveRelaySource = {
  /** The other app's stream route, which handles both `connect()` and `control()`, such as `/live`. */
  path: string;
  /**
   * Its topics to relay. A segment between colons that is `*` matches any one segment, and a
   * `*` at the end matches the rest of the topic: `'Person:*'` matches `Person:1` and
   * `Person:org:1`, and `'changed:*:count'` matches `changed:a:count`.
   */
  topics: Array<string>;
};

export type LiveLimits = {
  maxSubscriptionsPerConnection: number;
  maxSubscriptionsPerTopic: number;
  maxOperationsPerControlRequest: number;
  maxQueuedEventsPerConnection: number;
  maxEncodedEventSize: number;
  deliveryAttemptTimeoutMs: number;
};

export type LiveStream = {
  connect(ctx: CloudContext, options?: LiveConnectOptions): Promise<Response>;
  control(ctx: CloudContext, options?: LiveControlOptions): Promise<Response>;
  publish(topic: string, data: unknown, options?: LivePublishOptions): Promise<void>;
  /**
   * Ends every subscription `owner` has to `topic`, in every tab. A publish that starts after
   * this resolves doesn't reach them. A later subscribe runs `onSubscribe` again.
   */
  revoke(topic: string, owner: string): Promise<void>;
  withEnv(env: unknown): Pick<LiveStream, 'publish' | 'revoke'>;
};

let liveBindingName = 'VOID_LIVE';
/**
 * What another app's connection gets (record 0105): it closes after 15 minutes, and one calling
 * app holds at most 1,000 open subscriptions and 1,000 open connections to a stream. A relay is
 * one connection with one subscription per relayed topic, so a calling app within its
 * subscriptions always fits its connections.
 */
const APP_CALL_LIMITS: Omit<LiveAppCallTerms, 'caller'> = {
  lifetimeMs: 15 * 60_000,
  maxSubscriptions: 1000,
  maxConnections: 1000,
};
// Only the worker entry compiled by the Vite dev server turns this on. Builds
// never call the setter, so production clients get a fixed internal error.
let liveDev = false;
// The dev server, a Vite plugin in Node and test runners evaluate an edited module
// again while this module keeps its state, so a repeated stream id replaces the
// earlier stream there. Each stream keeps its hooks in its own closure, and the
// edited module's importers are evaluated again too. A built Worker evaluates each
// module once, so its entry turns on the check: there a repeat is a second definition.
// Middleware and WebSocket routes load before the entry turns the check on, so the ids
// stay recorded until then.
const definedStreamIds = new Set<string>();
let repeatedStreamId: string | undefined;
let checkStreamIds = false;
const DEFAULT_LIMITS: LiveLimits = {
  maxSubscriptionsPerConnection: 256,
  maxSubscriptionsPerTopic: LIVE_TOPIC_PART_SIZE * LIVE_TOPIC_MAX_PARTS,
  maxOperationsPerControlRequest: 100,
  maxQueuedEventsPerConnection: 100,
  maxEncodedEventSize: 64 * 1024,
  deliveryAttemptTimeoutMs: 1500,
};
const MAX_SUBSCRIPTIONS_PER_TOPIC = LIVE_TOPIC_PART_SIZE * LIVE_TOPIC_MAX_PARTS;

export function __setLiveBindingName(name: string): void {
  liveBindingName = assertBindingName(name);
}

export function __getLiveBindingName(): string {
  return liveBindingName;
}

export function __setLiveDev(dev: boolean): void {
  liveDev = dev === true;
}

/**
 * Called by the built Worker entry. Throws if a stream id was already defined twice, and makes
 * a later repeat throw.
 */
export function __checkLiveStreamIds(): void {
  checkStreamIds = true;
  if (repeatedStreamId !== undefined) {
    throw duplicateStreamIdError(repeatedStreamId);
  }
}

function duplicateStreamIdError(streamId: string): Error {
  return new Error(`live: stream id "${streamId}" is defined twice in this Worker.`);
}

export function defineLiveStream(options: LiveStreamOptions): LiveStream {
  const streamId = assertStreamId(options.id);
  const limits = resolveLiveLimits(options.limits);
  if (definedStreamIds.has(streamId)) {
    if (checkStreamIds) {
      throw duplicateStreamIdError(streamId);
    }
    repeatedStreamId ??= streamId;
  }
  definedStreamIds.add(streamId);
  const relayTarget = compileRelay(options.relay);

  async function resolveOwner(
    ctx: CloudContext,
    request: Request,
    connectOptions: LiveConnectOptions | undefined,
  ): Promise<{ owner: string | null; user: unknown | null; appCall?: LiveAppCallTerms }> {
    // Another app's connection is that app alone, whatever the route passes. A subscription
    // outlives the person's grant, so one that carries a person is refused.
    const incoming = readAppCallScope()?.incoming;
    if (incoming) {
      if (incoming.person) {
        throw new LiveResponseError(
          'FORBIDDEN',
          'live: another app subscribes as the app alone, without a person.',
          403,
        );
      }
      return {
        owner: `app:${incoming.app}`,
        user: null,
        appCall: { caller: incoming.app, ...APP_CALL_LIMITS },
      };
    }
    // `null` means no user; `undefined` is the same as leaving `user` out.
    const resolvedUser =
      connectOptions?.user !== undefined ? connectOptions.user : (getContextUser(ctx) ?? getUser());
    const hookContext: LiveHookContext = {
      request,
      env: ctx.env,
      user: resolvedUser ?? null,
      owner: connectOptions?.owner ?? null,
    };
    const identified =
      connectOptions?.owner !== undefined
        ? connectOptions.owner
        : await options.identifyConnection?.(hookContext);
    const owner = identified ?? defaultOwner(resolvedUser);
    if ((owner === null || owner === undefined) && !options.allowAnonymousControl) {
      throw new LiveResponseError('FORBIDDEN', 'live: anonymous control is not enabled.', 403);
    }
    assertOwner(owner);
    return { owner, user: resolvedUser ?? null };
  }

  async function publishWithEnv(
    env: unknown,
    topic: string,
    data: unknown,
    publishOptions: LivePublishOptions = {},
  ): Promise<void> {
    const binding = getLiveBinding(env);
    assertTopic(topic);
    assertOptionalString('type', publishOptions.type);
    assertOptionalString('eventId', publishOptions.eventId);
    assertJsonSerializable(data);
    const topicKey = await topicDigest(streamId, topic);
    const response = await topicRoot(binding, streamId, topicKey).fetch(internalUrl('/publish'), {
      method: 'POST',
      body: JSON.stringify({
        streamId,
        topic,
        topicKey,
        data,
        type: publishOptions.type,
        eventId: publishOptions.eventId,
        limits,
      }),
    });
    if (!response.ok) {
      const body = await response.text();
      const parsed = parseLiveControlResponse(body);
      if (parsed && !parsed.accepted) {
        throw new Error(`${parsed.error.code}: ${parsed.error.message}`);
      }
      throw new Error(body || response.statusText);
    }
  }

  async function revokeWithEnv(env: unknown, topic: string, owner: string): Promise<void> {
    const binding = getLiveBinding(env);
    assertTopic(topic);
    assertBoundedString('owner', owner, 1, 512);
    const topicKey = await topicDigest(streamId, topic);
    const response = await topicRoot(binding, streamId, topicKey).fetch(internalUrl('/revoke'), {
      method: 'POST',
      body: JSON.stringify({ streamId, topicKey, owner, revokedAt: Date.now() }),
    });
    if (!response.ok) {
      throw new Error((await response.text()) || response.statusText);
    }
  }

  return {
    async connect(ctx, connectOptions) {
      try {
        const request = ctx.req.raw;
        const connectionId = getConnectionId(request);
        const { owner, user, appCall } = await resolveOwner(ctx, request, connectOptions);
        const decision = await options.onConnect?.({
          request,
          env: ctx.env,
          user,
          owner,
          connection: { id: connectionId },
        });
        if (decision instanceof Response) {
          return decision;
        }
        const binding = getLiveBinding(ctx.env);
        const id = binding.idFromName(connectionInstanceName(streamId, connectionId));
        return await binding.get(id).fetch(internalUrl('/connect'), {
          method: 'POST',
          body: JSON.stringify({
            streamId,
            connectionId,
            owner,
            limits,
            appCall,
          } satisfies ConnectRequest),
        });
      } catch (error) {
        return errorToResponse(error);
      }
    },

    async control(ctx, controlOptions) {
      try {
        const request = ctx.req.raw;
        // Taken before any onSubscribe check, so a revoke that lands later still wins.
        const authorizedAt = Date.now();
        const body = await readControlRequest(request, limits);
        const { owner, user, appCall } = await resolveOwner(ctx, request, controlOptions);
        return await dispatchControl(
          body,
          (operation) =>
            options.onSubscribe?.({
              request,
              env: ctx.env,
              user,
              owner,
              connection: { id: body.connectionId },
              subscription: { id: operation.id },
              topic: operation.topic,
              lastEventId: operation.lastEventId,
            }),
          (operations) => {
            const relays: Record<string, LiveRelayTarget> = {};
            if (options.relay) {
              for (const operation of operations) {
                if (operation.kind !== 'subscribe') {
                  continue;
                }
                const target = relayTarget(operation.topic);
                if (target) {
                  relays[operation.topic] = target;
                }
              }
            }
            const binding = getLiveBinding(ctx.env);
            const id = binding.idFromName(connectionInstanceName(streamId, body.connectionId));
            return binding.get(id).fetch(internalUrl('/control'), {
              method: 'POST',
              body: JSON.stringify({
                streamId,
                connectionId: body.connectionId,
                owner,
                operations,
                generation: body.generation,
                limits,
                authorizedAt,
                appCall,
                relays,
              } satisfies ControlRequest),
            });
          },
        );
      } catch (error) {
        return errorToResponse(error);
      }
    },

    publish(topic, data, publishOptions) {
      let env: unknown;
      try {
        env = getRawRuntimeEnv();
      } catch {
        throw new Error(
          'live: publish() was called outside a Void server runtime context. Pass an explicit env with stream.withEnv(env).publish(...).',
        );
      }
      return publishWithEnv(env, topic, data, publishOptions);
    },

    revoke(topic, owner) {
      let env: unknown;
      try {
        env = getRawRuntimeEnv();
      } catch {
        throw new Error(
          'live: revoke() was called outside a Void server runtime context. Pass an explicit env with stream.withEnv(env).revoke(...).',
        );
      }
      return revokeWithEnv(env, topic, owner);
    },

    withEnv(env) {
      return {
        publish(topic, data, publishOptions) {
          return publishWithEnv(env, topic, data, publishOptions);
        },
        revoke(topic, owner) {
          return revokeWithEnv(env, topic, owner);
        },
      };
    },
  };
}

/**
 * The other app's topic a topic here relays, if any: `dashboard:presence` is `presence` in the
 * app named `dashboard`, when one of that app's patterns matches it.
 */
function compileRelay(
  relay: LiveStreamOptions['relay'],
): (topic: string) => LiveRelayTarget | undefined {
  const sources = Object.entries(relay ?? {}).flatMap(([app, source]) => {
    if (!source) {
      return [];
    }
    if (typeof source.path !== 'string' || !source.path.startsWith('/')) {
      throw new Error(`live: relay.${app}.path must be a route path starting with "/".`);
    }
    const patterns = source.topics.map((topic) => topicPattern(app, topic));
    return [{ app, path: source.path, patterns }];
  });
  return (topic) => {
    for (const source of sources) {
      const prefix = `${source.app}:`;
      const upstream = topic.slice(prefix.length);
      if (topic.startsWith(prefix) && source.patterns.some((pattern) => pattern.test(upstream))) {
        return { app: source.app, path: source.path, topic: upstream };
      }
    }
    return undefined;
  };
}

/** A whole `*` segment matches one segment, or at the end, the rest of the topic. */
function topicPattern(app: string, topic: string): RegExp {
  const segments = topic.split(':');
  const parts = segments.map((segment, index) => {
    if (segment === '*') {
      return index === segments.length - 1 ? '.+' : '[^:]+';
    }
    if (segment === '' || segment.includes('*')) {
      throw new Error(
        `live: relay.${app}.topics has "${topic}". Each segment between colons is a name or a whole "*".`,
      );
    }
    return segment.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  });
  return new RegExp(`^${parts.join(':')}$`);
}

// Middleware on a remote app can reject a request before it reaches the live route.
async function readControlResponse(response: Response): Promise<LiveControlResponse> {
  if (response.status === 413) {
    void response.body?.cancel().catch(() => {});
    return {
      accepted: false,
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'live: control request too large.' },
    };
  }
  const denied = response.status === 401 || response.status === 403;
  const result = denied
    ? await response.json<LiveControlResponse>().catch(() => null)
    : await response.json<LiveControlResponse>();
  if (
    result?.accepted === false &&
    typeof result.error?.code === 'string' &&
    typeof result.error.message === 'string'
  ) {
    return result;
  }
  if (denied) {
    return {
      accepted: false,
      error: { code: 'FORBIDDEN', message: 'live: control request refused.' },
    };
  }
  if (!response.ok || result?.accepted !== true || !Array.isArray(result.results)) {
    throw new Error('live: invalid control response.');
  }
  return result;
}

async function dispatchControl(
  body: ParsedLiveControlRequest,
  authorize: (
    operation: Extract<LiveControlOperation, { kind: 'subscribe' }>,
  ) => MaybePromise<Response | void>,
  send: (operations: Array<LiveControlOperation>) => Promise<Response>,
) {
  // Together, so a check that hangs until its timeout costs a request that time once, not once for
  // each topic. Every topic of the request waits for the slowest one.
  const failures: Array<{ topic: string; cause: unknown }> = [];
  const shared: SharedTopicChecks = { thrown: new Map(), bodies: new Map() };
  const refusals = await Promise.all(
    body.operations.map(async (entry) => {
      if (!entry.ok || entry.operation.kind === 'unsubscribe') {
        return undefined;
      }
      const { operation } = entry;
      const decision = await checkTopic(() => authorize(operation), shared);
      if (decision.state === 'allowed') {
        return undefined;
      }
      if (decision.state === 'failed') {
        failures.push({ topic: operation.topic, cause: decision.cause });
      }
      return decision.error;
    }),
  );
  if (failures.length > 0) {
    // Once for each request: during an outage every tab tries all its topics again and again.
    const [{ topic, cause }] = failures;
    console.error(
      `live: failed topic checks in this request: ${failures.length}. First, "${topic}":`,
      cause,
    );
  }
  const authorized: Array<{ operation: LiveControlOperation; index: number }> = [];
  const results: Array<LiveControlOperationResult | undefined> = [];
  for (const entry of body.operations) {
    if (!entry.ok) {
      results[entry.index] = entry.result;
      continue;
    }
    const { operation, index } = entry;
    const error = refusals[index];
    if (error) {
      results[index] = { ok: false, kind: operation.kind, id: operation.id, error };
    } else {
      authorized.push({ operation, index });
    }
  }
  if (authorized.length > 0) {
    const response = await send(authorized.map((entry) => entry.operation));
    const controlResponse = await readControlResponse(response);
    if (controlResponse.accepted === false) {
      return Response.json(controlResponse, { status: response.status });
    }
    if (controlResponse.connectionId !== body.connectionId) {
      throw new Error('live: invalid control response.');
    }
    for (const [resultIndex, result] of controlResponse.results.entries()) {
      const operation = authorized[resultIndex];
      if (
        operation &&
        operation.operation.id === result.id &&
        operation.operation.kind === result.kind
      ) {
        results[operation.index] = result;
      }
    }
  }
  for (const entry of body.operations) {
    if (!entry.ok) {
      continue;
    }
    const { operation, index } = entry;
    results[index] ??= {
      ok: false,
      kind: operation.kind,
      id: operation.id,
      error: { code: 'INTERNAL_ERROR', message: 'live: missing control result.' },
    };
  }
  return Response.json({
    accepted: true,
    connectionId: body.connectionId,
    results: results as Array<LiveControlOperationResult>,
  } satisfies LiveControlResponse);
}

/** Forward a stream to a trusted live route. Only accepted subscriptions reach the owner. */
export async function forwardLiveStream(
  request: Request,
  options: {
    authorize: (topic: string) => MaybePromise<Response | void>;
    fetch: (request: Request) => Promise<Response>;
    /** A previously decoded control body, for hosts with their own request limits. */
    body?: unknown;
    maxOperationsPerControlRequest?: number | undefined;
  },
): Promise<Response> {
  try {
    const url = new URL(request.url);
    url.search = '';
    const { signal } = request;
    if (request.method === 'GET') {
      url.searchParams.set('connectionId', getConnectionId(request));
      return await options.fetch(new Request(url, { signal }));
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405 });
    }
    const body = await readControlRequest(
      request,
      resolveLiveLimits({
        maxOperationsPerControlRequest:
          options.maxOperationsPerControlRequest ?? DEFAULT_LIMITS.maxOperationsPerControlRequest,
      }),
      options.body,
    );
    return await dispatchControl(
      body,
      ({ topic }) => options.authorize(topic),
      (operations) =>
        options.fetch(
          new Request(url, {
            method: 'POST',
            signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              connectionId: body.connectionId,
              generation: body.generation,
              operations,
            }),
          }),
        ),
    );
  } catch (error) {
    return errorToResponse(error);
  }
}

function topicRoot(
  binding: DurableObjectNamespace,
  streamId: string,
  topicKey: string,
): DurableObjectStub {
  return binding.get(binding.idFromName(topicInstanceName(streamId, topicKey)));
}

function defaultOwner(user: unknown): string | null {
  if (user && typeof user === 'object' && 'id' in user && typeof user.id === 'string') {
    return `user:${user.id}`;
  }
  return null;
}

function getContextUser(ctx: CloudContext): unknown | null {
  try {
    return ctx.get('user');
  } catch {
    return null;
  }
}

function parseLiveControlResponse(body: string): LiveControlResponse | null {
  try {
    const parsed = JSON.parse(body) as LiveControlResponse;
    return typeof parsed === 'object' && parsed !== null && 'accepted' in parsed ? parsed : null;
  } catch {
    return null;
  }
}

async function readControlRequest(
  request: Request,
  limits: LiveLimits,
  body?: unknown,
): Promise<ParsedLiveControlRequest> {
  try {
    if (body === undefined) {
      body = await request.json();
    }
  } catch {
    throw new LiveResponseError('BAD_REQUEST', 'live: control request body must be JSON.', 400);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new LiveResponseError(
      'BAD_REQUEST',
      'live: control request body must be an object.',
      400,
    );
  }
  const record = body as Record<string, unknown>;
  const connectionId = assertConnectionId(record.connectionId);
  if (!Array.isArray(record.operations)) {
    throw new LiveResponseError('BAD_REQUEST', 'live: operations must be an array.', 400);
  }
  if (record.operations.length > limits.maxOperationsPerControlRequest) {
    throw new LiveResponseError(
      'BAD_REQUEST',
      'live: too many operations in one control request.',
      413,
    );
  }
  const { generation } = record;
  if (
    generation !== undefined &&
    (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0)
  ) {
    throw new LiveResponseError('BAD_REQUEST', 'live: generation must be a positive integer.', 400);
  }
  const operations = record.operations.map(parseOperation);
  return { connectionId, operations, generation };
}

function parseOperation(value: unknown, index: number): ParsedControlOperation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new LiveResponseError('BAD_REQUEST', 'live: operation must be an object.', 400);
  }
  const record = value as Record<string, unknown>;
  if (record.kind === 'subscribe') {
    const id = parseBoundedString(record.id, 1, 256);
    if (id === null || id === undefined) {
      return invalidOperation(index, 'subscribe', record.id, 'INVALID_SUBSCRIPTION_ID');
    }
    const topic = parseBoundedString(record.topic, 1, 512);
    if (topic === null || topic === undefined) {
      return invalidOperation(index, 'subscribe', id, 'INVALID_TOPIC');
    }
    let lastEventId: string | undefined;
    if (record.lastEventId !== undefined) {
      lastEventId = parseBoundedString(record.lastEventId, 0, 512) ?? undefined;
      if (lastEventId === undefined) {
        return invalidOperation(index, 'subscribe', id, 'BAD_REQUEST');
      }
    }
    let resume: string | undefined;
    if (record.resume !== undefined) {
      resume = parseBoundedString(record.resume, 1, 128) ?? undefined;
      if (resume === undefined) {
        return invalidOperation(index, 'subscribe', id, 'BAD_REQUEST');
      }
    }
    const { since } = record;
    if (
      since !== undefined &&
      (typeof since !== 'number' || !Number.isFinite(since) || since < 0)
    ) {
      return invalidOperation(index, 'subscribe', id, 'BAD_REQUEST');
    }
    return {
      ok: true,
      index,
      operation: {
        kind: 'subscribe',
        id,
        topic,
        ...(lastEventId !== undefined && { lastEventId }),
        ...(resume !== undefined && { resume }),
        ...(since !== undefined && { since }),
      },
    };
  }
  if (record.kind === 'unsubscribe') {
    const id = parseBoundedString(record.id, 1, 256);
    if (id === null || id === undefined) {
      return invalidOperation(index, 'unsubscribe', record.id, 'INVALID_SUBSCRIPTION_ID');
    }
    return { ok: true, index, operation: { kind: 'unsubscribe', id } };
  }
  throw new LiveResponseError('BAD_REQUEST', 'live: operation kind is invalid.', 400);
}

const INVALID_OPERATION_MESSAGES = {
  BAD_REQUEST: 'live: invalid control operation.',
  INVALID_SUBSCRIPTION_ID: 'live: invalid subscription id.',
  INVALID_TOPIC: 'live: invalid topic.',
} as const;

function invalidOperation(
  index: number,
  kind: 'subscribe' | 'unsubscribe',
  id: unknown,
  code: keyof typeof INVALID_OPERATION_MESSAGES,
): ParsedControlOperation {
  return {
    ok: false,
    index,
    result: {
      ok: false,
      kind,
      id: typeof id === 'string' ? id : '',
      error: { code, message: INVALID_OPERATION_MESSAGES[code] },
    },
  };
}

function getLiveBinding(env: unknown): DurableObjectNamespace {
  if (typeof env !== 'object' || env === null) {
    throw new Error('live: Cloudflare env is unavailable.');
  }
  const binding = (env as Record<string, unknown>)[liveBindingName] as
    | DurableObjectNamespace
    | undefined;
  if (!binding) {
    throw new Error(`live: Missing Durable Object binding "${liveBindingName}".`);
  }
  return binding;
}

function getConnectionId(request: Request): string {
  return assertConnectionId(new URL(request.url).searchParams.get('connectionId'));
}

function assertStreamId(value: unknown): string {
  return assertBoundedString('stream id', value, 1, 128);
}

function assertBindingName(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`live: invalid Durable Object binding name "${value}".`);
  }
  return value;
}

function assertConnectionId(value: unknown): string {
  return assertBoundedString('connectionId', value, 16, 256);
}

function assertTopic(value: unknown): string {
  return assertBoundedString('topic', value, 1, 512);
}

function assertOwner(value: string | null): void {
  if (value !== null) {
    assertBoundedString('owner', value, 1, 512);
  }
}

function assertOptionalString(name: string, value: unknown): void {
  if (value !== undefined) {
    assertBoundedString(name, value, 1, 512);
  }
}

function resolveLiveLimits(input: Partial<LiveLimits> | undefined): LiveLimits {
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(limits) as Array<keyof LiveLimits>) {
    const value = input?.[key];
    if (value === undefined) {
      continue;
    }
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
      throw new Error(`live: limits.${key} must be a positive finite integer.`);
    }
    limits[key] = value;
  }
  if (limits.maxSubscriptionsPerTopic > MAX_SUBSCRIPTIONS_PER_TOPIC) {
    throw new Error(
      `live: limits.maxSubscriptionsPerTopic must be at most ${MAX_SUBSCRIPTIONS_PER_TOPIC}.`,
    );
  }
  return limits;
}

function assertBoundedString(name: string, value: unknown, min: number, max: number): string {
  const parsed = parseBoundedString(value, min, max);
  if (parsed === null || parsed === undefined) {
    throw new LiveResponseError('BAD_REQUEST', `live: invalid ${name}.`, 400);
  }
  return parsed;
}

function parseBoundedString(value: unknown, min: number, max: number): string | null {
  if (
    typeof value !== 'string' ||
    value.length < min ||
    value.length > max ||
    /[\r\n]/.test(value) ||
    value.includes('\u0000')
  ) {
    return null;
  }
  return value;
}

function assertJsonSerializable(value: unknown): void {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') {
      throw new Error('unsupported value');
    }
  } catch (error) {
    throw new Error(
      `live: payload must be JSON-serializable. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

class LiveResponseError extends Error {
  constructor(
    readonly code: LiveControlErrorCode,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function errorToResponse(error: unknown): Response {
  if (error instanceof LiveResponseError) {
    return Response.json(
      {
        accepted: false,
        error: { code: error.code, message: error.message },
      } satisfies LiveControlResponse,
      { status: error.status },
    );
  }
  console.error(error);
  return Response.json(
    { accepted: false, error: internalError(error) } satisfies LiveControlResponse,
    { status: 500 },
  );
}

/**
 * Hooks, bindings and the Durable Object can fail with internal details, so clients get a fixed
 * message and the caller logs the error. Dev keeps the real message.
 */
function internalError(error: unknown): LiveControlError {
  // Apps can throw anything, and `String()` throws for an object without a prototype.
  const detail = error instanceof Error ? error.message : error;
  const message = liveDev && typeof detail === 'string' ? detail : 'live: internal error.';
  return { code: 'INTERNAL_ERROR', message };
}

/** What the app's check decided for one topic. The client tries a `failed` one again later. */
type TopicDecision =
  | { state: 'allowed' }
  | { state: 'refused'; error: LiveControlError }
  | { state: 'failed'; error: LiveControlError; cause: unknown };

/** What the checks of one request share, since topics can share a permission lookup. */
type SharedTopicChecks = {
  /** By what a check threw: topics can wait for the same rejected promise. */
  thrown: Map<unknown, Promise<TopicDecision>>;
  /** Response bodies by response, since each can be read only once. */
  bodies: Map<unknown, Promise<string>>;
};

/** Runs the app's check for one topic. Only a check that returns nothing allows the topic. */
async function checkTopic(
  authorize: () => MaybePromise<Response | void>,
  shared: SharedTopicChecks,
): Promise<TopicDecision> {
  let returned: unknown;
  try {
    returned = await authorize();
  } catch (error) {
    let decision = shared.thrown.get(error);
    if (!decision) {
      decision = decideThrown(error, shared.bodies);
      shared.thrown.set(error, decision);
    }
    return await decision;
  }
  if (returned === undefined) {
    return { state: 'allowed' };
  }
  if (returned instanceof Response) {
    return await decideResponse(returned, readBody(returned, shared.bodies));
  }
  return failedCheck(
    new TypeError(
      'live: a topic check must return a Response or nothing. Throw an HTTPException, do not return it.',
    ),
  );
}

async function decideThrown(
  error: unknown,
  bodies: SharedTopicChecks['bodies'],
): Promise<TopicDecision> {
  if (error instanceof Response) {
    return await decideResponse(error, readBody(error, bodies), error);
  }
  if (!isHttpException(error)) {
    return failedCheck(error);
  }
  // Not `getResponse()`: it fails once the body of `res` is read, and exceptions can share a `res`.
  if (error.res instanceof Response) {
    return await decideResponse(
      { status: error.status, statusText: '' },
      readBody(error.res, bodies),
      error,
    );
  }
  let response: unknown;
  try {
    response = error.getResponse();
  } catch (cause) {
    return failedCheck(cause);
  }
  if (!(response instanceof Response)) {
    return failedCheck(error);
  }
  return await decideResponse(response, readBody(response, bodies), error);
}

/** Reads it even for a 5xx, whose text isn't used: an unread body keeps its connection open. */
function readBody(response: Response, bodies: SharedTopicChecks['bodies']): Promise<string> {
  let body = bodies.get(response);
  if (!body) {
    body = response.text().catch(() => '');
    bodies.set(response, body);
  }
  return body;
}

function failedCheck(cause: unknown): TopicDecision {
  return { state: 'failed', error: internalError(cause), cause };
}

async function decideResponse(
  { status, statusText }: Pick<Response, 'status' | 'statusText'>,
  body: Promise<string>,
  thrown?: unknown,
): Promise<TopicDecision> {
  if (status >= 500) {
    // The body can contain internal details of a failed service, so the client doesn't get it.
    const message = `live: checking this topic failed with status ${status}.`;
    return {
      state: 'failed',
      error: { code: 'INTERNAL_ERROR', message },
      cause: thrown ?? message,
    };
  }
  const message = (await body) || statusText;
  return {
    state: 'refused',
    error:
      status === 401 || status === 403
        ? { code: 'FORBIDDEN', message: message || 'Forbidden' }
        : { code: 'BAD_REQUEST', message: message || 'Subscription rejected' },
  };
}

/**
 * By shape, since the app may use another installed copy of Hono. A `UsageLimit` has no `status`:
 * its 429 means a service is at its limit, not that the user may not read the topic.
 */
function isHttpException(error: unknown): error is HTTPException {
  const exception = error as Partial<HTTPException> | null | undefined;
  return typeof exception?.getResponse === 'function' && typeof exception.status === 'number';
}
