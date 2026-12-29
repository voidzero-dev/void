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

/** The names of the headers that a call has and its visitor doesn't, or with another value. */
function changedHeaders(headers: Headers, visitor: Headers | undefined): Array<string> {
  return [...headers.keys()].filter((name) => headers.get(name) !== visitor?.get(name));
}

/** Signs a call's `headers` in as its `visitor`, where the call has no credentials of its own. */
function forwardSignIn(visitor: Request, headers: Headers): void {
  const session = requestSessionCookies.get(visitor);
  if (session && !headers.has('cookie')) {
    headers.set('cookie', withSessionCookie(visitor.headers.get('cookie'), session));
  }
  // The token and the identity that dispatch verified name one user together.
  const ownAccess = [...headers.keys()].some(isAccessHeader);
  for (const [name, value] of visitor.headers) {
    if (isSignInHeader(name) && !headers.has(name) && !(ownAccess && isAccessHeader(name))) {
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
    const changed = changedHeaders(request.headers, store?.request.headers);
    // A room or job has no request to compare with, so a call from it is for nobody.
    const sameUser =
      !changed.some(isSignInHeader) && (store !== undefined || !readAuthState()?.user);
    // An app can sign a user in by any header.
    const sharesConnection =
      sameUser && changed.every((name) => name === 'accept' || name === 'content-type');
    if (store) {
      forwardSignIn(store.request, request.headers);
    }
    const appCall = readAppCallScope();
    const respond = async () => {
      if (appCall) {
        recordAppCallScope(localAppCallScope(appCall, sameUser));
      }
      return dispatch(request, store);
    };
    const call = () => openLocalRequest(respond, sharesConnection);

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
