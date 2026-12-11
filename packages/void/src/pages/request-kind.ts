import { PAGE_REQUEST_KIND_HEADER } from '@void/edge';
import type { Context } from 'hono';
import { getRawRuntimeEnv } from '../runtime/env/raw.ts';

/** A page-data request from the Pages client, for a navigation or a prefetch. */
function isPagesRequest(c: Context): boolean {
  return c.req.header('X-VoidPages') === 'true';
}

/**
 * A prerender renders the HTML and the page-data file that later serves both
 * navigations and prefetches, so it never reports a prefetch.
 */
function isPrerender(): boolean {
  // The app's env hides internal bindings, so read the raw one.
  try {
    return getRawRuntimeEnv().__VOID_PRERENDER === '1';
  } catch {
    return false;
  }
}

function varyOn(c: Context, name: string): void {
  const vary = c.res.headers.get('Vary');
  const names = vary?.split(',').map((value) => value.trim().toLowerCase()) ?? [];
  if (!names.includes('*') && !names.includes(name.toLowerCase())) {
    c.header('Vary', vary ? `${vary}, ${name}` : name);
  }
}

/**
 * A document's HTML embeds the props its loader returned. Once the loader has
 * asked how it was requested, those props are not the navigation's, and caches
 * that derive the navigation payload from the HTML must render it instead.
 */
function markKindDependent(c: Context): void {
  if (!isPagesRequest(c)) {
    c.header(PAGE_REQUEST_KIND_HEADER, 'read');
  }
}

/** Installs `c.isClientNavigation()` and `c.isPrefetch()` on a request's context. */
export function installRequestKind(c: Context): void {
  c.isClientNavigation = () => {
    markKindDependent(c);
    // The response already varies on the Pages request header.
    return isPagesRequest(c);
  };
  c.isPrefetch = () => {
    markKindDependent(c);
    if (!isPagesRequest(c)) {
      return false;
    }
    // A prefetch and a navigation now get different answers. The Pages client
    // does not reuse a prefetch that varies on Purpose for the navigation.
    varyOn(c, 'Purpose');
    return c.req.header('Purpose')?.trim().toLowerCase() === 'prefetch' && !isPrerender();
  };
}
