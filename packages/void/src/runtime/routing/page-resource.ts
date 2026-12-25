import { VoidHeader } from '@void/edge';

/** The status text of a 404 from the Node dev server's asset lookup, when Vite answers after the app. */
export const FILE_IN_VITE = 'In Vite';

/**
 * Whether a page loads a URL as a module, style or image. The browser names the kind, except on
 * plain HTTP to another host, where only the referring page tells it from a direct request. Vite may
 * know the file, which has an extension, and the app has no list of them.
 */
export function isPageResource({ headers, method, url }: Request): boolean {
  const kind = headers.get('Sec-Fetch-Dest');
  return (
    (method === 'GET' || method === 'HEAD') &&
    /[^/]\.[^/]+$/.test(new URL(url).pathname) &&
    (kind ? kind !== 'empty' : headers.has('Referer')) &&
    !headers.get('Accept')?.includes('text/html') &&
    !headers.has(VoidHeader.Pages.name)
  );
}
