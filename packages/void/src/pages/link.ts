/// <reference lib="dom" />
import type { Href } from 'void/routes';
import { isModifiedEvent, mergeDataIntoHref } from './adapter-helpers.ts';
import type { NavigationMethod, NavigationState, VoidRouter } from './client.ts';
import { allowUnload, confirmLeave, hasUnsavedChanges } from './leave-confirmation.ts';
import type { PrefetchOptions } from './navigation-engine.ts';
import { isConstrainedConnection } from './prefetch-scheduler.ts';
import type { PrefetchPriority } from './prefetch-scheduler.ts';
import type { CacheForInput, LinkPrefetchValue, LinkPrefetchStrategy } from './prefetch.ts';
import { currentRouterUrl, decodePagePath } from './url.ts';

export type { LinkPrefetchValue, LinkPrefetchStrategy };
export type LinkNavigateEvent = { preventDefault(): void };
export type LinkActiveMatch = 'exact' | 'prefix';

/** Present only when the link matches the current URL. */
export type LinkActiveAttributes = {
  'aria-current'?: 'page';
  'data-void-active'?: '';
};

/** Present only while a visit to the link's destination is loading. */
export type LinkPendingAttributes = {
  'data-void-pending'?: '';
};

/** Props every adapter's Link accepts. Adapters add element attributes and children. */
export type BaseLinkProps = {
  href: Href;
  method?: NavigationMethod | Lowercase<NavigationMethod> | undefined;
  data?: Record<string, unknown> | undefined;
  preserveScroll?: boolean | undefined;
  /**
   * Whether the page component keeps its instance. Unset keeps it when the destination has the
   * same page component and route params (the query and hash don't count), and mounts a new
   * one otherwise. `true` keeps it across params; `false` always mounts a new one.
   */
  preserveState?: boolean | undefined;
  replace?: boolean | undefined;
  reloadDocument?: boolean | undefined;
  viewTransition?: boolean | undefined;
  /** If omitted, the Link uses the app's `prefetch.defaultStrategy`. */
  prefetch?: LinkPrefetchValue | undefined;
  cacheFor?: CacheForInput | undefined;
  activeMatch?: LinkActiveMatch | undefined;
  onNavigate?: ((event: LinkNavigateEvent) => void) | undefined;
};

export type LinkStatusOptions = Pick<BaseLinkProps, 'method' | 'data' | 'activeMatch'>;

export type LinkStatus = {
  current: boolean;
  active: boolean;
  pending: boolean;
};

export type ResolvedLink = {
  method: NavigationMethod;
  isGet: boolean;
  /** The destination, with GET data merged into its query. */
  href: Href;
};

type LinkClickEvent = Pick<
  MouseEvent,
  | 'currentTarget'
  | 'ctrlKey'
  | 'metaKey'
  | 'shiftKey'
  | 'altKey'
  | 'button'
  | 'defaultPrevented'
  | 'preventDefault'
>;

type LinkClickProps = Pick<
  BaseLinkProps,
  | 'data'
  | 'preserveScroll'
  | 'preserveState'
  | 'replace'
  | 'reloadDocument'
  | 'viewTransition'
  | 'onNavigate'
  | 'cacheFor'
>;

/** Normalizes the method and destination, rejecting options that only GET links support. */
export function resolveLink(
  props: Pick<BaseLinkProps, 'href' | 'method' | 'data' | 'prefetch' | 'reloadDocument'>,
): ResolvedLink {
  const method = (props.method ?? 'GET').toUpperCase() as NavigationMethod;
  const isGet = method === 'GET';

  if (props.prefetch !== undefined && props.prefetch !== false && !isGet) {
    throw new Error(
      'Link: prefetch only supports GET links. Remove `prefetch` or use method="GET".',
    );
  }
  if (props.reloadDocument && !isGet) {
    throw new Error('Link: reloadDocument only supports GET links.');
  }

  return {
    method,
    isGet,
    href: isGet ? mergeDataIntoHref(props.href, props.data) : props.href,
  };
}

/**
 * The events that prefetch a Link. A Link without a `prefetch` prop uses the app's
 * `defaultStrategy`, but only when it is a GET link, the only kind that can prefetch.
 */
