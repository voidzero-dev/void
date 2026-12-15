/**
 * Request-scoped state and after-response work, as app code sees it.
 *
 * Page modules import from `void` beside their loaders, so this module also loads in the
 * browser and must stay free of server-only imports. The scope itself, built on
 * AsyncLocalStorage, lives in `request-scope.ts`, which installs the functions below on
 * `globalThis` when it loads. Only it can open a request, so without it there is none.
 */

/** A value that lives for one request. */
export interface RequestLocal<T> {
  /** This request's value. Runs `init` on the first read. Throws outside a request. */
  get(): T;
  /** Replaces this request's value. Throws outside a request. */
  set(value: T): void;
}

export type AfterResponseCallback = () => void | Promise<void>;

/** @internal What `request-scope.ts` provides to this module. */
export type RequestLocalRuntime = {
  read<T>(caller: string, local: RequestLocal<T>, init: () => T): T;
  write<T>(caller: string, local: RequestLocal<T>, value: T): void;
  afterResponse(callback: AfterResponseCallback): void;
};

/** @internal Change the key when the runtime's shape changes. */
export const REQUEST_LOCAL_RUNTIME_SYMBOL: unique symbol = Symbol.for(
  'void.requestLocalRuntime.v1',
);
const shared = globalThis as { [REQUEST_LOCAL_RUNTIME_SYMBOL]?: RequestLocalRuntime };

/** @internal The error for a request local or callback used with no request running. */
export function outsideRequestError(caller: string): Error {
  return new Error(
    `${caller} ran outside a request. Requests begin when Void receives an HTTP request, ` +
      'cron run, queue batch, email, WebSocket message or Durable Object call. In tests, ' +
      'call it inside testEnv.run().',
  );
}

function runtime(caller: string): RequestLocalRuntime {
  const installed = shared[REQUEST_LOCAL_RUNTIME_SYMBOL];
  if (!installed) {
    throw outsideRequestError(caller);
  }
  return installed;
}

/** Create a value that lives for one request. Declare it once, at module scope. */
export function requestLocal<T>(init: () => T): RequestLocal<T> {
  const local: RequestLocal<T> = {
    get() {
      return runtime('requestLocal.get()').read('requestLocal.get()', local, init);
    },
    set(value) {
      runtime('requestLocal.set()').write('requestLocal.set()', local, value);
    },
  };
  return local;
}

/**
 * Run `callback` once this request's response is done: after the last byte of the
 * body is sent, the client disconnects, or the handler throws. Outside HTTP, it runs
 * once the handler settles. Throws outside a request.
 */
export function afterResponse(callback: AfterResponseCallback): void {
  runtime('afterResponse()').afterResponse(callback);
}
