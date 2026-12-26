import { requestsPage, VoidHeader } from '@void/edge';

/** The status text of a 404 from the Node dev server's asset lookup, when Vite answers after the app. */
export const FILE_IN_VITE = 'In Vite';

/**
 * Whether a page loads a URL as a module, style or image. The browser names the kind, except on
 * plain HTTP to another host, where only the referring page tells it from a direct request. Vite may
 * know the file, which has an extension, and the app has no list of them.
 */
export function isPageResource(request: Request): boolean {
  const { headers, method, url } = request;
  const kind = headers.get('Sec-Fetch-Dest');
  return (
    (method === 'GET' || method === 'HEAD') &&
    /[^/]\.[^/]+$/.test(new URL(url).pathname) &&
    (kind ? kind !== 'empty' && !requestsPage(request) : headers.has('Referer')) &&
    !headers.get('Accept')?.includes('text/html') &&
    !headers.has(VoidHeader.Pages.name)
  );
}

const isApiRequest = ({ url }: Request): boolean => /^\/api(?:\/|$)/.test(new URL(url).pathname);

/** Whether a request gets an HTML error page. A client of an API never does. */
export const requestsErrorPage = (request: Request): boolean =>
  !isApiRequest(request) && requestsPage(request);

/**
 * Whether a request with a 404 gets the app's page for a missing path. When a route answered 404
 * itself, and below `/api`, only someone who opens the URL in a browser does.
 */
export const requestsMissingPage = (request: Request, isAnswered: boolean): boolean =>
  requestsPage(request) &&
  (!(isAnswered || isApiRequest(request)) ||
    request.headers.get('accept')?.includes('text/html') === true);
