import { decodeFilePath } from './deploy-files.ts';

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
export function requestsPage({ method, url, headers }: Request): boolean {
  const { pathname } = new URL(url);
  return (
    (method === 'GET' || method === 'HEAD') &&
    pathname !== '/api' &&
    !pathname.startsWith('/api/') &&
    PAGE_DESTINATIONS.has(headers.get('sec-fetch-dest') ?? 'document')
  );
}

/** The files that answer a path nothing else answers. */
export type MissingPathPages = Readonly<{
  /** An SPA answers with its shell, `index.html`, and its own router takes over. */
  serveSpaFallback?: boolean | undefined;
  /** The app's `404.html` files, of which the closest to the path answers. */
  notFoundPages?: ReadonlyArray<string> | undefined;
}>;

// These describe the app's own 404, not the page that replaces it.
const REPLACED_HEADERS = new Set([
  'cache-control',
  'content-encoding',
  'content-length',
  'content-type',
  'etag',
  'last-modified',
  'transfer-encoding',
]);

/**
 * Sends an HTML page in place of the app's 404, with the headers that rules and middleware set. A
 * deploy can add what is missing, so no cache may keep the page.
 */
export function replaceNotFound(notFound: Response, page: Response, status: number): Response {
  const response = new Response(page.body, { status, headers: page.headers });
  response.headers.set('Cache-Control', 'no-store');
  for (const [name, value] of notFound.headers) {
    if (name === 'set-cookie') {
      // A cookie from `public/_headers` can be on the page already.
      if (!page.headers.getSetCookie().includes(value)) {
        response.headers.append(name, value);
      }
    } else if (!REPLACED_HEADERS.has(name)) {
      response.headers.set(name, value);
    }
  }
  return response;
}

/** The app's page for a request that `requestsPage()`, in place of `notFound`. */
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
  const target = new URL(file.split('/').map(encodeURIComponent).join('/'), request.url);
  const page = await assets.fetch(new Request(target, { method: request.method }));
  if (page.status !== 200) {
    return undefined;
  }
  const response = replaceNotFound(notFound, page, serveSpaFallback ? 200 : 404);
  response.headers.set('Content-Type', 'text/html; charset=utf-8');
  return response;
}