export function linkPrefetchStrategies(
  props: Pick<BaseLinkProps, 'prefetch' | 'reloadDocument'>,
  link: Pick<ResolvedLink, 'isGet'>,
  defaultStrategy: LinkPrefetchValue = false,
): ReadonlyArray<LinkPrefetchStrategy> {
  if (props.reloadDocument) {
    return [];
  }

  const prefetch = props.prefetch ?? (link.isGet ? defaultStrategy : false);
  if (prefetch === false) {
    return [];
  }

  if (prefetch === true) {
    return ['hover'];
  }

  if (typeof prefetch === 'string') {
    return [prefetch];
  }

  return prefetch;
}

type ActiveMatch = 'current' | 'ancestor' | undefined;

/**
 * Matches a GET link against the current page. Pathnames compare the way the server
 * matches pages: case-sensitive, trailing slash significant, decoded like Hono's
 * getPath. A link with a query also needs each of its params, with the same value,
 * in the current URL, which may have more params in any order. GET data counts as
 * query, and the hash is ignored. `prefix` also matches nested pages by whole
 * segment, except for `/`, comparing only the path, but only an exact match is
 * current (`aria-current`).
 */
function matchActive(
  current: URL,
  linkPath: string,
  target: () => URL,
  match: LinkActiveMatch,
): ActiveMatch {
  const currentPath = currentPagePath(current);
  if (linkPath === currentPath) {
    // A link that only changes the query, such as pagination, leads to another page.
    return hasQueryParams(current.searchParams, target().searchParams) ? 'current' : undefined;
  }

  if (match === 'prefix' && linkPath !== '/') {
    const parent = linkPath.endsWith('/') ? linkPath : `${linkPath}/`;
    if (currentPath.startsWith(parent)) {
      return 'ancestor';
    }
  }
}

let lastCurrentPathname: string | undefined;
let lastCurrentPath = '';

/** Every Link on a page decodes the same current path. */
function currentPagePath(current: URL): string {
  const pathname = current.pathname;
  if (pathname !== lastCurrentPathname) {
    lastCurrentPath = decodePagePath(pathname);
    lastCurrentPathname = pathname;
  }
  return lastCurrentPath;
}

/**
 * URL parsing keeps such a root-relative path as written, so the link is same-origin and its
 * path compares without parsing the href.
 */
