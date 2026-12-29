import {
  currentRequestResources,
  requestLocal,
  sharedRequestLocal,
} from '../runtime/request-local.ts';
import type { RequestLocal } from '../runtime/request-local.ts';

/**
 * The nonce of the page this request renders, as a request local. A request local is keyed
 * by its own identity, and the adapters' copy of this module can be a different instance
 * from the runtime's (Vite's SSR module runner beside the bundled runtime), so every copy
 * shares the one local under this `Symbol.for` key.
 */
const PAGE_NONCE_SYMBOL: unique symbol = Symbol.for('void.pageNonce.v2');
const shared = globalThis as { [PAGE_NONCE_SYMBOL]?: RequestLocal<string | undefined> };
shared[PAGE_NONCE_SYMBOL] ??= requestLocal<string | undefined>(() => undefined);
const pageNonceLocal = sharedRequestLocal(shared[PAGE_NONCE_SYMBOL], () => undefined);

/**
 * @internal Record the nonce the page renders with, for `useNonce()` on the server. A
 * request has one nonce, which rewrites and fallbacks keep, so every page it renders
 * records the same value.
 */
export function setPageNonce(nonce: string): void {
  pageNonceLocal.set(nonce);
}

/**
 * @internal What `useNonce()` returns in every adapter. On the server, it is the nonce of
 * the page this request renders, or `undefined` outside a request. In the browser, it is
 * read from the `<meta property="csp-nonce">` tag Void renders when the request has one
 * (Vite's client and preload helper read the same tag). Browsers blank the `nonce`
 * attribute once the page loads, but the property keeps it.
 */
export function pageNonce(): string | undefined {
  if (typeof document === 'undefined') {
    return currentRequestResources() ? pageNonceLocal.get() : undefined;
  }
  return document.querySelector<HTMLMetaElement>('meta[property=csp-nonce]')?.nonce || undefined;
}
