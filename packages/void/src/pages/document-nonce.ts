/**
 * The page's CSP nonce in the browser, from the `<meta property="csp-nonce">` tag Void
 * renders when the request has one (Vite's client and preload helper read the same tag).
 * Browsers blank the `nonce` attribute once the page loads, but the property keeps it.
 */
export function documentNonce(): string | undefined {
  return document.querySelector<HTMLMetaElement>('meta[property=csp-nonce]')?.nonce || undefined;
}
