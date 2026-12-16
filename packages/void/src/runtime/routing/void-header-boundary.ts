import { ACCESS_IDENTITY_BINDING, ACCESS_IDENTITY_HEADER_PREFIX, VoidHeader } from '@void/edge';
import { isAssertedVoidHeader, stripAtVoidEdge } from '@void/edge/void-header-strip';

/*
 * Where no Void dispatch stands in front of the app, the runtime deletes asserted headers itself
 * (record 0103). Every server entry uses these: the Worker's `createWorkerFetch`, the built Node
 * server and the Node dev server. Imports only `@void/edge`, so the Vite plugin can load it.
 */

const ORIGINAL_URL = VoidHeader.OriginalUrl.name.toLowerCase();

/**
 * Deletes the asserted headers (`Void-*`, `X-Void-Original-URL`, …) a client sent that no Void
 * dispatch stripped (record 0103). `__VOID_ACCESS_IDENTITY` says how much dispatch strips:
 *
 * - absent (native Cloudflare, dev, Node, prerender): nothing, so every asserted header goes;
 * - `'1'` (an older dispatch): only `Void-Access-*` and `X-Void-Original-URL`, which it also
 *   sets, so those stay and the rest go;
 * - `'2'` or later: every asserted header, so nothing goes.
 */
export function stripUntrustedVoidHeaders(request: Request, env: Record<string, unknown>): Request {
  const binding = env[ACCESS_IDENTITY_BINDING];
  if (binding !== undefined && binding !== '1') {
    return request;
  }
  const forged = [...request.headers.keys()].filter(
    (name) =>
      isAssertedVoidHeader(name, 'request') &&
      !(
        binding === '1' &&
        (name.startsWith(ACCESS_IDENTITY_HEADER_PREFIX) || name === ORIGINAL_URL)
      ),
  );
  if (forged.length === 0) {
    return request;
  }
  const headers = new Headers(request.headers);
  for (const name of forged) {
    headers.delete(name);
  }
  return new Request(request, { headers });
}

/**
 * Deletes asserted response headers, such as the runtime's `X-Void-No-Match` signal to dispatch,
 * when no dispatch sits in front to read and strip them. Behind any platform the runtime leaves
 * them, because dispatch reads them first.
 */
export function stripUntrustedVoidResponseHeaders(
  response: Response,
  env: Record<string, unknown>,
): Response {
  if (
    env[ACCESS_IDENTITY_BINDING] !== undefined ||
    ![...response.headers.keys()].some((name) => isAssertedVoidHeader(name, 'response'))
  ) {
    return response;
  }
  // The response's own headers may be immutable, as on a `fetch()` or Cache API response.
  const stripped = new Response(response.body, response);
  stripAtVoidEdge(stripped.headers, 'response');
  return stripped;
}
