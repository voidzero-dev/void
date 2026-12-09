export const PRERENDER_ROUTES_DIR = '__void/prerendered';
export const PRERENDER_ROUTES_MANIFEST: string = `/${PRERENDER_ROUTES_DIR}/manifest.json`;
export const PRERENDER_ROUTE_HEADER = 'x-void-prerender-route';
export const PRERENDER_ROUTE_HEADERS = 'x-void-prerender-response-headers';

export type PrerenderRoutePath = { path: string; route: string };
export type PrerenderRouteManifest = Record<
  string,
  { route: string; digest: string; headers: Array<[string, string]> }
>;

export function isPrerenderAssetPath(pathname: string): boolean {
  let path = pathname;
  if (path.includes('%') || path.includes('//')) {
    try {
      path = decodeURIComponent(path);
    } catch {
      // A malformed escape doesn't change the literal path prefix.
    }
    path = new URL('http://localhost' + path.replaceAll('\\', '/').replaceAll(/\/+/g, '/'))
      .pathname;
  }
  // Node's asset directory may be on a case-insensitive filesystem.
  const lowercase = path.toLowerCase();
  return (
    lowercase === `/${PRERENDER_ROUTES_DIR}` || lowercase.startsWith(`/${PRERENDER_ROUTES_DIR}/`)
  );
}
