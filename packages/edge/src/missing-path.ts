import { decodeFilePath, encodeFilePath } from './file-path.ts';
import { replaceCachePolicy } from './pages-protocol.ts';

/** What `Sec-Fetch-Dest` says when a browser opens a page, also inside another one. */
const PAGE_DESTINATIONS: ReadonlySet<string> = new Set([
  'document',
  'embed',
  'fencedframe',
  'frame',
  'iframe',
  'object',
]);

/**
 * Whether a request that nothing answers gets an HTML page: an SPA's shell, the 404 page or an error
 * page. A browser says what it needs the answer for, so an image, a script or a `fetch()` gets a
 * plain answer. Without that header the page is sent, as link previews and curl expect.
 */
export function requestsPage({ method, headers }: Request): boolean {
  return (
    (method === 'GET' || method === 'HEAD') &&
    PAGE_DESTINATIONS.has(headers.get('sec-fetch-dest') ?? 'document')
  );
}

export const isApiPath = (path: string): boolean => path === '/api' || path.startsWith('/api/');

/**
 * Whether a request that nothing answers gets the app's page for that. Below `/api`, only someone who
 * opens the URL in a browser does. `pathname` is where a rewrite led, when the request still has the
 * URL from before it.
 */
export const requestsMissingPage = (
  request: Request,
  pathname: string = new URL(request.url).pathname,
): boolean =>
  requestsPage(request) &&
  (!isApiPath(pathname) || request.headers.get('accept')?.includes('text/html') === true);

/** The files that answer a path nothing else answers. */
export type MissingPathPages = Readonly<{
  /** An SPA answers with its shell, `index.html`, and its own router takes over. */
  serveSpaFallback?: boolean | undefined;
  /** The app's `404.html` files, of which the closest to the path answers. */
  notFoundPages?: ReadonlyArray<string> | undefined;
}>;

/** Headers about an answer's bytes. The page has its own, and nothing else of it is for this URL. */
const BYTE_HEADERS = ['content-encoding', 'content-length', 'content-type', 'transfer-encoding'];
/** Validators of the app's own 404. */
const VALIDATORS = ['etag', 'last-modified'];

/**
 * Sends an HTML page in place of the app's 404, with the headers that rules and middleware set. A
 * deploy can add what is missing, so no cache may keep the page.
 */
export function replaceNotFound(notFound: Response, page: Response, status: number): Response {
  const response = new Response(page.body, { status, headers: notFound.headers });
  for (const name of [...BYTE_HEADERS, ...VALIDATORS]) {
    response.headers.delete(name);
  }
  for (const name of BYTE_HEADERS) {
    const value = page.headers.get(name);
    if (value !== null) {
      response.headers.set(name, value);
    }
  }
  replaceCachePolicy(response.headers, 'no-store');
  return response;
}

/** The app's page for a request that `requestsMissingPage()`, in place of `notFound`. */
export async function fetchMissingPathPage(
  assets: Readonly<{ fetch(request: Request): Promise<Response> }>,
  request: Request,
  notFound: Response,
  { serveSpaFallback, notFoundPages = [] }: MissingPathPages,
): Promise<Response | undefined> {
  const path = decodeFilePath(new URL(request.url).pathname);
  const file = serveSpaFallback
    ? '/index.html'
    : notFoundPages
        .filter((page) => path.startsWith(page.slice(0, -'404.html'.length)))
        .sort((a, b) => b.length - a.length)
        .at(0);
  if (file === undefined) {
    return undefined;
  }
  const target = new URL(encodeFilePath(file), request.url);
  const page = await assets.fetch(new Request(target, { method: request.method }));
  if (page.status !== 200) {
    return undefined;
  }
  const response = replaceNotFound(notFound, page, serveSpaFallback ? 200 : 404);
  response.headers.set('Content-Type', 'text/html; charset=utf-8');
  return response;
}
