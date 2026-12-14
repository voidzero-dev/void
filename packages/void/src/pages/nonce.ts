import type { Context } from 'hono';
import { requestLocal } from '../runtime/request-local.ts';
import { peekRequestLocal } from '../runtime/request-scope.ts';
import { PAGE_NONCE_SYMBOL } from './page-nonce.ts';
import type { PageNonceSlot } from './page-nonce.ts';

/** Set by Hono's `secureHeaders` when the app's CSP lists its `NONCE`, or by `csp`. */
export function requestNonce(c: Context): string | undefined {
  return c.get('secureHeadersNonce');
}

type PageNonceStore = PageNonceSlot & { set(nonce: string | undefined): void };

const shared = globalThis as { [PAGE_NONCE_SYMBOL]?: PageNonceStore };
shared[PAGE_NONCE_SYMBOL] ??= (() => {
  const local = requestLocal<string | undefined>(() => undefined);
  return { read: () => peekRequestLocal(local), set: (nonce) => local.set(nonce) };
})();
const pageNonceStore: PageNonceStore = shared[PAGE_NONCE_SYMBOL];

/**
 * Record the nonce the page renders with, for `useNonce()` on the server. Rewrites and
 * fallbacks share the request, so the last page rendered wins, which is the one sent.
 */
export function setPageNonce(nonce: string | undefined): void {
  pageNonceStore.set(nonce);
}
