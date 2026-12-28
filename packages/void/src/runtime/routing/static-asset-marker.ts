import type { Context } from 'hono';
import { watchResponse } from '../../pages/context-method.ts';

const SERVED_FILE_KEY = '__voidServedFile';

/** What describes a file's bytes, and how long to keep them. None of it holds for another response. */
const FILE_HEADERS = [
  'content-encoding',
  'content-length',
  'content-range',
  'etag',
  'cache-control',
];

type ServedFile = {
  /** The response of the ASSETS binding, which the binding knows the file by. */
  source: Response;
  /** The response that the context gets. */
  response: Response;
  /** Whether the context still has the file, and not a response that replaced it. */
  isSent: boolean;
  /** A rewrite's outer pass has the file of the request that it sent. */
  isRewritten: boolean;
  headers: ReadonlyArray<readonly [name: string, value: string | null]>;
};

const servedFiles = new WeakMap<Request, ServedFile>();

const servedFile = (c: Context): ServedFile | undefined =>
  c.get(SERVED_FILE_KEY) as ServedFile | undefined;

const hasSameBody = (one: Response, other: Response): boolean =>
  one === other || one.body === other.body;

/**
 * Follows the file through the context. Only something that assigns `c.res` can replace it. A header
 * that is set later makes Hono build another response around the same bytes, and reading a
 * `clone()` gives the response another stream, so comparing either at the end would miss the file.
 */
function followFile(c: Context, file: ServedFile): void {
  if (!servedFile(c)) {
    watchResponse(c, (assigned, before) => {
      const current = servedFile(c);
      if (current) {
        current.isSent =
          assigned !== undefined &&
          (hasSameBody(assigned, current.response) ||
            (current.isSent && before !== undefined && hasSameBody(assigned, before)));
      }
    });
  }
  c.set(SERVED_FILE_KEY, file);
  servedFiles.set(c.req.raw, file);
}

const fileHeaders = ({ headers }: Response): ServedFile['headers'] =>
  FILE_HEADERS.map((name) => [name, headers.get(name)]);

/** Records that a file answers this request. `source` is what the ASSETS binding returned for it. */
export function markStaticAsset(
  c: Context,
  response: Response,
  source: Response = response,
): Response {
  followFile(c, {
    source,
    response,
    isSent: false,
    isRewritten: false,
    headers: fileHeaders(response),
  });
  return response;
}

/** Records the file's headers again after a rule changed them. */
export function updateStaticAsset(c: Context): void {
  const file = servedFile(c);
  if (file) {
    file.headers = fileHeaders(c.res);
  }
}

/** Tells the pass that rewrote a request that its response is a file, for `sendsStaticAssetBody`. */
export function keepRewrittenAsset(c: Context, rewritten: Request, response: Response): void {
  const file = servedFiles.get(rewritten);
  if (file?.isSent) {
    followFile(c, { ...file, response, isSent: false, isRewritten: true });
  }
}

/** Tells a server which file answered, when the app got a copy of its request. */
export function keepServedFile(from: Request, to: Request): void {
  const file = servedFiles.get(from);
  if (file) {
    servedFiles.set(to, file);
  }
}

/** Records a file that is sent without the app. */
export function markServedFile(request: Request, source: Response): void {
  const headers = fileHeaders(source);
  servedFiles.set(request, { source, response: source, isSent: true, isRewritten: false, headers });
}

/** What the ASSETS binding returned for the file that a request got. */
export function findServedFile(request: Request): Response | undefined {
  const file = servedFiles.get(request);
  return file?.isSent ? file.source : undefined;
}

/**
 * True when the final response still sends the marked file's bytes with a success status. Later steps
 * may have changed its headers, such as auth making Cache-Control private or a rule adding a cookie,
 * which matters for caching but not for what the file holds.
 */
export function sendsStaticAssetBody(c: Context): boolean {
  return servedFile(c)?.isSent === true && [200, 206, 304].includes(c.res.status);
}

/**
 * Takes the file's own headers off an answer that replaced it, such as a refusal after `next()`:
 * Hono copies the headers of the response that was there before.
 */
export function dropReplacedFileHeaders(c: Context): void {
  const file = servedFile(c);
  if (!file || sendsStaticAssetBody(c)) {
    return;
  }
  for (const [name, value] of file.headers) {
    if (value !== null && c.res.headers.get(name) === value) {
      c.res.headers.delete(name);
    }
  }
  // Header rules run after this, and what they set is the answer's own.
  file.headers = [];
}

/**
 * True when the final response is still the marked file, with the Cache-Control it was served with
 * and no cookie added by later middleware.
 */
export function isUnchangedStaticAsset(c: Context): boolean {
  const file = servedFile(c);
  return (
    file !== undefined &&
    !file.isRewritten &&
    sendsStaticAssetBody(c) &&
    c.res.headers.get('cache-control') === new Map(file.headers).get('cache-control') &&
    !c.res.headers.has('set-cookie')
  );
}
