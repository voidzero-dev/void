import { isApiPath, matchLiteralPattern, requestsPage, VoidHeader } from '@void/edge';

/** The status text of a 404 from the Node dev server's asset lookup, when Vite answers after the app. */
export const FILE_IN_VITE = 'In Vite';

/** URLs that only Vite answers. The app gets them on a subdomain. */
export const VITE_URLS: ReadonlyArray<string> = [
  '/@vite/*',
  '/@id/*',
  '/@fs/*',
  '/@react-refresh',
  '/@solid-refresh',
  '/@svelte/*',
  '/node_modules/*',
  '/__uno.css',
];
export const isViteUrl = (pathname: string): boolean =>
  VITE_URLS.some((pattern) => matchLiteralPattern(pattern, pathname));

/**
 * Whether a page loads a URL as a module, style, image or data. The browser names the kind, except
 * on plain HTTP to another host, where only the referring page tells it from a direct request. Vite
 * may know the file, which has an extension, and the app has no list of them.
 */
export function isPageResource(request: Request): boolean {
  const { headers, method, url } = request;
  const kind = headers.get('Sec-Fetch-Dest');
  const { pathname } = new URL(url);
  return (
    (method === 'GET' || method === 'HEAD') &&
    (/[^/]\.[^/]+$/.test(pathname) || isViteUrl(pathname)) &&
    (kind ? !requestsPage(request) : headers.has('Referer')) &&
    !headers.get('Accept')?.includes('text/html') &&
    !headers.has(VoidHeader.Pages.name)
  );
}

/** Whether the browser loads a module script, an import of one or a worker. */
export function isModuleImport({ headers, method }: Request): boolean {
  const kind = headers.get('Sec-Fetch-Dest');
  return (
    (method === 'GET' || method === 'HEAD') &&
    (/work(?:er|let)$/.test(kind ?? '') ||
      (kind === 'script' && headers.get('Sec-Fetch-Mode') === 'cors'))
  );
}

/** Whether a request gets an HTML error page. A client of an API never does. */
export const requestsErrorPage = (request: Request): boolean =>
  !isApiPath(new URL(request.url).pathname) && requestsPage(request);
