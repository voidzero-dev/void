/** A fresh error id, shaped like the hex part of a `cf-ray`. */
export function newPageErrorId(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 16);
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
