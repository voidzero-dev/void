import type { AsyncLocalStorage } from 'node:async_hooks';
import { isAccessHeader, isSignInHeader } from '@void/edge';
import { localAppCallScope, readAppCallScope, recordAppCallScope } from '../app-call/state.ts';
import { requestSessionCookies, withSessionCookie } from '../auth/response.ts';
import { readAuthState } from '../auth/state.ts';
import { openLocalRequest } from '../request-scope.ts';
import { readBodyInRequest } from '../response-body.ts';
import { createRouteFetch } from './fetch.ts';
import type { UntypedFetchOptions } from './fetch.ts';
export { FetchError } from './fetch-error.ts';

/**
 * `init` with a body that runs code of the caller, a stream or an async generator, read in the
 * caller's request. The called route reads it, and would run that code for its own user.
 */
function withCallerBody(init: RequestInit | undefined): RequestInit | undefined {
  const body = init?.body;
  if (typeof body !== 'object' || body === null || !(Symbol.asyncIterator in body)) {
    return init;
  }
  return Object.assign({}, init, {
    body: readBodyInRequest(new Response(body)).body,
    duplex: 'half',
  });
}

/**
 * Signs a call's `headers` in as its `visitor`, where the call has no credentials of its own. The
 * visitor's session and Access identity name one person, so a call with another Access identity gets
 * neither.
 */
function forwardSignIn(visitor: Request, headers: Headers, ignoresVisitor = false): void {
  const isForOther = [...headers].some(
    ([name, value]) => isAccessHeader(name) && visitor.headers.get(name) !== value,
  );
  if (ignoresVisitor || isForOther) {
    const authorization = visitor.headers.get('authorization');
    if (authorization !== null && !headers.has('authorization')) {
      headers.set('authorization', authorization);
    }
    return;
  }
  const session = requestSessionCookies.get(visitor);
  if (session && !headers.has('cookie')) {
    headers.set('cookie', withSessionCookie(visitor.headers.get('cookie'), session));
  }
  for (const [name, value] of visitor.headers) {
    if (isSignInHeader(name) && !headers.has(name)) {
      headers.set(name, value);
    }
  }
}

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
    const url = new URL(String(input), origin);

    // External base URLs use real HTTP and must not inherit the visitor's credentials.
    if (url.origin !== origin) {
      return globalThis.fetch(new Request(url, init));
    }

    const request = new Request(url, withCallerBody(init));
    const caller = readAuthState();
    // A room or job has no request to pass on, so a call from it is for nobody.
    const sameUser =
      !caller?.ignoresVisitor &&
      (store !== undefined || !caller?.user) &&
      [...request.headers].every(
        ([name, value]) => !isSignInHeader(name) || store?.request.headers.get(name) === value,
      );
    if (store) {
      forwardSignIn(store.request, request.headers, caller?.ignoresVisitor);
    }
    const appCall = readAppCallScope();
    const respond = async () => {
      if (appCall) {
        recordAppCallScope(localAppCallScope(appCall, sameUser));
      }
      return dispatch(request, store);
    };
    const call = () => openLocalRequest(respond);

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
        const answer = store ? requestContext.run({ ...store, request }, call) : call();
        answer.then(resolve, reject);
        // Nobody reads an answer that comes too late, so end the call here.
        answer
          .then((response) => (signal.aborted ? response.body?.cancel(signal.reason) : undefined))
          .catch(() => {});
      });
    } finally {
      if (abort) {
        signal.removeEventListener('abort', abort);
      }
    }
  });
}
