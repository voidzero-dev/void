import type { Context } from 'hono';

const STATIC_ASSET_KEY = '__voidStaticAsset';
const REWRITTEN_ASSET_BODY_KEY = '__voidRewrittenAssetBody';

type StaticAssetMark = { policy: string; body: ReadableStream | null };

/** The file body each request got. A rewrite's outer pass only knows the request it sent. */
const servedBodies = new WeakMap<Request, ReadableStream | null>();

/**
 * Records that the fallback answered with a file from the ASSETS binding: the
 * Cache-Control it carried and its body stream. The value lives on the
 * context, not on the response object: `c.header()` after the handler rebuilds
 * `c.res`, so a response identity check would miss the file. The rebuild keeps
 * the body stream, while a middleware that swaps the body does not.
 */
export function markStaticAsset(c: Context, response: Response): Response {
  const mark: StaticAssetMark = {
    policy: response.headers.get('cache-control') ?? '',
    body: response.body,
  };
  c.set(STATIC_ASSET_KEY, mark);
  servedBodies.set(c.req.raw, response.body);
  return response;
}

/** Tells the pass that rewrote a request that the answer is a file, for `sendsStaticAssetBody`. */
export function keepRewrittenAsset(c: Context, rewritten: Request): void {
  const body = servedBodies.get(rewritten);
  if (body !== undefined) {
    c.set(REWRITTEN_ASSET_BODY_KEY, body);
    servedBodies.set(c.req.raw, body);
  }
}

/**
 * True when the final response still sends the marked file's bytes: a success status and the
 * same body. Later steps may have changed its headers, such as auth making Cache-Control
 * private or a rule adding a cookie, which matters for caching but not for what the file holds.
 */
export function sendsStaticAssetBody(c: Context): boolean {
  const mark = c.get(STATIC_ASSET_KEY) as StaticAssetMark | undefined;
  const body = mark
    ? mark.body
    : (c.get(REWRITTEN_ASSET_BODY_KEY) as ReadableStream | null | undefined);
  return body !== undefined && [200, 206, 304].includes(c.res.status) && c.res.body === body;
}

/**
 * True when the final response is still the marked file: a success status, the
 * same body and Cache-Control the fallback served, and no cookie added by
 * later middleware.
 */
export function isUnchangedStaticAsset(c: Context): boolean {
  const mark = c.get(STATIC_ASSET_KEY) as StaticAssetMark | undefined;
  return (
    mark !== undefined &&
    [200, 206, 304].includes(c.res.status) &&
    c.res.body === mark.body &&
    (c.res.headers.get('cache-control') ?? '') === mark.policy &&
    !c.res.headers.has('set-cookie')
  );
}
