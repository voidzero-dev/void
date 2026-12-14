import type { BetterAuthOptions } from 'better-auth';

const SESSION_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The part of Better Auth's context that matches origins against `trustedOrigins`. */
export type TrustedOriginContext = {
  isTrustedOrigin(url: string, settings?: { allowRelativePaths: boolean }): boolean;
};

// An http page never counts for an https request. An https page counts for an
// http request on the same host: Vite HTTPS dev and preview hand WebSocket
// upgrades to the Worker with an http:// URL.
function isRequestOrigin(origin: string, requestUrl: string): boolean {
  try {
    const from = new URL(origin);
    const to = new URL(requestUrl);
    return from.host === to.host && (from.protocol === to.protocol || from.protocol === 'https:');
  } catch {
    return false;
  }
}

/**
 * True when the request may use and change the signed-in session: a safe
 * method, or a request from its own origin or one Better Auth trusts.
 * `context` is only awaited when the configured origins must be checked.
 */
export async function isTrustedRequestOrigin(
  request: Request,
  options: BetterAuthOptions,
  context: TrustedOriginContext | PromiseLike<TrustedOriginContext>,
): Promise<boolean> {
  const headers = request.headers;
  if (
    SESSION_SAFE_METHODS.has(request.method) &&
    headers.get('upgrade')?.toLowerCase() !== 'websocket'
  ) {
    return true;
  }
  const origin = headers.get('origin');
  if (!origin || isRequestOrigin(origin, request.url)) {
    return true;
  }
  if (origin === 'null' && headers.get('sec-fetch-site') === 'same-origin') {
    return true;
  }

  // Better Auth skips its origin check when CSRF checks are off, and treats
  // `disableOriginCheck: true` the same way while `disableCSRFCheck` is unset.
  const advanced = options.advanced;
  if (
    advanced?.disableCSRFCheck === true ||
    (advanced?.disableOriginCheck === true && advanced.disableCSRFCheck === undefined)
  ) {
    return true;
  }

  const resolved = await context;
  if (resolved.isTrustedOrigin(origin, { allowRelativePaths: false })) {
    return true;
  }
  // The function form is evaluated per request by Better Auth, while the
  // context list was built once without a request. `isTrustedOrigin` matches
  // against `this.trustedOrigins`, so reuse it to keep wildcard patterns.
  const trustedOrigins = options.trustedOrigins;
  if (typeof trustedOrigins === 'function') {
    const requestOrigins = (await trustedOrigins(request)).filter((value): value is string =>
      Boolean(value),
    );
    if (
      resolved.isTrustedOrigin.call({ trustedOrigins: requestOrigins }, origin, {
        allowRelativePaths: false,
      })
    ) {
      return true;
    }
  }

  return false;
}
