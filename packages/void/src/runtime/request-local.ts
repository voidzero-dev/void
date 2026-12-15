/**
 * Request-scoped state and after-response work.
 *
 * One scope exists per invocation: an HTTP request, cron run, queue batch, email,
 * WebSocket message or Durable Object call. Void's entry points open it through
 * `withRuntimeEnv`, framework wrappers through `withFrameworkRequest`, and nested calls
 * (rewrites, fallbacks) reuse it. App code reaches
 * it through `requestLocal()` and `afterResponse()`, exported from `void`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isPrerender } from './routing/prerender-context.ts';

/** A value that lives for one request. */
export interface RequestLocal<T> {
  /** This request's value. Runs `init` on the first read. Throws outside a request. */
  get(): T;
  /** Replaces this request's value. Throws outside a request. */
  set(value: T): void;
}

export type AfterResponseCallback = () => void | Promise<void>;

/**
 * What an entry point knows about its invocation. `ExecutionContext` and
 * `DurableObjectState` both fit.
 */
export type RequestInvocation = {
  waitUntil?(promise: Promise<unknown>): void;
  /** Request line for logs, such as `GET /posts/12`. */
  label?: string;
  /** Receives callback failures instead of the log. `void/testing` collects them. */
  onCallbackError?: (error: unknown) => void;
};

type ScopePhase =
  // The handler is running. Callbacks wait for the response.
  | 'handling'
  // The response was returned without tracking its body. A late callback runs once
  // Void's own streaming work (`defer()`) is done.
  | 'responded'
  // The body is being sent. Callbacks run when it ends.
  | 'tracking'
  | 'draining'
  | 'done';

export type RuntimeRequestScope = {
  resources: Map<object, unknown>;
  invocation: RequestInvocation;
  /**
   * Void handles the whole request, including D1 bookmarks, so `void/db` may read D1
   * through one replica-capable session for it. A framework's request reads the primary.
   * `db/session.ts` is the only reader.
   */
  sharesD1Session: boolean;
  phase: ScopePhase;
  callbacks: Array<AfterResponseCallback>;
  running: Set<Promise<void>>;
  /** Streaming work Void started for this response, such as deferred props. */
  holds: Set<Promise<unknown>>;
  drain?: Promise<void>;
};

/**
 * One process or isolate can evaluate this module more than once (Vite's SSR module
 * runner beside a bundled copy), so the store lives on `globalThis`. Change the key
 * when the scope's shape changes.
 */
const REQUEST_SCOPE_SYMBOL: unique symbol = Symbol.for('void.runtimeRequestScope.v2');
const DEV_REQUESTS_SYMBOL: unique symbol = Symbol.for('void.devRequests.v1');
const shared = globalThis as {
  [REQUEST_SCOPE_SYMBOL]?: AsyncLocalStorage<RuntimeRequestScope>;
  [DEV_REQUESTS_SYMBOL]?: boolean;
};
shared[REQUEST_SCOPE_SYMBOL] ??= new AsyncLocalStorage<RuntimeRequestScope>();
const requestScopeStorage: AsyncLocalStorage<RuntimeRequestScope> = shared[REQUEST_SCOPE_SYMBOL];

/**
 * Entry points pass their own `waitUntil` where they can reach one. Nuxt's handler and
 * SvelteKit's prerender have none, so workerd's request-bound one is used.
 */
let platformWaitUntil: ((promise: Promise<unknown>) => void) | undefined;
if (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') {
  // oxlint-disable-next-line unicorn/prefer-top-level-await -- Keep this runtime module synchronous for other targets.
  (import('cloudflare:workers') as Promise<{ waitUntil?: (promise: Promise<unknown>) => void }>)
    .then((mod) => {
      platformWaitUntil = mod.waitUntil;
    })
    .catch(() => {});
}

function keepAlive(scope: RuntimeRequestScope, work: Promise<unknown>): void {
  if (scope.invocation.waitUntil) {
    scope.invocation.waitUntil(work);
  } else {
    platformWaitUntil?.(work);
  }
}

/** Production stops `waitUntil` work this long after the response. */
const WAIT_UNTIL_CUTOFF_MS = 30_000;

const OUTSIDE_REQUEST_HINT =
  'Requests begin when Void receives an HTTP request, cron run, queue batch, email, ' +
  'WebSocket message or Durable Object call. In tests, call it inside testEnv.run().';

