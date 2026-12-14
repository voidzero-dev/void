import type { Context } from 'hono';

/**
 * Sent by the prerender runner when it fetches a page-data file. Like a prefetch,
 * the answer resolves deferred props inline; unlike one, the file serves client
 * navigations, so the loader sees a client navigation.
 */
export const PAGES_PRERENDER_HEADER = 'X-Void-Pages-Prerender';

// Pages whose loader asked how the page was requested, by request context.
const kindReaders = new WeakSet<Context>();

/** A page-data request from the Pages client, for a navigation or a prefetch. */
function isPagesRequest(c: Context): boolean {
  return c.req.header('X-Void-Pages') === 'true';
}

/** Whether the Pages client sent this page-data request to prefetch the page. */
export function isPagesPrefetch(c: Context): boolean {
  return isPagesRequest(c) && c.req.header('Purpose')?.trim().toLowerCase() === 'prefetch';
}

/** Whether a page-data answer resolves deferred props inline instead of streaming them. */
export function resolvesDeferredInline(c: Context): boolean {
  return isPagesPrefetch(c) || c.req.header(PAGES_PRERENDER_HEADER) === 'true';
}

function varyOn(c: Context, name: string): void {
  const vary = c.res.headers.get('Vary');
  const names = vary?.split(',').map((value) => value.trim().toLowerCase()) ?? [];
  if (!names.includes('*') && !names.includes(name.toLowerCase())) {
    c.header('Vary', vary ? `${vary}, ${name}` : name);
  }
}

/** Outside a page's loader, both methods answer `false` and change nothing. */
export function installRequestKindDefaults(c: Context): void {
  c.isClientNavigation = () => false;
  c.isPrefetch = () => false;
}

/** Installs `c.isClientNavigation()` and `c.isPrefetch()` for a page's loader. */
export function installRequestKind(c: Context): void {
  c.isClientNavigation = () => {
    kindReaders.add(c);
    // The response already varies on the Pages request header.
    return isPagesRequest(c);
  };
  c.isPrefetch = () => {
    kindReaders.add(c);
    if (!isPagesRequest(c)) {
      return false;
    }
    // A prefetch and a navigation now get different answers. The Pages client
    // does not reuse a prefetch that varies on Purpose for the navigation.
    varyOn(c, 'Purpose');
    return isPagesPrefetch(c);
  };
}

/**
 * Whether a full page load's loader asked how the page was requested. Its props
 * then belong to that document only, and must not stand in for a client
 * navigation's page data.
 */
export function hasDocumentProps(c: Context): boolean {
  return !isPagesRequest(c) && kindReaders.has(c);
}
