import type { Context } from 'hono';

/** Set by Hono's `secureHeaders` when the app's CSP lists its `NONCE`, or by `csp`. */
export function requestNonce(c: Context): string | undefined {
  return c.get('secureHeadersNonce');
}
