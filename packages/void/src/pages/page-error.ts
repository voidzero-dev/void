/** A fresh error id, shaped like the hex part of a `cf-ray`. */
export function newPageErrorId(): string {
  // getRandomValues, unlike randomUUID, also works over plain HTTP away from localhost.
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// A global symbol, so every bundled copy of this module agrees on a request's id.
const REQUEST_ID = Symbol.for('void.pageErrorId');

/**
 * The id every error from one request shares: Cloudflare's `cf-ray`, so a report can be
 * found in Cloudflare's logs too, or a random id in dev and off Cloudflare.
 */
export function requestPageErrorId(request: Request): string {
  const holder = request as Request & { [REQUEST_ID]?: string };
  return (holder[REQUEST_ID] ??= request.headers.get('cf-ray') || newPageErrorId());
}
