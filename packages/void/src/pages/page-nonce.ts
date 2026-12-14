/**
 * Where the server keeps the nonce of the page it is rendering: a request local that
 * `pages/nonce.ts` creates. It lives on `globalThis` under a `Symbol.for` key so the
 * adapters' copy of this module, which must stay free of server imports, can read it.
 */
export const PAGE_NONCE_SYMBOL: unique symbol = Symbol.for('void.pageNonce.v1');

/** @internal The request store's reader for the page's nonce. */
export type PageNonceSlot = { read(): string | undefined };

/**
 * @internal What `useNonce()` returns in every adapter. On the server, it is the nonce of
 * the page this request renders, from the request store. In the browser, it is read from
 * the `<meta property="csp-nonce">` tag Void renders when the request has one (Vite's
 * client and preload helper read the same tag). Browsers blank the `nonce` attribute once
 * the page loads, but the property keeps it.
 */
export function pageNonce(): string | undefined {
  if (typeof document === 'undefined') {
    return (globalThis as { [PAGE_NONCE_SYMBOL]?: PageNonceSlot })[PAGE_NONCE_SYMBOL]?.read();
  }
  return document.querySelector<HTMLMetaElement>('meta[property=csp-nonce]')?.nonce || undefined;
}
