import type { Context } from 'hono';
import { followBody } from './followed-body.ts';
import type { FollowedBody } from './followed-body.ts';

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
  body: FollowedBody;
  /** A rewrite's outer pass has the file of the request that it sent. */
  isRewritten: boolean;
  /** The path that the file answers at, which a rule that names `about.html` doesn't ask for. */
  path?: string;
  headers: ReadonlyArray<readonly [name: string, value: string | null]>;
};

const FILE_STATUSES = new Set([200, 206, 304]);

const servedFiles = new WeakMap<Request, ServedFile>();

const servedFile = (c: Context): ServedFile | undefined =>
  c.get(SERVED_FILE_KEY) as ServedFile | undefined;

function setServedFile(c: Context, file: ServedFile): void {
  c.set(SERVED_FILE_KEY, file);
  servedFiles.set(c.req.raw, file);
}

const fileHeaders = ({ headers }: Response): ServedFile['headers'] =>
  FILE_HEADERS.map((name) => [name, headers.get(name)]);

/**
 * Records that a file answers this request. `source` is what the ASSETS binding returned for it, and
 * `path` is where the file answers.
 */
export function markStaticAsset(
  c: Context,
  response: Response,
  source: Response = response,
  path?: string,
): Response {
  setServedFile(c, {
    source,
    body: followBody(c, response),
    isRewritten: false,
    path,
    headers: fileHeaders(response),
  });
  return response;
}

/** Where the file that answers this request has its URL. */
export const servedFilePath = (c: Context): string | undefined => servedFile(c)?.path;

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
  if (file?.body.isSent) {
    const body = followBody(c, response);
    setServedFile(c, { ...file, body, isRewritten: true, path: undefined });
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
  servedFiles.set(request, { source, body: { isSent: true }, isRewritten: false, headers });
}

/** What the ASSETS binding returned for the file that a request got. */
export function findServedFile(request: Request): Response | undefined {
  const file = servedFiles.get(request);
  return file?.body.isSent ? file.source : undefined;
}

/**
 * True when the final response still sends the marked file's bytes with a success status. Later steps
 * may have changed its headers, such as auth making Cache-Control private or a rule adding a cookie,
 * which matters for caching but not for what the file holds.
 */
export function sendsStaticAssetBody(c: Context): boolean {
  return servedFile(c)?.body.isSent === true && FILE_STATUSES.has(c.res.status);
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
  // Without a body, as for HEAD, this can be a copy of the file's response.
  if (c.res.body === null && FILE_STATUSES.has(c.res.status)) {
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