function requireScope(caller: string): RuntimeRequestScope {
  const scope = requestScopeStorage.getStore();
  if (!scope) {
    throw new Error(`${caller} ran outside a request. ${OUTSIDE_REQUEST_HINT}`);
  }
  return scope;
}

/** Create a value that lives for one request. Declare it once, at module scope. */
export function requestLocal<T>(init: () => T): RequestLocal<T> {
  const local: RequestLocal<T> = {
    get() {
      return readLocal(requireScope('requestLocal.get()'), local, init);
    },
    set(value) {
      requireScope('requestLocal.set()').resources.set(local, value);
    },
  };
  return local;
}

function readLocal<T>(scope: RuntimeRequestScope, key: RequestLocal<T>, init: () => T): T {
  if (scope.resources.has(key)) {
    return scope.resources.get(key) as T;
  }
  const value = init();
  scope.resources.set(key, value);
  return value;
}

/** @internal Read a local without throwing outside a request. */
export function peekRequestLocal<T>(local: RequestLocal<T>): T | undefined {
  return requestScopeStorage.getStore() ? local.get() : undefined;
}

/** @internal The current scope, if any. */
export function getRequestScope(): RuntimeRequestScope | undefined {
  return requestScopeStorage.getStore();
}

/**
 * Run `callback` once this request's response is done: after the last byte of the
 * body is sent, the client disconnects, or the handler throws. Outside HTTP, it runs
 * once the handler settles. Throws outside a request.
 */
export function afterResponse(callback: AfterResponseCallback): void {
  const scope = requireScope('afterResponse()');
  // Run in the context the callback was registered in, so locals, env and the
  // signed-in user read the same as they did in the handler.
  const inRequest = AsyncLocalStorage.snapshot();
  const bound: AfterResponseCallback = () => inRequest(callback);
  switch (scope.phase) {
    case 'handling':
    case 'tracking':
      scope.callbacks.push(bound);
      return;
    case 'responded':
      scope.callbacks.push(bound);
      scheduleDrain(scope, Promise.resolve());
      return;
    case 'draining':
      startCallback(scope, bound);
      return;
    case 'done': {
      startCallback(scope, bound);
      keepAlive(scope, Promise.allSettled(scope.running));
    }
  }
}

/** @internal Keep late callbacks waiting until Void's own streaming work is done. */
export function holdRequest(work: Promise<unknown>): void {
  const scope = requestScopeStorage.getStore();
  if (!scope) {
    return;
  }
  const settled = work.then(
    () => {},
    () => {},
  );
  scope.holds.add(settled);
  void settled.then(() => scope.holds.delete(settled));
}

/** @internal Only dev warns about callbacks that would hit production's cutoff. */
export function markDevRequests(): void {
  shared[DEV_REQUESTS_SYMBOL] = true;
}

function createScope(invocation: RequestInvocation, sharesD1Session: boolean): RuntimeRequestScope {
  return {
    resources: new Map(),
    invocation,
    sharesD1Session,
    phase: 'handling',
    callbacks: [],
    running: new Set(),
    holds: new Set(),
  };
}

/**
 * @internal Run `fn` as a new request. A `Response` result gets its body tracked when
 * callbacks are waiting, and callbacks run through the invocation's `waitUntil`.
 */
export function openRequest<T>(
  invocation: RequestInvocation,
  fn: () => T,
  sharesD1Session: boolean,
): T {
  const scope = createScope(invocation, sharesD1Session);
  let result: T;
  try {
    result = requestScopeStorage.run(scope, fn);
  } catch (error) {
    settleRequest(scope, undefined);
    throw error;
  }
  if (result instanceof Promise) {
    const pending: Promise<unknown> = result;
    return pending.then(
      (value) => {
        const settled = settleRequest(scope, value);
        // A prerendered response without a body to hold open, such as a redirect, waits
        // here instead, so the build doesn't move on before its callbacks finish.
        return scope.phase === 'responded' && scope.drain && isPrerender()
          ? scope.drain.then(() => settled)
          : settled;
      },
      (error: unknown) => {
        settleRequest(scope, undefined);
        throw error;
      },
    ) as T;
  }
  return settleRequest(scope, result);
}

/**
 * @internal Run `fn` as a new request, even inside another, and wait for its
 * callbacks. Rejects with the handler's error, else the first callback failure.
 */
