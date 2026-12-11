export const PRERENDER_ROUTES_DIR = '__void/prerendered';
export const PRERENDER_ROUTES_MANIFEST: string = `/${PRERENDER_ROUTES_DIR}/manifest.json`;
export const PRERENDER_ROUTE_HEADER = 'x-void-prerender-route';
export const PRERENDER_ROUTE_HEADERS = 'x-void-prerender-response-headers';

export type PrerenderRoutePath = { path: string; route: string };
export type PrerenderRouteManifest = Record<
  string,
  { route: string; digest: string; headers: Array<[string, string]> }
>;

export function normalizePrerenderPath(value: unknown, source: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${source}: expected a pathname string.`);
  }
  if (!value.startsWith('/') || value.startsWith('//')) {
    throw new TypeError(`${source}: ${JSON.stringify(value)} must start with a single "/".`);
  }
  if (/[?#]/.test(value)) {
    throw new TypeError(
      `${source}: ${JSON.stringify(value)} cannot include a query string or fragment.`,
    );
  }
  const path = new URL(`http://localhost${value}`).pathname;
  if (path.startsWith('//')) {
    throw new TypeError(
      `${source}: ${JSON.stringify(value)} resolves to a path starting with "//".`,
    );
  }
  if (isPrerenderAssetPath(path)) {
    throw new TypeError(`${source}: ${JSON.stringify(value)} is reserved for Void's build output.`);
  }
  return path;
}

export function normalizePrerenderPaths(values: unknown, source: string): Array<string> {
  if (!Array.isArray(values)) {
    throw new TypeError(`${source} must be an array of pathname strings.`);
  }
  return Array.from(values, (value: unknown, index) =>
    normalizePrerenderPath(value, `${source}[${index}]`),
  );
}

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
