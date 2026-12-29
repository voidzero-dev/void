import type { AsyncLocalStorage } from 'node:async_hooks';
import { localAppCallScope, readAppCallScope, recordAppCallScope } from '../app-call/state.ts';
import { openLocalRequest } from '../request-scope.ts';
import { readBodyInRequest } from '../response-body.ts';
import { createRouteFetch } from './fetch.ts';
import type { UntypedFetchOptions } from './fetch.ts';
export { FetchError } from './fetch-error.ts';

/**
 * Keep local calls in the app while using the browser client's request and error handling. Each one
 * is a request of its own (`openLocalRequest()`), for the visitor unless it brings other credentials.
 *
 * `getRequestContext` runs at the call. A file that loads with the app, such as middleware, can
 * import `void/client`, and then this runs before the app has created its context.
 */
export function createServerFetch<Context extends { request: Request }>(
  dispatch: (request: Request, context: Context | undefined) => Response | Promise<Response>,
  getRequestContext: () => AsyncLocalStorage<Context>,
  fallbackOrigin: string,
): (path: string, options?: UntypedFetchOptions) => Promise<unknown> {
  return createRouteFetch(async (input, init) => {
    const requestContext = getRequestContext();
    const store = requestContext.getStore();
    const origin = store ? new URL(store.request.url).origin : fallbackOrigin;
    const request = new Request(new URL(String(input), origin), init);

    // External base URLs use real HTTP and must not inherit the visitor's credentials.
    if (new URL(request.url).origin !== origin) {
      return globalThis.fetch(request);
    }

    let sameUser = true;
    for (const name of ['cookie', 'authorization']) {
      const value = store?.request.headers.get(name) ?? null;
      if (value && !request.headers.has(name)) {
        request.headers.set(name, value);
      }
      sameUser &&= request.headers.get(name) === value;
    }
    const appCall = readAppCallScope();
    const respond = async () => {
      if (appCall) {
        recordAppCallScope(localAppCallScope(appCall, sameUser));
      }
      return readBodyInRequest(await dispatch(request, store));
    };
    const call = () => openLocalRequest(respond, sameUser);

    // app.fetch() does not observe cancellation itself. Race dispatch against the
    // signal supplied by ofetch (including its timeout), and forward it to handlers.
    const signal = request.signal;
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    try {
      return await new Promise<Response>((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        // Until the app sets the context itself, and while the body is read after that.
        (store ? requestContext.run({ ...store, request }, call) : call()).then(resolve, reject);
      });
    } finally {
      if (abort) {
        signal.removeEventListener('abort', abort);
      }
    }
  });
}
