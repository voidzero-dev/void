import type { Context } from 'hono';

const STATIC_ASSET_KEY = '__voidStaticAsset';
const REWRITTEN_ASSET_KEY = '__voidRewrittenAsset';

/** What describes a file's bytes, and how long to keep them. None of it holds for another answer. */
const FILE_HEADERS = [
  'content-encoding',
  'content-length',
  'content-range',
  'etag',
  'cache-control',
];

type StaticAssetMark = {
  policy: string;
  body: ReadableStream | null;
  headers: Array<[name: string, value: string | null]>;
};

/** The file each request got. A rewrite's outer pass only knows the request it sent. */
const servedFiles = new WeakMap<Request, StaticAssetMark>();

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
    headers: FILE_HEADERS.map((name) => [name, response.headers.get(name)]),
  };
  c.set(STATIC_ASSET_KEY, mark);
  servedFiles.set(c.req.raw, mark);
  return response;
}

/** Tells the pass that rewrote a request that the answer is a file, for `sendsStaticAssetBody`. */
export function keepRewrittenAsset(c: Context, rewritten: Request): void {
  const mark = servedFiles.get(rewritten);
  if (mark) {
    c.set(REWRITTEN_ASSET_KEY, mark);
    servedFiles.set(c.req.raw, mark);
  }
}

/**
 * True when the final response still sends the marked file's bytes: a success status and the
 * same body. Later steps may have changed its headers, such as auth making Cache-Control
 * private or a rule adding a cookie, which matters for caching but not for what the file holds.
 */
export function sendsStaticAssetBody(c: Context): boolean {
  const mark = servedFile(c);
  return mark !== undefined && [200, 206, 304].includes(c.res.status) && c.res.body === mark.body;
}

function servedFile(c: Context): StaticAssetMark | undefined {
  return (c.get(STATIC_ASSET_KEY) ?? c.get(REWRITTEN_ASSET_KEY)) as StaticAssetMark | undefined;
}

/**
 * Takes the file's own headers off an answer that replaced it, such as a refusal after `next()`:
 * Hono copies the headers of the response that was there before.
 */
export function dropReplacedFileHeaders(c: Context): void {
  const mark = servedFile(c);
  if (!mark || sendsStaticAssetBody(c)) {
    return;
  }
  const replaced = ![200, 206, 304].includes(c.res.status);
  for (const [name, value] of mark.headers) {
    // Middleware that only rewrites the file's text keeps how it was encoded and is cached.
    const describesBytes = name !== 'cache-control' && name !== 'content-encoding';
    if (value !== null && (replaced || describesBytes) && c.res.headers.get(name) === value) {
      c.res.headers.delete(name);
    }
  }
  // Header rules run after this, and what they set is the answer's own.
  c.set(STATIC_ASSET_KEY, undefined);
  c.set(REWRITTEN_ASSET_KEY, undefined);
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
