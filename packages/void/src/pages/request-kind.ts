import type { Context } from 'hono';

/**
 * Sent by the prerender runner when it fetches a page-data file. Like a prefetch,
 * the answer resolves deferred props inline; unlike one, the file serves client
 * navigations, so the loader sees a client navigation.
 */
export const PAGES_PRERENDER_HEADER = 'X-VoidPages-Prerender';

// Requests whose loader or middleware asked how the page was requested.
const kindReaders = new WeakSet<Context>();

/**
 * A request for page data from the Pages client: a navigation, a prefetch, or a
 * page action it submitted. Not the same as `c.isPageRequest()`, which a full
 * page load also answers.
 */
export function isPageDataRequest(c: Context): boolean {
  return c.req.header('X-VoidPages') === 'true';
}

/** Whether the Pages client sent this page-data request to prefetch the page. */
function isPagesPrefetch(c: Context): boolean {
  return isPageDataRequest(c) && c.req.header('Purpose')?.trim().toLowerCase() === 'prefetch';
}

/** Whether a page-data answer resolves deferred props inline instead of streaming them. */
export function resolvesDeferredInline(c: Context): boolean {
  return isPagesPrefetch(c) || c.req.header(PAGES_PRERENDER_HEADER) === 'true';
}

/** Adds a header's name to `Vary`. It appends, which a stored copy tells from an app's own value. */
export function varyOn(c: Context, name: string): void {
  const vary = c.res.headers.get('Vary');
  const names = vary?.split(',').map((value) => value.trim().toLowerCase()) ?? [];
  if (!names.includes('*') && !names.includes(name.toLowerCase())) {
    c.header('Vary', name, { append: true });
  }
}

/** On a request that renders no page, all three methods answer `false` and change nothing. */
export function installRequestKindDefaults(c: Context): void {
  c.isPageRequest = () => false;
  c.isClientNavigation = () => false;
  c.isPrefetch = () => false;
}

/**
 * Installs the request kind for a request that `isPageRequest` says renders a
 * page. Global middleware, the page's handler middleware, its loader and its
 * action all get these answers. A read is recorded on the request, so a full
 * page load whose answer depended on it keeps its data out of navigations.
 */
export function installPageRequestKind(c: Context, isPageRequest: () => boolean): void {
  c.isPageRequest = isPageRequest;
  c.isClientNavigation = () => {
    if (!isPageRequest()) {
      return false;
    }
    kindReaders.add(c);
    // The response already varies on the Pages request header.
    return isPageDataRequest(c);
  };
  c.isPrefetch = () => {
    if (!isPageRequest()) {
      return false;
    }
    kindReaders.add(c);
    if (!isPageDataRequest(c)) {
      return false;
    }
    // A prefetch and a navigation now get different answers. The Pages client
    // does not reuse a prefetch that varies on Purpose for the navigation.
    varyOn(c, 'Purpose');
    return isPagesPrefetch(c);
  };
}

/**
 * Runs a page's loader with the request kind answering, then puts back what
 * answered before it. A loader always renders a page, even where nothing ahead
 * of it decided so, such as a page rendered without the routing middleware.
 */
export async function withLoaderRequestKind<T>(c: Context, run: () => Promise<T>): Promise<T> {
  const before = {
    isPageRequest: c.isPageRequest,
    isClientNavigation: c.isClientNavigation,
    isPrefetch: c.isPrefetch,
  };
  installPageRequestKind(c, () => true);
  try {
    return await run();
  } finally {
    Object.assign(c, before);
  }
}

/**
 * Whether a full page load's loader asked how the page was requested. Its props
 * then belong to that document only, and must not stand in for a client
 * navigation's page data.
 */
export function hasDocumentProps(c: Context): boolean {
  return !isPageDataRequest(c) && kindReaders.has(c);
}
