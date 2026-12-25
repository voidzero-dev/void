import { VoidHeader } from '@void/edge';

/** The status text of a 404 from the Node dev server's asset lookup, when Vite answers after the app. */
export const FILE_IN_VITE = 'In Vite';

/** A `GET` or `HEAD` whose last path segment has an extension: `/a/b.js`, but not `/a/.b/c`. */
function asksForFile(method: string, path: string): boolean {
  return (method === 'GET' || method === 'HEAD') && /[^/]\.[^/]+$/.test(path);
}

/** Whether a request is for a file in the client build's folder, which a page with a parameter leaves alone. */
export function isBuildFile(method: string, path: string, assetsPath: string | undefined): boolean {
  return assetsPath !== undefined && path.startsWith(assetsPath) && asksForFile(method, path);
}

/**
 * Whether a page loads a URL as a module, style or image. The browser names the kind, except on
 * plain HTTP to another host, where only the referring page tells it from a direct request.
 */
export function isPageResource({ headers, method, url }: Request): boolean {
  const kind = headers.get('Sec-Fetch-Dest');
  return (
    asksForFile(method, new URL(url).pathname) &&
    (kind ? kind !== 'empty' : headers.has('Referer')) &&
    !headers.get('Accept')?.includes('text/html') &&
    !headers.has(VoidHeader.Pages.name)
  );
}