const PLAIN_PATH = /^(?!\/\/)(?:\/(?!\.\.?(?:\/|$))[\w\-.~!$&'()*+,;=:@]*)+$/;

function plainPath(href: string): string | undefined {
  const query = href.indexOf('?');
  const hash = href.indexOf('#');
  const end = query === -1 || (hash !== -1 && hash < query) ? hash : query;
  const path = end === -1 ? href : href.slice(0, end);
  return PLAIN_PATH.test(path) ? path : undefined;
}

/**
 * Matches a visit that is loading the link's destination: the visit uses the link's
 * method and goes to its path, query and hash. Unlike active links, the whole query and
 * the hash count, so `?tab=open` isn't pending during a visit to `?tab=open&page=2`.
 * Every link to the destination is pending, not only the one that was clicked.
 */
function pendingKey(url: URL, path = decodePagePath(url.pathname)): string {
  // Decoded paths keep `?` and `#` escaped, so the joined parts compare like each part.
  return `${url.protocol}//${url.host}${path}${url.search}${url.hash}`;
}

type Destination = { readonly href: string; readonly path: string; readonly key: string };

let lastDestination: Destination | undefined;

/** Stores use it to notify only the Links whose `pendingPath` a visit can make pending. */
export function navigationPendingPath(
  navigation: NavigationState | null | undefined,
): string | undefined {
  const destination = navigation?.location;
  if (!destination || navigation.state === 'idle') {
    return undefined;
  }
  return readDestination(destination).path;
}

/** Every Link checks the same destination. */
function readDestination(destination: URL): Destination {
  const href = destination.href;
  if (lastDestination?.href !== href) {
    const path = decodePagePath(destination.pathname);
    lastDestination = { href, path, key: pendingKey(destination, path) };
  }
  return lastDestination;
}

/** Reads the same current, active and pending state used by a Link with these props. */
export function getLinkStatus(
  router: VoidRouter | null | undefined,
  navigation: NavigationState | null | undefined,
  href: Href,
  { method, data, activeMatch }: LinkStatusOptions = {},
): LinkStatus {
  return getResolvedLinkStatus(
    router,
    navigation,
    resolveLink({ href, method, data }),
    activeMatch,
  );
}

/** Like getLinkStatus(), for a link an adapter has already resolved. */
export function getResolvedLinkStatus(
  router: VoidRouter | null | undefined,
  navigation: NavigationState | null | undefined,
  link: ResolvedLink,
  match: LinkActiveMatch = 'exact',
): LinkStatus {
  const status = matchResolvedLink(router, link, match);
  return { current: status.current, active: status.active, pending: status.pending(navigation) };
}

/** The current and active state of a resolved link, and a check for its pending state. */
export type LinkStatusMatch = {
  readonly current: boolean;
  readonly active: boolean;
  /** Adapters call it on every navigation update. */
  pending(navigation: NavigationState | null | undefined): boolean;
  /** Lets a store notify a Link only for visits that can make it pending. */
  readonly pendingPath?: string;
};

const UNMATCHED: LinkStatusMatch = {
  current: false,
  active: false,
  pending: () => false,
};

/** Resolves the link against the current page once, for adapters that track pending separately. */
export function matchResolvedLink(
  router: VoidRouter | null | undefined,
  link: ResolvedLink,
  match: LinkActiveMatch = 'exact',
): LinkStatusMatch {
  const current = router ? currentRouterUrl(router) : undefined;
  if (!current) {
    return UNMATCHED;
  }
  const path = plainPath(link.href);
  let target: URL | null | undefined;
  if (path === undefined) {
    target = resolveSameOrigin(link.href, current);
    if (!target) {
      return UNMATCHED;
    }
  }
  const resolveTarget = () => (target ??= new URL(link.href, current));
  const linkPath = path ?? decodePagePath(resolveTarget().pathname);
  const active = link.isGet ? matchActive(current, linkPath, resolveTarget, match) : undefined;
  let key: string | undefined;
  return {
    current: active === 'current',
    active: active !== undefined,
    pendingPath: linkPath,
    pending(navigation) {
      const destination = navigation?.location;
      if (!destination || navigation.state === 'idle' || navigation.method !== link.method) {
        return false;
      }
      const visit = readDestination(destination);
      // Most Links lead elsewhere, and the path tells them apart without parsing the link.
      if (linkPath !== visit.path) {
        return false;
      }
      key ??= pendingKey(resolveTarget(), linkPath);
      return key === visit.key;
    },
  };
}

/** Compares statuses by value so fine-grained adapters skip unchanged notifications. */
export function linkStatusEquals(a: LinkStatus, b: LinkStatus): boolean {
  return a.current === b.current && a.active === b.active && a.pending === b.pending;
}

/** Returns true for the current page and, with prefix matching, its parent paths. */
export function isLinkActive(
  router: VoidRouter | null | undefined,
  href: Href,
  options?: LinkStatusOptions,
): boolean {
  return getLinkStatus(router, null, href, options).active;
}

/**
 * Returns true during a visit with the link's method, path, full query and hash.
 * Takes the same options as isLinkActive(); `activeMatch` doesn't change pending.
 */
export function isLinkPending(
  router: VoidRouter | null | undefined,
  navigation: NavigationState | null | undefined,
  href: Href,
  options?: LinkStatusOptions,
): boolean {
  return getLinkStatus(router, navigation, href, options).pending;
}

/** Spread before authored attributes so the user's values win. */
export function linkStatusAttributes(
  status: LinkStatus,
): LinkActiveAttributes & LinkPendingAttributes {
  const attributes: LinkActiveAttributes & LinkPendingAttributes = {};
  if (status.current) {
    attributes['aria-current'] = 'page';
  }
  if (status.active) {
    attributes['data-void-active'] = '';
  }
  if (status.pending) {
    attributes['data-void-pending'] = '';
  }
  return attributes;
}

export function linkActiveAttributes(
  router: VoidRouter | null | undefined,
  link: ResolvedLink,
  match?: LinkActiveMatch,
): LinkActiveAttributes {
  return linkStatusAttributes(getResolvedLinkStatus(router, null, link, match));
}

export function linkPendingAttributes(
  router: VoidRouter | null | undefined,
  navigation: NavigationState | null | undefined,
  link: ResolvedLink,
): LinkPendingAttributes {
  return getResolvedLinkStatus(router, navigation, link).pending ? { 'data-void-pending': '' } : {};
}

/** Each of `params` has the same value in `current`. Extra params in `current` are allowed. */
function hasQueryParams(current: URLSearchParams, params: URLSearchParams): boolean {
  for (const [key, value] of params) {
    if (!current.getAll(key).includes(value)) {
      return false;
    }
  }
  return true;
}

/** Resolve against the link's base URL and reject malformed or other-origin targets. */
function resolveSameOrigin(href: string, base: URL, relativeTo = base.href): URL | null {
  let target: URL;
  try {
    target = new URL(href, relativeTo);
  } catch {
    // A malformed href still renders; it just never matches.
    return null;
  }
  // Protocol and host rather than `origin`, which is opaque for custom schemes such as capacitor:.
  if (target.protocol !== base.protocol || target.host !== base.host) {
    return null;
  }
  return target;
}

/** Use the URL a click will resolve against, even before the new page commits history. */
export function resolveLinkPrefetchUrl(
  router: VoidRouter | null | undefined,
  href: Href,
): Href | undefined {
  const url = linkPrefetchTarget(router, href);
  if (url) {
    url.hash = '';
    return url.href;
  }
}

function linkPrefetchTarget(router: VoidRouter | null | undefined, href: Href): URL | null {
  const base =
    (router ? currentRouterUrl(router) : undefined) ??
    (typeof window === 'undefined' ? undefined : new URL(window.location.href));
  return base ? resolveSameOrigin(href, base, router?._prefetchBase?.()) : null;
}

/** Link's automatic prefetch. `router.prefetch()` called directly is not limited by the connection. */
export function prefetchLink(
  router: VoidRouter | null | undefined,
  href: Href | undefined,
  cacheFor: CacheForInput | undefined,
  priority: PrefetchPriority = 'intent',
  onStart?: (started: boolean) => void,
): (() => void) | undefined {
  if (!router?.prefetch || href === undefined || isConstrainedConnection()) {
    onStart?.(false);
    return;
  }

  const url = linkPrefetchTarget(router, href);
  if (!url) {
    onStart?.(false);
    return;
  }

  const destination = url.pathname + url.search;
  const options: PrefetchOptions = {};
  if (cacheFor !== undefined) {
    options.cacheFor = cacheFor;
  }

  if (router._schedulePrefetch) {
    return router._schedulePrefetch(destination, options, priority, onStart);
  }
  const started = destination !== window.location.pathname + window.location.search;
  onStart?.(started);
  if (started) {
    url.hash = '';
    void router
      .prefetch(destination.startsWith('//') ? url.href : destination, options)
      .catch(() => {});
  }
}

type RequestLinkPrefetch = () => (() => void) | undefined;

type LinkIntentPrefetch = {
  startHover(prefetch: RequestLinkPrefetch): void;
  cancelHover(): void;
  request(prefetch: RequestLinkPrefetch): void;
  cancel(): void;
};

/** Keep queued interaction requests tied to the link that created them. */
export function createLinkIntentPrefetch(delay: number): LinkIntentPrefetch {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelQueuedHover: (() => void) | undefined;
  let cancelQueuedIntent: (() => void) | undefined;

  function cancelHover() {
    clearTimeout(timer);
    timer = undefined;
    cancelQueuedHover?.();
    cancelQueuedHover = undefined;
  }

  return {
    startHover(prefetch) {
      cancelHover();
      timer = setTimeout(() => {
        timer = undefined;
        cancelQueuedHover = prefetch();
      }, delay);
    },
    cancelHover,
    request(prefetch) {
      // For repeated interactions, register the new interest before releasing the old one.
      const previous = cancelQueuedIntent;
      cancelQueuedIntent = prefetch();
      previous?.();
    },
    cancel() {
      cancelHover();
      cancelQueuedIntent?.();
      cancelQueuedIntent = undefined;
    },
  };
}

/** Register a mounted Link's background work and release its interest on cleanup. */
export function setupLinkPrefetch({
  element,
  router,
  href,
  cacheFor,
  strategies,
  intentPrefetch,
}: {
  element: Element | null | undefined;
  router: VoidRouter | null | undefined;
  href: Href | undefined;
  cacheFor: CacheForInput | undefined;
  strategies: ReadonlyArray<LinkPrefetchStrategy>;
  intentPrefetch: LinkIntentPrefetch;
}): () => void {
  const cancelMount =
    element && strategies.includes('mount')
      ? prefetchLink(router, href, cacheFor, 'background')
      : undefined;
  const stopObserving =
    element && strategies.includes('visible')
      ? observeLinkVisible(element, (onStart) =>
          prefetchLink(router, href, cacheFor, 'background', onStart),
        )
      : undefined;
  return () => {
    intentPrefetch.cancel();
    cancelMount?.();
    stopObserving?.();
  };
}

/** Asks before a link the browser follows itself loads another document in this tab. */
function confirmDocumentLink(event: LinkClickEvent, url: URL): void {
  const current = new URL(window.location.href);
  const scrollsOnly =
    url.hash !== '' && url.href.split('#', 1)[0] === current.href.split('#', 1)[0];
  // A `mailto:` or `tel:` link leaves the page where it is.
  if (scrollsOnly || !['http:', 'https:'].includes(url.protocol) || !hasUnsavedChanges()) {
    return;
  }
  // A copy keeps the link's `rel` and `referrerpolicy` without its click handlers.
  const link = (event.currentTarget as HTMLElement).cloneNode() as HTMLElement;
  event.preventDefault();
  void confirmLeave().then((answer) => {
    if (answer === 'leave') {
      allowUnload();
      link.click();
    }
  });
}

/**
 * Runs a client-side visit for a plain same-origin click. Modified clicks, downloads,
 * cross-origin destinations and `reloadDocument` links are left to the browser, once
 * `useConfirmLeave()` has asked about unsaved changes.
 * Call it after the user's own click handler so its `preventDefault()` is respected.
 */
export function handleLinkClick(
  event: LinkClickEvent,
  router: VoidRouter | null | undefined,
  link: ResolvedLink,
  props: LinkClickProps,
): void {
  if (!router || event.defaultPrevented || isModifiedEvent(event)) {
    return;
  }

  if ((event.currentTarget as HTMLElement).hasAttribute('download')) {
    return;
  }

  const url = new URL(link.href, window.location.href);
  if (props.reloadDocument || url.origin !== window.location.origin) {
    if (link.isGet) {
      confirmDocumentLink(event, url);
    }
    return;
  }

  let navigatePrevented = false;
  props.onNavigate?.({
    preventDefault() {
      navigatePrevented = true;
    },
  });

  event.preventDefault();
  if (navigatePrevented) {
    return;
  }

  void router.visit(link.href, {
    method: link.method,
    data: link.isGet ? undefined : props.data,
    preserveScroll: props.preserveScroll,
    preserveState: props.preserveState,
    replace: props.replace,
    viewTransition: props.viewTransition,
    ...(props.cacheFor === undefined ? {} : { _prefetchCacheFor: props.cacheFor }),
  });
}

/**
 * How long a `'visible'` link must stay in the viewport before it prefetches. Long enough
 * that a link scrolled past during a quick scroll or fling is skipped, short enough that
 * the prefetch still lands well before the user reads the link and clicks. Astro's
 * viewport prefetch uses the same delay. Separate from `prefetch.hoverDelay`, whose 75 ms
 * would only filter the fastest flings.
 */
export const LINK_VISIBLE_PREFETCH_DELAY = 300;

/**
 * Enqueues a prefetch after the visibility delay. Keep observing until the
 * request starts so an exit can cancel a queued prefetch.
 */
export function observeLinkVisible(
  element: Element,
  onVisible: (onStart: (started?: boolean) => void) => (() => void) | void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelQueued: (() => void) | void;
  // Entries queued before disconnect can still be delivered.
  let done = false;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    cancelQueued?.();
    cancelQueued = undefined;
  };
  const stop = () => {
    done = true;
    cancel();
    observer.disconnect();
  };

  const observer = new IntersectionObserver(
    (entries) => {
      if (done) {
        return;
      }
      // Restart the delay on exit even if a later entry is already visible again.
      if (entries.some((entry) => !entry.isIntersecting)) {
        cancel();
      }
      // Entries are in time order, so the last one is the element's current state.
      if (cancelQueued || !entries.at(-1)?.isIntersecting) {
        return;
      }
      timer ??= setTimeout(() => {
        timer = undefined;
        let reported = false;
        cancelQueued = onVisible((started = true) => {
          reported = true;
          if (started) {
            stop();
          } else {
            cancelQueued = undefined;
          }
        });
        if (!reported && !cancelQueued) {
          stop();
        }
      }, LINK_VISIBLE_PREFETCH_DELAY);
    },
    { rootMargin: '0px' },
  );
  observer.observe(element);

  return stop;
}