export async function runRequestToCompletion<T>(fn: () => T | Promise<T>): Promise<T> {
  const failures: Array<unknown> = [];
  const scope = createScope({ onCallbackError: (error) => failures.push(error) }, true);
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await requestScopeStorage.run(scope, fn) };
  } catch (error) {
    outcome = { error };
  }
  settleRequest(scope, undefined);
  await scope.drain;
  if ('error' in outcome) {
    throw outcome.error;
  }
  if (failures.length > 0) {
    throw failures[0];
  }
  return outcome.value;
}

function trackableBody<T>(value: T): value is T & Response & { body: ReadableStream<Uint8Array> } {
  return (
    value instanceof Response &&
    value.body !== null &&
    value.status !== 101 &&
    !(value as { webSocket?: unknown }).webSocket
  );
}

function settleRequest<T>(scope: RuntimeRequestScope, value: T): T {
  if (scope.phase !== 'handling') {
    return value;
  }
  const prerender = isPrerender();
  if (trackableBody(value) && (scope.callbacks.length > 0 || prerender)) {
    scope.phase = 'tracking';
    let bodyEnded!: () => void;
    const ended = new Promise<void>((resolve) => {
      bodyEnded = resolve;
    });
    scheduleDrain(scope, ended);
    // A prerender closes the body only after callbacks finish, so the build waits.
    const body = trackBody(value.body, bodyEnded, prerender ? () => scope.drain : undefined);
    return new Response(keepLength(body, value.headers), value) as T;
  }
  scope.phase = 'responded';
  if (scope.callbacks.length > 0) {
    scheduleDrain(scope, Promise.resolve());
  }
  return value;
}

/**
 * workerd sends a plain stream chunked and drops its `Content-Length`. A fixed-length
 * stream keeps the header the handler set. Node keeps it as it is.
 *
 * Only a plain number on an unencoded body: workerd hands JS a compressed `fetch()` body
 * decoded but keeps its encoding and its compressed length, which the bytes would overrun.
 */
function keepLength(
  body: ReadableStream<Uint8Array>,
  headers: Headers,
): ReadableStream<Uint8Array> {
  const length = headers.get('content-length');
  if (
    length === null ||
    !/^\d+$/.test(length) ||
    headers.has('content-encoding') ||
    typeof FixedLengthStream !== 'function'
  ) {
    return body;
  }
  const fixed = new FixedLengthStream(Number(length));
  // A failure here also errors the readable side, which is what the client sees.
  body.pipeTo(fixed.writable).catch(() => {});
  return fixed.readable;
}

function trackBody(
  body: ReadableStream<Uint8Array>,
  ended: () => void,
  beforeClose?: () => Promise<void> | undefined,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        ended();
        controller.error(error);
        return;
      }
      if (chunk.done) {
        ended();
        await beforeClose?.();
        controller.close();
        return;
      }
      controller.enqueue(chunk.value);
    },
    cancel(reason) {
      ended();
      return reader.cancel(reason);
    },
  });
}

function scheduleDrain(scope: RuntimeRequestScope, after: Promise<void>): void {
  if (scope.drain) {
    return;
  }
  scope.drain = after.then(() => drain(scope));
  keepAlive(scope, scope.drain);
}

async function drain(scope: RuntimeRequestScope): Promise<void> {
  while (scope.holds.size > 0) {
    await Promise.all(scope.holds);
  }
  scope.phase = 'draining';
  const warning = shared[DEV_REQUESTS_SYMBOL]
    ? setTimeout(() => {
        console.warn(
          `[void] afterResponse callback still running 30s after ${scope.invocation.label ?? 'the response'}. Production stops it at 30s.`,
        );
      }, WAIT_UNTIL_CUTOFF_MS)
    : undefined;
  for (const callback of scope.callbacks.splice(0)) {
    startCallback(scope, callback);
  }
  // A callback can register another, which starts at once and joins `running`.
  while (scope.running.size > 0) {
    await Promise.all(scope.running);
  }
  clearTimeout(warning);
  scope.phase = 'done';
}

function startCallback(scope: RuntimeRequestScope, callback: AfterResponseCallback): void {
  const run: Promise<void> = Promise.resolve()
    .then(callback)
    .catch((error: unknown) => {
      if (scope.invocation.onCallbackError) {
        scope.invocation.onCallbackError(error);
        return;
      }
      const after = scope.invocation.label ? ` after ${scope.invocation.label}` : '';
      console.error(`[void] afterResponse callback failed${after}:`, error);
    })
    .finally(() => {
      scope.running.delete(run);
    });
  scope.running.add(run);
}
