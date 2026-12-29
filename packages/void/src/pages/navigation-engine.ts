/// <reference lib="dom" />

import {
  buildHeaders,
  isPageActionResult,
  isStaleBuild,
  PAGE_ACTION_RESULT_HEADER,
  PAGES_BUILD_HEADER,
  PAGES_BUILD_META,
  PAGES_PROTOCOL_VERSION,
} from '@void/edge';
import { parse } from 'devalue';
import type { PageClientPropsArgs, PagePrefetchArgs, PagePrefetchContext } from 'void/routes';
import { isPlainObject } from '../shared/plain-object.ts';
import {
  pageActionTargetId,
  PRESERVED_QUERY_HEADER,
  searchWithoutActionKey,
} from './action-key.ts';
import { createActionErrorFromResponse, isAbortError } from './action-result.ts';
import { pageBoundarySlots, reportPageError, showTerminalPageError } from './boundary-client.ts';
import type { BoundaryManifest } from './boundary-plans.ts';
import { initClientHead, applyClientHead } from './head-client.ts';
import { createHistoryTraversalGuard, currentHistoryEntry, isSameEntry } from './history-entry.ts';
import type { HistoryEntryPosition, HistoryTraversalGuard } from './history-entry.ts';
import { isRecoverableHttpException } from './http-exception.ts';
import { allowUnload, hasUnsavedChanges } from './leave-confirmation.ts';
import type { LeaveConsent } from './leave-confirmation.ts';
import { matchRouterPage } from './match.ts';
import { MISSING_FILES_KEY } from './missing-files.ts';
import type { AutomaticPrefetch } from './prefetch-scheduler.ts';
import { PrefetchCache, parseCacheFor } from './prefetch.ts';
import type { CacheForInput, CacheForResult, LinkPrefetchValue } from './prefetch.ts';
import type { PageObject } from './protocol.ts';
import { fetchPages } from './redirect.ts';
import type { PagesFetchOptions, PagesFetchResult } from './redirect.ts';
import { resolveRoutingRules } from './routing-rules.ts';
import type { ClientRoutingRule } from './routing-rules.ts';
import {
  createScrollRestoration,
  isUnscrolled,
  keepNamedElementScroll,
  scrollNamedElementsToTop,
  scrollToSaved,
} from './scroll-restoration.ts';
import type { RestoredScroll, ScrollPosition } from './scroll-restoration.ts';
import { decodePageData, deserializePageData, serializePageData } from './serialize.ts';
import { watchSessionChanges } from './session-change.ts';
import {
  decodePagePath,
  isSameOrigin,
  pageRequestUrl,
  pageUrlQuery,
  resolveRenderedPageUrl,
} from './url.ts';
import type { VisitDestination } from './url.ts';

/**
 * The server leaves a named action's key out of the page URL. When the page URL
 * shows that, drop the key from the URL written to history as well.
 * Otherwise keep the requested URL: the page URL may reflect a server rewrite.
 */
function withoutActionKey(fetchUrl: string, pageUrl: string): string {
  const q = fetchUrl.indexOf('?');
  if (q === -1) {
    return fetchUrl;
  }
  const search = searchWithoutActionKey(fetchUrl.slice(q));
  const pageQ = pageUrl.indexOf('?');
  return search === (pageQ === -1 ? '' : pageUrl.slice(pageQ))
    ? fetchUrl.slice(0, q) + search
    : fetchUrl;
}

type PageComponentModule<Component = unknown> = {
  default: Component;
  /** A page's client-side prefetch, called when Void prefetches the page or starts a visit to it. */
  prefetch?: unknown;
  /** Props for a client navigation to the page, which then skips its loader. */
  clientProps?: unknown;
};

/** A page whose code is loading: its module, and what renders once its layouts load too. */
type LoadingPage<Component> = {
  layouts: Array<Promise<PageComponentModule<Component>>>;
  module: Promise<PageComponentModule<Component>>;
  rendered: Promise<[component: Component, layouts: Array<Component>]>;
};

/** A page and the params its URL pattern captured. */
export type PageRouteMatch = { id: string; params: Record<string, string> };

export type PageData = PageObject;

type DeferredWindow = Window & {
  __resolveDeferred?: (group: string, data: unknown, serialized?: boolean) => void;
  __rejectDeferred?: (group: string, error: unknown, status?: number) => void;
  __deferredQueue?: Array<
    [string, unknown] | [string, unknown, 0, true] | [string, 0, unknown, number | undefined]
  >;
};

type PageFetchOptions = PagesFetchOptions;

type StaticPageDataResult = { pageData: PageData; resolvedDeferred: boolean };

type NavigationCommitTarget = {
  fetchUrl: string;
  hash: string;
  method: string;
  /** Session whose page data this visit uses. */
  session: number;
};

export type VisitOptions = {
  method?: string | undefined;
  data?: unknown;
  preserveScroll?: boolean | undefined;
  /**
   * Whether the page component keeps its instance. Unset keeps it when the destination has the
   * same page component and route params (the query and hash don't count), and mounts a new
   * one otherwise. `true` keeps it across params; `false` always mounts a new one.
   */
  preserveState?: boolean | undefined;
  replace?: boolean | undefined;
  viewTransition?: boolean | undefined;
  /** React navigation completion: page data readiness or UI commit (default). */
  resolveOn?: 'data' | 'commit' | undefined;
  /** @internal Used by React Actions to avoid waiting for a commit blocked by the action itself. */
  _resolveOnShell?: boolean | undefined;
  /** @internal Used by popstate handler to pass saved scroll position */
  _scrollPosition?: ScrollPosition | null | undefined;
  /** @internal Used by popstate handler to avoid writing history while traversing */
  _popstate?: boolean | undefined;
  /** @internal Used by router.refresh() to refetch the current URL even when it has a hash */
  _refresh?: boolean | undefined;
  /**
   * Update the current page's query or hash without fetching page data. Use this for
   * client-only state. Components that read the URL can re-render. Keeps scroll unless
   * `preserveScroll` is false. Combine with `replace` to reuse the current history entry.
   */
  shallow?: boolean | undefined;
  /**
   * Whether `useConfirmLeave()` may ask before this visit replaces the page. Defaults to `true`.
   * Pass `false` for a visit the app starts itself after saving.
   */
  confirmLeave?: boolean | undefined;
  /** @internal The unsaved changes the visitor already chose to leave behind for this visit. */
  _leaveConsent?: LeaveConsent | undefined;
  /** @internal Has the browser follow a link itself, once the visitor chose to leave. */
  _openDocument?: (() => void) | undefined;
  /** @internal Used by actions: the page query they added to the URL, which redirects leave out */
  _preservedQuery?: string | undefined;
  /** @internal Receives an action result without changing the visit return value. */
  _onActionResult?: ((result: unknown) => void) | undefined;
  /** @internal The clicked Link's `cacheFor`, for the page prefetch the visit starts. */
  _prefetchCacheFor?: CacheForInput | undefined;
};

/**
 * Whether a visit may replace the page whatever is unsaved. A form submission or action saves
 * what is on the page, so neither it nor its redirect asks. The router can't tell which form
 * one saves, so this covers them all.
 */
export function mayLeaveWithoutAsking(options: VisitOptions): boolean {
  return Boolean(options.confirmLeave === false || options._onActionResult);
}

export type PrefetchOptions = {
  method?: string | undefined;
  cacheFor?: CacheForInput | undefined;
};

export type VoidRouterAdapter = {
  createDeferred(): unknown;
  resolveDeferred(ref: unknown, value: unknown): unknown;
  /** `status` is set when an error component may show the message. See `deferredPropError`. */
  rejectDeferred(ref: unknown, error: string, status?: number): unknown;
  isLoading(ref: unknown): boolean;
  onDeferredUpdate?: VoidRouterAdapterMethods['onDeferredUpdate'] | undefined;
};

// An optional method can't also accept `undefined`, so optional callbacks are properties whose
// types come from these methods. A method type keeps TypeScript's bivariant parameter check, so
// a callback taking a narrower argument still type-checks.
type VoidRouterAdapterMethods = {
  onDeferredUpdate(props: Record<string, unknown>): void;
};

export type PageNavigationEngineConfig<Component = unknown> = {
  boundaryManifest?: BoundaryManifest | undefined;
  dev?: boolean | undefined;
  /**
   * Dev only: the newest version of a page module after a hot update. Client entries pass it
   * only under `import.meta.env.DEV`, so builds leave it out.
   */
  hotPageModule?: ((id: string) => PageComponentModule<Component> | undefined) | undefined;
  adapter: VoidRouterAdapter;
  components: Record<string, () => Promise<PageComponentModule<Component>>>;
  layoutTree: Record<string, Array<string>>;
  routeMeta: Record<
    string,
    {
      island?: boolean | undefined;
      prerender?: boolean | undefined;
      boundary?: boolean | undefined;
      clientProps?: boolean | undefined;
    }
  >;
  /** Page id for a decoded pathname (see `decodePagePath`). */
  matchRoute(path: string): string | null;
  /**
   * Loads the prefetch context modules, integrations first and the app's last. Each default
   * export is a factory; their results merge, in order, into the `context` a page's `prefetch` receives.
   */
  prefetchContext?: (() => Promise<ReadonlyArray<{ default?: unknown }>>) | undefined;
  /** Static `routing` rules the server applies before it routes, in its order. */
  routingRules?: ReadonlyArray<ClientRoutingRule> | undefined;
  staticPageData?: boolean | undefined;
  staticPageDataFastPath?: boolean | undefined;
  viewTransitions: boolean;
  prefetchHoverDelay: number;
  prefetchDefaultCacheFor: CacheForResult;
  /** How Links without a `prefetch` prop prefetch. Defaults to `false`. */
  prefetchDefaultStrategy?: LinkPrefetchValue | undefined;
  /** Reuse successful GET page shells on later visits, refreshing stale shells in the background. */
  cacheVisitedPageData?: boolean | undefined;
  /** Restore saved scroll positions on back/forward and reload. Defaults to `true`. */
  scrollRestoration?: boolean | undefined;
};

export type PageNavigationResult<Component = unknown> = {
  prefetchSignal?: AbortSignal;
  pageData: PageData;
  component: Component;
  layouts: Array<Component>;
};

export type PageNavigationResource<Component = unknown> = {
  id: number;
  url: string;
  fetchUrl: string;
  hash: string;
  /** Destination after redirects. */
  readonly destination: VisitDestination;
  method: string;
  options: VisitOptions;
  immediate: boolean;
  /**
   * The history entry Back or Forward moved to, for a visit that renders in it: the traversal
   * itself, or a refresh while its page loads. Other visits write an entry when they commit.
   */
  entry?: HistoryEntryPosition;
  /**
   * The URL a visit wrote without rendering, such as a same-page hash or shallow visit.
   * Route state follows it even though no page data arrives for it.
   */
  clientOnlyUrl?: string;
  shell: Promise<PageNavigationResult<Component> | undefined>;
  abort(): void;
  /**
   * Call once the page has rendered. A visit that keeps scroll then calls `keepElementScroll`.
   * Resolves false when a newer visit has already set the URL, so nothing was committed.
   */
  commit(keepElementScroll?: () => void): Promise<boolean>;
  dispose(): void;
};

/** How the router stops Back and Forward while the page has unsaved changes. */
export type PageTraversalGuard = {
  /** Whether a traversal to `url` needs the visitor's answer first. */
  mustAsk(this: void, url: string): boolean;
  /** Resolves with their consent to leave, or null. */
  askToLeave(this: void): Promise<LeaveConsent | null>;
  /** The traversal is stopped, and the browser is on its way back. */
  onHeld(this: void): void;
  /** The browser is back at the page on screen. */
  onReturned(this: void): void;
};

export type PageNavigationEngine<Component = unknown> = {
  readonly prefetchScope: object;
  _hoverDelay: number;
  _prefetchDefaultStrategy: LinkPrefetchValue;
  initialPageData: PageData;
  initialComponent: Component;
  initialLayouts: Array<Component>;
  prepareVisit(url: string, options?: VisitOptions): PageNavigationResource<Component>;
  prefetch(
    this: void,
    url: string,
    options?: PrefetchOptions,
    automatic?: AutomaticPrefetch,
  ): Promise<unknown>;
  flush(url: string, method?: string): void;
  flushAll(): void;
  isPrefetched(url: string): boolean;
  /** The page a same-origin URL matches in the browser, or null. */
  matchPage(url: string): PageRouteMatch | null;
  setPopStateHandler(handler: (url: string, options: VisitOptions) => void): void;
  setTraversalGuard(guard: PageTraversalGuard): void;
  /** Whether Back or Forward moved the address bar to an entry whose page isn't on screen yet. */
  addressIsAhead(this: void): boolean;
  /** Returns the address bar to the page on screen, if Back or Forward moved it ahead. */
  returnToShownEntry(): Promise<void>;
  /**
   * Moves the address bar to a visit's `entry`, whose page then loads without asking again, or
   * visits `url` when the entry is gone. Returns false when the address bar is already there.
   */
  moveToEntry(entry: HistoryEntryPosition, url: string, consent: LeaveConsent): boolean;
  start(this: void): void;
  /** Called after the adapter commits the initial page DOM. */
  commitInitialRender(this: void): void;
};

const PAGE_DATA_SCRIPT_ID = '__VOID_PAGE_DATA__';
const STATIC_PAGE_DATA_PREFIX = '/_void/pages';

export function isFile(value: unknown): boolean {
  return (
    (typeof File !== 'undefined' && value instanceof File) ||
    value instanceof Blob ||
    (typeof FileList !== 'undefined' && value instanceof FileList && value.length > 0)
  );
}

export function hasFiles(data: unknown): boolean {
  return (
    isFile(data) ||
    (typeof data === 'object' && data !== null && Object.values(data).some(hasFiles))
  );
}

export function objectToFormData(
  source: Record<string, unknown>,
  form?: FormData,
  parentKey?: string,
): FormData {
  form = form || new FormData();
  for (const key in source) {
    if (!Object.hasOwn(source, key)) {
      continue;
    }
    const composed = parentKey ? parentKey + '[' + key + ']' : key;
    const value = source[key];
    if (value instanceof File) {
      form.append(composed, value, value.name);
    } else if (value instanceof Blob) {
      form.append(composed, value);
    } else if (typeof FileList !== 'undefined' && value instanceof FileList) {
      for (let i = 0; i < value.length; i++) {
        form.append(composed + '[]', value[i], value[i].name);
      }
    } else if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        objectToFormData({ [i]: value[i] }, form, composed);
      }
    } else if (value instanceof Date) {
      form.append(composed, value.toISOString());
    } else if (typeof value === 'boolean') {
      form.append(composed, value ? '1' : '0');
    } else if (typeof value === 'string') {
      form.append(composed, value);
    } else if (typeof value === 'number') {
      form.append(composed, String(value));
    } else if (value === null || value === undefined) {
      form.append(composed, '');
    } else {
      objectToFormData(value as Record<string, unknown>, form, composed);
    }
  }
  return form;
}

function clonePageData(pageData: PageData): PageData {
  // structuredClone does not preserve all supported values, such as URL.
  return deserializePageData<PageData>(serializePageData(pageData));
}

/** Derive raw values from the page URL when its loader publishes no validated query. */
function withPageQuery(pageData: PageData, requestUrl: string): PageData {
  return pageData.query === undefined
    ? { ...pageData, query: pageUrlQuery(pageData.url || requestUrl) }
    : pageData;
}

/** The build of the document this tab started on, empty when it names none (dev, tests, older servers). */
function readPageBuild(): string {
  return document.querySelector(`meta[name="${PAGES_BUILD_META}"]`)?.getAttribute('content') ?? '';
}

function readInitialPageData(): PageData {
  const scriptEl = document.getElementById(PAGE_DATA_SCRIPT_ID);
  if (scriptEl?.textContent) {
    return deserializePageData<PageData>(scriptEl.textContent);
  }

  throw new Error('pages: Missing initial page payload.');
}

function parsePageDataFromHtml(html: string): PageData | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const scriptEl = doc.getElementById(PAGE_DATA_SCRIPT_ID);
  if (!scriptEl?.textContent) {
    return null;
  }
  try {
    return deserializePageData<PageData>(scriptEl.textContent);
  } catch {
    return null;
  }
}

async function skipCommit(): Promise<boolean> {
  return false;
}

function abortError(): DOMException {
  return new DOMException('Navigation aborted', 'AbortError');
}

const DOCUMENT_RELOAD_KEY = '__void_pages_reload';
/** A reload that lands on the same failure must not reload again. */
const DOCUMENT_RELOAD_WINDOW_MS = 10_000;

/**
 * Claims the one full document load this tab may spend to recover `url`, after a
 * newer build answered or a page or layout module failed to load. Returns false when
 * that load already happened: a cache can keep serving the old document, or the
 * module can keep failing, and loading it again would loop. A navigation in a document
 * the visitor clicked or typed in is not part of a loop, so it can always load.
 *
 * When storage is blocked or full the claim cannot be recorded. A navigation still
 * reloads once, since the new document's start-up then refuses the next reload. The
 * start-up passes `startup` so it refuses, which is what stops the loop.
 */
function claimDocumentReload(url: string, { startup = false } = {}): boolean {
  try {
    // The initial load names the document's URL, a navigation its path.
    const target = resolveRenderedPageUrl(url, window.location.origin);
    url = target.pathname + target.search + target.hash;
    const now = Date.now();
    const previous = JSON.parse(sessionStorage.getItem(DOCUMENT_RELOAD_KEY) ?? 'null') as {
      url?: unknown;
      at?: unknown;
    } | null;
    if (
      previous?.url === url &&
      typeof previous.at === 'number' &&
      now - previous.at < DOCUMENT_RELOAD_WINDOW_MS
    ) {
      // Safari before 16.4 and Firefox before 120 don't have `userActivation`.
      const { userActivation } = navigator as { userActivation?: UserActivation };
      return !startup && userActivation?.hasBeenActive === true;
    }
    sessionStorage.setItem(DOCUMENT_RELOAD_KEY, JSON.stringify({ url, at: now }));
    return true;
  } catch {
    return !startup;
  }
}

/** The next page that misses a file starts with the shortest delay again. */
function clearMissingFilesReloads(): void {
  try {
    sessionStorage.removeItem(MISSING_FILES_KEY);
  } catch {
    // Blocked storage has no count either.
  }
}

/**
 * Loads `url` as a new document. Setting `location.href` to the current URL with
 * a fragment only scrolls, and that is the URL a refresh or a back/forward visit
 * asks for, so that case reloads the page instead.
 */
function loadDocument(url: string): void {
  url = pageRequestUrl(url);
  const { origin, pathname, search, hash } = window.location;
  const target = new URL(url, `${origin}${pathname}${search}`);
  const sameDocument =
    isSameOrigin(target, origin) && target.pathname === pathname && target.search === search;
  if (!sameDocument || target.hash === '') {
    window.location.href = url;
    return;
  }
  if (target.hash !== hash) {
    history.replaceState(history.state, '', url);
  }
  window.location.reload();
}

function cancelUnreadResponse(response: Response): Promise<void> | undefined {
  if (!response.bodyUsed) {
    return response.body?.cancel().catch(() => {});
  }
}

function abortSignalPromise(signal: AbortSignal): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(abortError());
  }
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(abortError()), { once: true });
  });
}

async function fetchPageResponse(
  fetchUrl: string,
  init: PagesFetchOptions,
): Promise<PagesFetchResult | null> {
  try {
    return await fetchPages(fetchUrl, init);
  } catch (error) {
    if (init.signal?.aborted || isAbortError(error)) {
      throw abortError();
    }
    return null;
  }
}

function findHashTarget(fragment: string): HTMLElement | null {
  // Markdown headings can use the encoded fragment as their literal ID. Otherwise the
  // target uses the decoded ID, which a URL percent-encodes, as in `#caf%C3%A9`.
  const target = document.getElementById(fragment);
  if (target || !fragment.includes('%')) {
    return target;
  }
  try {
    return document.getElementById(decodeURIComponent(fragment));
  } catch {
    // A malformed escape has no decoded target.
    return null;
  }
}

/**
 * How long a navigation or the first render keeps looking for a #hash target that is not
 * rendered yet, such as one inside Suspense or data fetched on the client.
 */
const HASH_TARGET_WAIT_MS = 10_000;
/** Input that shows the reader has moved on, so a late target must not move the page. */
const HASH_TARGET_WAIT_CANCEL_EVENTS = ['wheel', 'keydown', 'pointerdown'];
let stopHashTargetWait: (() => void) | null = null;

function cancelHashTargetWait(): void {
  stopHashTargetWait?.();
}

function waitForHashTarget(fragment: string): void {
  if (typeof MutationObserver === 'undefined' || !document.body) {
    return;
  }
  const observer = new MutationObserver(() => {
    const target = findHashTarget(fragment);
    if (target) {
      stop();
      target.scrollIntoView();
    }
  });
  const listeners = new AbortController();
  const timeout = setTimeout(stop, HASH_TARGET_WAIT_MS);
  function stop(): void {
    if (stopHashTargetWait !== stop) {
      return;
    }
    stopHashTargetWait = null;
    observer.disconnect();
    clearTimeout(timeout);
    listeners.abort();
  }
  stopHashTargetWait = stop;
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['id'],
  });
  for (const type of HASH_TARGET_WAIT_CANCEL_EVENTS) {
    window.addEventListener(type, stop, { capture: true, passive: true, signal: listeners.signal });
  }
}

function restoreScroll(
  scrollPosition: VisitOptions['_scrollPosition'],
  hash: string,
  waitForTarget = true,
): void {
  cancelHashTargetWait();
  if (scrollPosition) {
    scrollToSaved(scrollPosition);
    return;
  }
  const fragment = hash.slice(1);
  if (fragment) {
    const el = findHashTarget(fragment);
    if (el) {
      el.scrollIntoView();
      return;
    }
  }
  window.scrollTo(0, 0);
  if (!fragment || fragment.toLowerCase() === 'top') {
    scrollNamedElementsToTop();
  }
  if (fragment && waitForTarget) {
    // The target may render after the page commits. Scroll to it once it appears.
    waitForHashTarget(fragment);
  }
}

/**
 * Scrolls for a page that just came on screen. A hash target moves only the elements around it,
 * so the named elements start at the top first. A hash link on the same page leaves them.
 */
function scrollShownPage(...args: Parameters<typeof restoreScroll>): void {
  scrollNamedElementsToTop();
  restoreScroll(...args);
}

/** Why a visit cannot be shallow, or null when it can. */
function shallowVisitError(
  fetchUrl: string,
  committedFetchUrl: string,
  method: string,
  options: VisitOptions,
  traversalPending: boolean,
): Error | null {
  if (method !== 'GET') {
    return new Error('Void Router: shallow visits only support GET.');
  }
  if (options.data) {
    return new Error('Void Router: a shallow visit cannot send data.');
  }
  // The page on screen decides, not the address bar: a back/forward visit moves the bar
  // before its page data arrives.
  const target = resolveRenderedPageUrl(fetchUrl, window.location.origin);
  if (
    target.origin !== window.location.origin ||
    target.pathname !== pagePathOf(committedFetchUrl)
  ) {
    return new Error(
      'Void Router: shallow visits only change the query and hash of the current page.',
    );
  }
  // A back/forward entry never writes history, so a shallow write during one would leave the
  // bar on this URL while the arriving page renders.
  if (traversalPending) {
    return new Error(
      'Void Router: a shallow visit cannot run while a back or forward visit is loading.',
    );
  }
  return null;
}

function pagePathOf(url: string): string {
  return resolveRenderedPageUrl(url, window.location.origin).pathname;
}

/** Why a page-data request was made. Only a prefetch is marked; a visit sends no `Purpose`. */
type FetchPurpose = 'prefetch';

/**
 * Sent on a page-data file fetch that follows an HTML answer to the same
 * navigation, so the server counts that navigation once.
 */
const PAGE_DATA_FOLLOWUP_HEADER = 'X-VoidPages-Followup';

function variesOnPurpose(headers: Headers): boolean {
  return (
    headers
      .get('Vary')
      ?.split(',')
      .some((name) => ['*', 'purpose'].includes(name.trim().toLowerCase())) ?? false
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function getStaticPageDataUrl(pathname: string): string {
  const filePath = pathname === '/' ? 'index' : pathname.replace(/^\/+/, '');
  return `${STATIC_PAGE_DATA_PREFIX}/${filePath}${pathname !== '/' && pathname.endsWith('/') ? 'index' : ''}.json`;
}

/**
 * One key per destination however its URL is spelled: the matched page, its params and
 * the query. A rewritten URL and the page path it rewrites to share a key.
 */
type PagePrefetchEntry = {
  readonly key: string;
  controller?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  visit?: AbortSignal;
  /** A destination can be claimed before its hook runs, even while loading. */
  reusableUntil: number;
  /** The hook must have started for isPrefetched() to report freshness. */
  staleAt: number;
  /** Made with a `cacheFor` of zero: it counts until a visit uses it. */
  readonly singleUse: boolean;
  /** Dev only: the hot-updated page module the call used. A newer one makes the entry stale. */
  hotModule: unknown;
  /** Settles once `prefetch` has been called, so `clientProps` sees what it started. */
  called: Promise<void>;
  abortOnTimeout: boolean;
  noHook?: boolean;
};

function pagePrefetchKey(match: PageRouteMatch, url: string): string {
  const params = Object.entries(match.params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([
    match.id,
    params,
    resolveRenderedPageUrl(url, window.location.origin).search,
  ]);
}

export async function createPageNavigationEngine<Component>(
  config: PageNavigationEngineConfig<Component>,
): Promise<PageNavigationEngine<Component>> {
  const {
    adapter,
    components,
    layoutTree,
    routeMeta,
    routingRules = [],
    staticPageData: STATIC_PAGE_DATA_ENABLED = false,
    staticPageDataFastPath: STATIC_PAGE_DATA_FAST_PATH = STATIC_PAGE_DATA_ENABLED,
    prefetchHoverDelay: PREFETCH_HOVER_DELAY,
    prefetchDefaultCacheFor: PREFETCH_DEFAULT_CACHE_FOR,
    prefetchDefaultStrategy: PREFETCH_DEFAULT_STRATEGY = false,
    cacheVisitedPageData: CACHE_VISITED_PAGE_DATA = false,
    scrollRestoration: SCROLL_RESTORATION = true,
  } = config;

  const resolvePathname = (url: string) =>
    resolveRoutingRules(resolveRenderedPageUrl(url, window.location.origin), routingRules);
  const matchPathname = (pathname: string | null) =>
    pathname === null ? null : config.matchRoute(decodePagePath(pathname));
  const matchRoute = (url: string) => matchPathname(resolvePathname(url));
  // The registered page matcher decodes params as the server does. Without one, as in
  // tests that build an engine directly, a page still matches, with no params.
  const matchRouteParams = (url: string): PageRouteMatch | null => {
    const page = matchRouterPage(resolveRenderedPageUrl(url, window.location.origin));
    if (page) {
      return { id: page.id, params: page.params };
    }
    const id = matchRoute(url);
    return id === null ? null : { id, params: {} };
  };

  // `Link` passes `cacheFor={0}` through, which has always meant the app default.
  const prefetchTtl = (cacheFor: CacheForInput | undefined): CacheForResult =>
    cacheFor ? parseCacheFor(cacheFor) : PREFETCH_DEFAULT_CACHE_FOR;

  // This tab's chunks belong to the build of the page it started on.
  const pageBuild = readPageBuild();

  const hasBoundaries = Object.keys(config.boundaryManifest?.plans ?? {}).length > 0;
  const _prefetchCache = new PrefetchCache(PREFETCH_DEFAULT_CACHE_FOR);
  const automaticPrefetches = new WeakMap<Promise<unknown> | HTMLLinkElement, AutomaticPrefetch>();
  // Destinations whose page `prefetch` was called recently, keyed by `pagePrefetchKey()`. An entry holds until `staleAt`,
  // even if the call never settles; a rejected call removes it so the next intent retries. Like the loader cache, a
  // `cacheFor` of zero keeps the entry for the next visit only.
  const _pagePrefetches = new Map<string, PagePrefetchEntry>();
  // Destinations whose last response rendered another page or params than the browser matched, such as after
  // a middleware rewrite. Their page `prefetch` warmed the wrong data, so `router.isPrefetched()` reports false.
  // Only a rendered response changes a mark: clearing one would report data the page never used as prefetched.
  const _reroutedPagePrefetches = new Set<string>();
  let initialRender: { url: string; page: PageData } | null = null;
  function noteInitialRender(): void {
    if (initialRender) {
      const { url, page } = initialRender;
      initialRender = null;
      notePageRendered(url, page);
    }
  }
  function notePageRendered(url: string, { component, params }: PageData): string | undefined {
    noteInitialRender();
    const match = matchRouteParams(url);
    if (!match) {
      return undefined;
    }
    const key = pagePrefetchKey(match, url);
    const rendered = { id: component, params: params ?? {} };
    if (pagePrefetchKey(rendered, url) === key) {
      _reroutedPagePrefetches.delete(key);
      return key;
    }
    _reroutedPagePrefetches.add(key);
    return undefined;
  }
  const prefetchScope = {};
  let _pagePrefetchContext: Promise<PagePrefetchContext> | null = null;
  let _pagePrefetchContextReady = false;
  // Session changes since this tab opened and when the current page committed.
  // Until a page from the new session commits, its shared data and head are the old
  // session's, so `clientProps` pages ask the server.
  let _sessionChanges = 0;
  let _committedSession = 0;
  watchSessionChanges(() => {
    _prefetchCache.flushAll();
    clearPagePrefetches();
    _sessionChanges++;
  });
  // A loader that told a prefetch from a navigation answered for the prefetch
  // alone. Its entry still answers later prefetches of the URL, but the navigation
  // requests the page again.
  const prefetchOnlyResponses = new WeakSet<Promise<unknown>>();
  // Prefetched URLs that another deployment answered, with that build. The visit
  // that consumes one spends the same single reload as an ordinary navigation.
  const stalePrefetches = new Map<string, string>();
  let _nextNavigationId = 0;
  // The newest visit whose URL is in the address bar: the last commit, or a back/forward
  // visit, which the browser has already moved to. An older visit must not commit over it.
  let _urlNavigationId = 0;
  // Same-page hash visits also own scroll once they commit, even though they render no page.
  let _scrollNavigationId = 0;
  let _pendingResource: PageNavigationResource<Component> | null = null;
  let _committedResource: PageNavigationResource<Component> | null = null;
  let _committedDeferredRegistry: DeferredRegistry | null = null;
  let _htmlDeferredRegistry: DeferredRegistry | null = null;
  let _currentFetchUrl = window.location.pathname + window.location.search;
  // The URL the page on screen is visible at. A shallow visit moves it without changing the
  // URL the page data came from.
  let _currentUrl = _currentFetchUrl;
  let popStateHandler: ((url: string, options: VisitOptions) => void) | null = null;
  let pageTraversalGuard: PageTraversalGuard | null = null;
  let initialScroll: RestoredScroll = null;
  const initialUrl = window.location.pathname + window.location.search + window.location.hash;
  // What a page rendered from `clientProps` gets without a request: the shared data and
  // default head of the last page the server answered.
  let _committedShared: PageData['shared'] = {};
  let _defaultHead: PageData['head'];
  const scrollRestoration = createScrollRestoration(SCROLL_RESTORATION);
  const traversalGuard: HistoryTraversalGuard = createHistoryTraversalGuard({
    shownEntry: () => scrollRestoration.shownEntry,
    mustAsk: (url) => pageTraversalGuard?.mustAsk(url) ?? false,
    askToLeave: async () => (await pageTraversalGuard?.askToLeave()) ?? null,
    onHeld: () => pageTraversalGuard?.onHeld(),
    onReturned() {
      scrollRestoration.returned();
      pageTraversalGuard?.onReturned();
    },
    visit: (url, consent) => popStateHandler?.(url, { _leaveConsent: consent }),
  });
  function addressIsAhead(): boolean {
    return scrollRestoration.incomingKey !== null;
  }
  function writeEntry(url: string, replace: boolean): void {
    scrollRestoration.writeHistory(pageRequestUrl(url), replace);
    if (!replace) {
      traversalGuard.interrupted();
    }
  }
  // History entries that belong to the page on screen: the entry it rendered into, plus the
  // entries same-page hash visits and shallow visits wrote. Back and forward between them
  // renders nothing. Keys identify the entries, since two entries can share one URL.
  const _renderedKeys = new Set<string>();

  function addRenderedKey(): void {
    const key = scrollRestoration.currentKey;
    if (key) {
      _renderedKeys.add(key);
    }
  }

  /**
   * The module whose exports in `PAGE_HOT_EXPORTS` the router reads. In dev, a hot update
   * delivers them in a newer module than the one `components` imports.
   */
  function newestPageModule(
    id: string,
    loaded: PageComponentModule<Component>,
  ): PageComponentModule<Component> {
    return config.hotPageModule?.(id) ?? loaded;
  }

  async function loadModule(id: string): Promise<PageComponentModule<Component>> {
    const loader = components[id];
    if (!loader) {
      throw new Error(`pages: Unknown page component '${id}'.`);
    }
    return loader();
  }

  /**
   * Loads a page and its layouts, adding their stylesheets to the document in the order the
   * page HTML has them: the outermost layout first and the page last, so a page can override its
   * layouts. In a build, starting an import adds its stylesheets, so the imports start in that
   * order and load side by side. The dev server adds a module's styles as the module runs, so
   * there each import waits for the one before it.
   */
  function loadPage(id: string): LoadingPage<Component> {
    let previous: Promise<unknown> | undefined;
    const load = (moduleId: string): Promise<PageComponentModule<Component>> => {
      const loading =
        config.dev && previous ? previous.then(() => loadModule(moduleId)) : loadModule(moduleId);
      previous = loading;
      return loading;
    };
    const layouts = (layoutTree[id] || []).map((layoutId) => load(layoutId));
    const module = load(id);
    const rendered = Promise.all([module, Promise.all(layouts)]).then(
      ([page, chain]): [Component, Array<Component>] => [
        page.default,
        chain.map((layout) => layout.default),
      ],
    );
    // A page can load before anything needs it. A failure only matters to a caller that awaits it.
    rendered.catch(() => {});
    return { layouts, module, rendered };
  }

  function loadPagePrefetchContext(): Promise<PagePrefetchContext> {
    if (!config.prefetchContext) {
      return Promise.resolve({});
    }
    const load = config.prefetchContext;
    // A failed import or factory isn't kept: the next prefetch tries again.
    _pagePrefetchContext ??= (async () => {
      const context = {};
      for (const module of await load()) {
        const factory = module.default;
        if (typeof factory !== 'function') {
          throw new TypeError(
            'pages: A prefetch context module must default-export a function that returns the context.',
          );
        }
        Object.assign(
          context,
          await (factory as (options: { prefetchScope: object }) => unknown)({ prefetchScope }),
        );
      }
      _pagePrefetchContextReady = true;
      return context;
    })().catch((error: unknown) => {
      _pagePrefetchContext = null;
      throw error;
    });
    return _pagePrefetchContext;
  }

  /** Whether the page `prefetch` for `key` was called within its `cacheFor`. `router.isPrefetched()` reads the same answer. */
  function isPagePrefetchCurrent(match: PageRouteMatch, key: string): boolean {
    const entry = _pagePrefetches.get(key);
    return (
      entry !== undefined &&
      entry.hotModule === config.hotPageModule?.(match.id) &&
      Date.now() < entry.staleAt
    );
  }

  function removePagePrefetch(key: string, entry = _pagePrefetches.get(key)): void {
    if (entry && _pagePrefetches.get(key) === entry) {
      _pagePrefetches.delete(key);
      clearTimeout(entry.timer);
      entry.controller?.abort();
    }
  }

  function clearPagePrefetches(): void {
    for (const key of _pagePrefetches.keys()) {
      removePagePrefetch(key);
    }
  }

  // A visit may still be loading its shell or rendering when the cache entry
  // expires. Keep its work alive until that visit leaves, even for cacheFor '0s'.
  function expirePagePrefetch(entry: PagePrefetchEntry): void {
    const remaining = entry.reusableUntil - Date.now();
    if (remaining > 0 || (!entry.visit && entry.timer === undefined)) {
      entry.timer = setTimeout(() => expirePagePrefetch(entry), Math.min(remaining, 2_147_483_647));
    } else if (entry.visit && !entry.visit.aborted) {
      entry.visit.addEventListener('abort', () => expirePagePrefetch(entry), {
        once: true,
        signal: entry.controller?.signal,
      });
    } else {
      removePagePrefetch(entry.key, entry);
    }
  }

  /**
   * Calls the page's `prefetch` export for `url` (without its hash), unless it was called
   * for that destination within `ttl.stale`. A visit uses up a prefetch made with a
   * `cacheFor` of zero, and a refresh always calls it, as it always reruns the loader.
   * Errors are ignored: the page fetches for itself when it renders.
   */
  function runPagePrefetch(
    match: PageRouteMatch,
    url: string,
    ttl: CacheForResult,
    pageModule: Promise<PageComponentModule<Component>>,
    intent: 'prefetch' | 'visit' | 'refresh' = 'prefetch',
    visit?: AbortSignal,
    automatic?: AutomaticPrefetch,
  ): PagePrefetchEntry {
    const key = pagePrefetchKey(match, url);
    const hotModule = config.hotPageModule?.(match.id);
    const cached = _pagePrefetches.get(key);
    const current = cached?.hotModule === hotModule ? cached : undefined;
    const now = Date.now();
    // A visit's import can beat the hover import. If the hook hasn't claimed a
    // signal yet, let the visit start it so the page renders with that signal.
    if (
      current &&
      (!visit || current.controller) &&
      intent !== 'refresh' &&
      now < current.reusableUntil
    ) {
      if (!automatic) {
        current.abortOnTimeout = false;
      }
      if (visit) {
        current.visit = visit;
        if (current.singleUse) {
          current.reusableUntil = current.staleAt = 0;
          clearTimeout(current.timer);
          expirePagePrefetch(current);
        }
      }
      return current;
    }
    let markCalled!: () => void;
    const called = new Promise<void>((resolve) => {
      markCalled = resolve;
    });
    // Claim the destination before either import. A flush invalidates the pending call too.
    const singleUse = ttl.stale === 0 && ttl.expires === 0;
    const entry: PagePrefetchEntry = {
      key,
      visit,
      reusableUntil: now + (singleUse && !visit ? _prefetchCache.singleUseTimeout : ttl.stale),
      // An earlier call remains fresh through the start of its refresh.
      staleAt: intent === 'refresh' ? (current?.staleAt ?? 0) : 0,
      singleUse,
      hotModule,
      abortOnTimeout: !!automatic,
      called,
    };
    removePagePrefetch(key, cached);
    _pagePrefetches.set(key, entry);
    const call = async () => {
      const loaded = await pageModule;
      if (_pagePrefetches.get(key) !== entry) {
        return;
      }
      // A context that is still loading may never settle, so nothing waits for this call.
      if (config.prefetchContext && !_pagePrefetchContextReady) {
        markCalled();
      }
      if (typeof newestPageModule(match.id, loaded).prefetch !== 'function') {
        entry.noHook = true;
        removePagePrefetch(key, entry);
        return;
      }
      entry.controller = new AbortController();
      // The page can already own data while its context is loading.
      expirePagePrefetch(entry);
      const context = await loadPagePrefetchContext();
      if (_pagePrefetches.get(key) !== entry) {
        return;
      }
      // An edit can replace or remove the hook while its context is loading.
      const latest = config.hotPageModule?.(match.id);
      const { prefetch } = latest ?? loaded;
      if (typeof prefetch !== 'function') {
        entry.noHook = true;
        removePagePrefetch(key, entry);
        return;
      }
      entry.hotModule = latest;
      entry.staleAt = entry.reusableUntil;
      const args: PagePrefetchArgs = {
        signal: entry.controller.signal,
        params: match.params,
        query: pageUrlQuery(url),
        url: resolveRenderedPageUrl(url, window.location.origin),
        context,
      };
      const result = (prefetch as (args: PagePrefetchArgs) => unknown)(args);
      markCalled();
      await result;
      // A slow loader or layout must not evict a completed hook.
      entry.abortOnTimeout = false;
    };
    // A visit or explicit prefetch can take ownership before the slot times out.
    automatic?.controller?.signal.addEventListener('abort', () => {
      if (entry.abortOnTimeout) {
        removePagePrefetch(key, entry);
      }
    });
    const completed = call()
      .catch(() => removePagePrefetch(key, entry))
      .finally(markCalled);
    if (automatic) {
      // Only the prefetch that started this hook waits for it.
      automatic.hook = completed;
    }
    return entry;
  }

  async function recoverImportFailure(
    page: PageData,
    error: unknown,
  ): Promise<PageNavigationResult<Component>> {
    for (const boundary of pageBoundarySlots(config.boundaryManifest, page.component, components)) {
      const pageData: PageData = {
        ...page,
        component: boundary.id,
        props: { error: reportPageError(error, config.dev) },
        deferred: undefined,
        deferredKeys: undefined,
        deferredErrors: undefined,
        deferredErrorStatuses: undefined,
        errors: null,
      };
      try {
        const [component, layouts] = await loadPage(boundary.id).rendered;
        return { pageData, component, layouts };
      } catch {
        /* A failed fallback import or layout tries its parent. */
      }
    }
    throw error;
  }

  function isUsablePageData(pageData: unknown, matchedId: string): pageData is PageData {
    return (
      typeof pageData === 'object' &&
      pageData !== null &&
      'component' in pageData &&
      typeof pageData.component === 'string' &&
      'props' in pageData &&
      typeof pageData.props === 'object' &&
      pageData.props !== null &&
      pageData.component === matchedId &&
      !routeMeta[pageData.component]?.island &&
      Boolean(components[pageData.component])
    );
  }

  class DeferredRegistry {
    private active = true;
    // An update before the page commits would re-render the page being left with
    // these props. It waits, and the commit delivers it.
    private committed = false;
    private notifyOnCommit = false;
    private keyRefs: Record<string, unknown> = {};
    private props: Record<string, unknown> = {};
    private groups: Record<string, Array<string>> = {};
    private preservedSource: DeferredRegistry | null = null;
    private preservedKeys: Set<string> | null = null;

    private notify(): void {
      if (this.committed) {
        adapter.onDeferredUpdate?.(this.props);
      } else {
        this.notifyOnCommit = true;
      }
    }

    /** The page these props belong to is on screen: deliver updates from now on. */
    markCommitted(): void {
      if (!this.active || this.committed) {
        return;
      }
      this.committed = true;
      if (this.notifyOnCommit) {
        this.notifyOnCommit = false;
        adapter.onDeferredUpdate?.(this.props);
      }
    }

    /** Create a deferred ref per key; `resolved` payloads already carry the values inline. */
    setup(pageData: PageData, resolved = false): void {
      this.props = pageData.props;
      this.keyRefs = {};
      this.groups = {};

      if (!pageData.deferredKeys) {
        return;
      }

      for (const [key, group] of Object.entries<string>(pageData.deferredKeys)) {
        let value = adapter.createDeferred();
        if (resolved) {
          const error = pageData.deferredErrors?.[group];
          value =
            error === undefined
              ? adapter.resolveDeferred(value, pageData.props[key])
              : adapter.rejectDeferred(value, error, pageData.deferredErrorStatuses?.[group]);
        }
        this.keyRefs[key] = value;
        this.props[key] = value;
        (this.groups[group] ??= []).push(key);
      }
    }

    preserveValuesFrom(source: DeferredRegistry | null, pageData: PageData): void {
      if (!source) {
        return;
      }
      const keys = source.applyPreservedValues(pageData);
      if (keys) {
        this.preservedSource = source;
        this.preservedKeys = keys;
      }
    }

    commitPreservedValues(
      source: DeferredRegistry | null,
      pageData: PageData,
    ): DeferredRegistry | null {
      if (!this.preservedSource || this.preservedSource !== source || !this.preservedKeys) {
        return null;
      }
      this.preservedSource.retainOnly(this.preservedKeys, pageData.props);
      return this.preservedSource;
    }

    // oxlint-disable-next-line no-unused-private-class-members -- preserveValuesFrom calls this on the source registry.
    private applyPreservedValues(pageData: PageData): Set<string> | null {
      let keys: Set<string> | null = null;
      for (const key of Object.keys(this.keyRefs)) {
        if (pageData.props[key] === null && this.props[key] !== undefined) {
          pageData.props[key] = this.props[key];
          (keys ??= new Set()).add(key);
        }
      }
      return keys;
    }

    /** Settle one group with a value, even `undefined`, or an error. */
    resolve(
      group: string,
      outcome: { value: unknown } | { error: unknown; status?: number | undefined },
    ): void {
      if (!this.active) {
        return;
      }
      if ('value' in outcome) {
        this.resolveGroup(group, outcome.value);
      } else {
        this.rejectGroup(group, String(outcome.error), outcome.status);
      }
      this.notify();
    }

    rejectPending(error: string, notify = true): void {
      if (!this.active) {
        return;
      }

      for (const [key, ref] of Object.entries(this.keyRefs)) {
        if (adapter.isLoading(ref)) {
          const updated = adapter.rejectDeferred(ref, error);
          this.keyRefs[key] = updated;
          this.props[key] = updated;
        }
      }
      if (notify) {
        this.notify();
      }
    }

    dispose(): void {
      if (!this.active) {
        return;
      }
      this.rejectPending('Navigation disposed before deferred props resolved', false);
      this.active = false;
    }

    // oxlint-disable-next-line no-unused-private-class-members -- commitPreservedValues calls this on the preserved registry.
    private retainOnly(keys: Set<string>, props: Record<string, unknown>): void {
      const keyRefs: Record<string, unknown> = {};
      for (const [key, ref] of Object.entries(this.keyRefs)) {
        if (keys.has(key)) {
          keyRefs[key] = ref;
          props[key] = this.props[key];
        } else if (adapter.isLoading(ref)) {
          adapter.rejectDeferred(ref, 'Navigation disposed before deferred props resolved');
        }
      }
      // Groups keep every key so a group resolves with its original shape.
      // Keys dropped from keyRefs are skipped when the group settles.
      this.props = props;
      this.keyRefs = keyRefs;
      this.notify();
    }

    /** A one-key group takes the raw value; a larger group takes each key from the object. */
    private resolveGroup(group: string, data: unknown): void {
      const keys = this.groups[group] ?? (this.keyRefs[group] ? [group] : []);
      if (keys.length === 1) {
        this.resolveKey(keys[0], data);
        return;
      }
      const values =
        typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
      for (const key of keys) {
        this.resolveKey(key, values[key]);
      }
    }

    private resolveKey(key: string, value: unknown): void {
      const ref = this.keyRefs[key];
      if (!ref || !adapter.isLoading(ref)) {
        return;
      }
      const updated = adapter.resolveDeferred(ref, value);
      this.keyRefs[key] = updated;
      this.props[key] = updated;
    }

    private rejectGroup(group: string, error: string, status?: number): void {
      const keys = this.groups[group] ?? Object.keys(this.keyRefs);
      for (const key of keys) {
        const ref = this.keyRefs[key];
        if (ref && adapter.isLoading(ref)) {
          const updated = adapter.rejectDeferred(ref, error, status);
          this.keyRefs[key] = updated;
          this.props[key] = updated;
        }
      }
    }
  }

  const _resourceDeferredRegistries = new WeakMap<
    PageNavigationResource<Component>,
    DeferredRegistry
  >();
  const _preservedDeferredResources = new WeakMap<
    DeferredRegistry,
    PageNavigationResource<Component>
  >();

  /** Route id for a non-island page that static page data can serve, or null. */
  function matchStaticPageId(pathname: string | null): string | null {
    const matchedId = matchPathname(pathname);
    return matchedId &&
      !routeMeta[matchedId]?.island &&
      routeMeta[matchedId]?.prerender !== false &&
      components[matchedId]
      ? matchedId
      : null;
  }

  async function loadStaticPageDataFile(
    fetchUrl: string,
    signal?: AbortSignal,
    purpose?: FetchPurpose,
    followup = false,
  ): Promise<StaticPageDataResult | null> {
    const pathname = resolvePathname(fetchUrl || window.location.pathname);
    const matchedId = matchStaticPageId(pathname);
    if (pathname === null || !matchedId) {
      return null;
    }

    // A prefetch says so, as the dynamic page request does, so the server can tell
    // it from a visit. A fetch after an HTML answer says so too: the server already
    // saw that navigation. The file and its cache key do not depend on these headers.
    const headers = {
      Accept: 'application/json',
      ...(purpose ? { Purpose: purpose } : {}),
      ...(followup ? { [PAGE_DATA_FOLLOWUP_HEADER]: 'true' } : {}),
    };
    try {
      const pageDataResponse = await fetch(getStaticPageDataUrl(pathname), {
        headers,
        signal,
        priority: purpose === 'prefetch' ? 'low' : undefined,
      });
      if (pageDataResponse.ok) {
        const pageData = decodePageData<PageData>(await pageDataResponse.json());
        if (isUsablePageData(pageData, matchedId)) {
          return { pageData, resolvedDeferred: true };
        }
      } else {
        await cancelUnreadResponse(pageDataResponse);
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw abortError();
      }
    }

    return null;
  }

  async function loadStaticPageData(
    fetchUrl: string,
    response: Response,
    signal?: AbortSignal,
    verifyPageResponse = false,
    purpose?: FetchPurpose,
  ): Promise<StaticPageDataResult | null> {
    if (!response.ok) {
      return null;
    }

    const matchedId = matchStaticPageId(resolvePathname(fetchUrl || window.location.pathname));
    if (!matchedId) {
      return null;
    }

    const contentType = response.headers.get('content-type') || '';
    if (contentType && !contentType.includes('text/html')) {
      return null;
    }

    if (verifyPageResponse) {
      const pageData = parsePageDataFromHtml(await response.text());
      // oxlint-disable-next-line quality/no-known-value-widening -- Validate the prefetched response before it can select a page.
      if (!isUsablePageData(pageData, matchedId)) {
        return null;
      }
      // Props the loader returned for the document belong to it alone; the
      // page-data file holds the client navigation's.
      if (!pageData.deferredKeys && !pageData.documentProps) {
        return { pageData, resolvedDeferred: false };
      }
      return loadStaticPageDataFile(fetchUrl, signal, purpose, true);
    }

    const filePageData = await loadStaticPageDataFile(fetchUrl, signal, purpose, true);
    if (filePageData) {
      return filePageData;
    }

    const pageData = parsePageDataFromHtml(await response.text());
    // oxlint-disable-next-line quality/no-known-value-widening -- Cached data needs the same validation as a new response.
    if (!isUsablePageData(pageData, matchedId) || pageData.deferredKeys || pageData.documentProps) {
      return null;
    }
    return { pageData, resolvedDeferred: false };
  }

  /** A null payload requests a document load only if the response can be reused for a visit. */
  async function fetchPrefetchPageData(
    url: string,
    signal?: AbortSignal,
  ): Promise<{
    data: PageData | null;
    reuse: 'visit' | 'prefetch' | 'none';
  }> {
    if (STATIC_PAGE_DATA_ENABLED && STATIC_PAGE_DATA_FAST_PATH) {
      const file = await loadStaticPageDataFile(url, signal, 'prefetch');
      if (file) {
        return { data: file.pageData, reuse: 'visit' };
      }
    }

    const result = await fetchPageResponse(pageRequestUrl(url), {
      method: 'GET',
      signal,
      priority: 'low',
      headers: {
        'X-VoidPages': 'true',
        'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        ...buildHeaders(pageBuild),
        Accept: 'application/json',
        Purpose: 'prefetch',
      },
    });
    const response = result?.response;
    if (!response) {
      return { data: null, reuse: 'none' };
    }
    try {
      // A visit against a different deployment must take the guarded document reload path.
      const servedBy = response.headers.get(PAGES_BUILD_HEADER);
      if (servedBy !== null && isStaleBuild(pageBuild, servedBy)) {
        stalePrefetches.set(url, servedBy);
        return { data: null, reuse: 'visit' };
      }

      const reuse = variesOnPurpose(response.headers) ? 'prefetch' : 'visit';
      if (result.redirectedTo || response.status === 204) {
        return { data: null, reuse: response.ok ? reuse : 'none' };
      }
      if (!response.headers.get('X-VoidPages')) {
        if (!response.ok) {
          return { data: null, reuse: 'none' };
        }
        const file = await loadStaticPageData(
          url,
          response,
          signal,
          !STATIC_PAGE_DATA_FAST_PATH,
          'prefetch',
        );
        return { data: file?.pageData ?? null, reuse };
      }
      const data = decodePageData<PageData>(await response.json());
      // Cache-Control governs HTTP caches. This in-memory cache follows cacheFor, so
      // signed-in pages, which the server marks no-store, can still be reused.
      return { data, reuse: !response.ok || data.deferredErrors ? 'none' : reuse };
    } finally {
      await cancelUnreadResponse(response);
    }
  }

  const deferredWindow = window as DeferredWindow;
  deferredWindow.__resolveDeferred = (group: string, data: unknown, serialized?: boolean) =>
    _htmlDeferredRegistry?.resolve(group, { value: serialized ? decodePageData(data) : data });
  deferredWindow.__rejectDeferred = (group: string, error: unknown, status?: number) =>
    _htmlDeferredRegistry?.resolve(group, { error, status });

  function commitHashNavigation(
    effectiveFetchUrl: string,
    hash: string,
    options: VisitOptions,
    writeHistory: boolean,
  ): void {
    if (writeHistory) {
      writeEntry(effectiveFetchUrl + hash, !!options.replace);
    }
    _currentFetchUrl = effectiveFetchUrl;
    _currentUrl = effectiveFetchUrl;
    scrollRestoration.commit();
    addRenderedKey();
    restoreScroll(options._scrollPosition, hash);
  }

  /**
   * Calls the newest `clientProps` of a page for a URL. Returns null when the page has
   * none or it leaves the URL to the loader, and throws when it returns something other
   * than a props object.
   */
  function clientPropsFor(
    loaded: PageComponentModule<Component>,
    match: PageRouteMatch,
    url: string,
  ): object | null {
    const { clientProps } = newestPageModule(match.id, loaded);
    if (typeof clientProps !== 'function') {
      return null;
    }
    const args: PageClientPropsArgs = {
      params: match.params,
      query: pageUrlQuery(url),
      url: resolveRenderedPageUrl(url, window.location.origin),
    };
    const props = (clientProps as (args: PageClientPropsArgs) => unknown)(args);
    if (props === undefined || props === null) {
      return null;
    }
    if (typeof props !== 'object' || isThenable(props)) {
      throw new TypeError(
        `pages: clientProps in '${match.id}' must return the page's props object, or undefined to run the loader.`,
      );
    }
    return props;
  }

  /**
   * Whether a client navigation to this URL would render from `clientProps` right now.
   * Deferred props it returns are discarded: the navigation calls it again.
   */
  function rendersFromClientProps(
    loaded: PageComponentModule<Component>,
    match: PageRouteMatch,
    url: string,
  ): boolean {
    if (_committedSession !== _sessionChanges) {
      return false;
    }
    let props: object | null;
    try {
      props = clientPropsFor(loaded, match, url);
    } catch {
      // The navigation reports the error.
      return true;
    }
    if (props === null) {
      return false;
    }
    for (const value of Object.values(props)) {
      if (isThenable(value)) {
        Promise.resolve(value).catch(() => {});
      }
    }
    return true;
  }

  function prefetchPageData(
    prefetchUrl: string,
    method: string,
    ttl: CacheForResult,
    automatic?: AutomaticPrefetch,
  ): Promise<unknown> | undefined {
    const existing = _prefetchCache.get(prefetchUrl, method);
    if (existing) {
      // A hook retry must not reserve another slot for the same loader.
      if (automatic) {
        return;
      }
      const work = automaticPrefetches.get(existing.response);
      if (work) {
        work.controller = undefined;
      }
      return existing.response;
    }
    const discard = () => {
      if (_prefetchCache.get(prefetchUrl, method)?.response === fetchPromise) {
        _prefetchCache.flush(prefetchUrl, method);
      }
    };
    const fetchPromise: Promise<unknown> = fetchPrefetchPageData(
      prefetchUrl,
      automatic?.controller?.signal,
    )
      .then(
        ({ data, reuse }) => {
          if (reuse === 'prefetch') {
            prefetchOnlyResponses.add(fetchPromise);
          }
          if (reuse === 'none') {
            discard();
          }
          return data;
        },
        (error: unknown) => {
          discard();
          throw error;
        },
      )
      .finally(() => automaticPrefetches.delete(fetchPromise));
    if (automatic) {
      automaticPrefetches.set(fetchPromise, automatic);
    }
    _prefetchCache.set(prefetchUrl, method, fetchPromise, ttl);
    return fetchPromise;
  }

  function prefetchIslandDocument(url: string, automatic?: AutomaticPrefetch): Promise<void> {
    const href = resolveRenderedPageUrl(url, window.location.origin).href;
    const existing = Array.from(
      document.querySelectorAll<HTMLLinkElement>('link[rel~="prefetch"][href]'),
    ).find((link) => link.href === href);
    if (existing) {
      const work = automaticPrefetches.get(existing);
      if (!automatic && work) {
        work.controller = undefined;
      }
      return Promise.resolve();
    }

    const link = document.createElement('link');
    const signal = automatic?.controller?.signal;
    if (signal && !link.relList.supports('prefetch')) {
      return Promise.resolve();
    }
    link.rel = 'prefetch';
    link.href = href;
    link.as = 'document';
    const loaded =
      automatic && signal
        ? new Promise<void>((resolve) => {
            automaticPrefetches.set(link, automatic);
            const finish = () => {
              automaticPrefetches.delete(link);
              signal.removeEventListener('abort', discard);
              link.onload = link.onerror = null;
              resolve();
            };
            const discard = () => {
              link.remove();
              finish();
            };
            signal.addEventListener('abort', discard, { once: true });
            link.onload = finish;
            link.onerror = discard;
          })
        : Promise.resolve();
    // oxlint-disable-next-line unicorn/prefer-dom-node-append -- Workers types give append a different signature.
    document.head.appendChild(link);
    return loaded;
  }

  /**
   * Renders a page from its `clientProps` export without requesting page data. Returns
   * null to request it as usual: the page's code failed to load (often a newer
   * deployment, which the page-data request detects and recovers from), the module
   * has no `clientProps`, or it returned nothing for this URL.
   */
  async function loadClientPropsShell(
    match: PageRouteMatch,
    fetchUrl: string,
    loading: LoadingPage<Component>,
    signal: AbortSignal,
    deferredRegistry: DeferredRegistry,
  ): Promise<PageNavigationResult<Component> | null> {
    let module: PageComponentModule<Component>;
    let component: Component;
    let layouts: Array<Component>;
    try {
      [module, [component, layouts]] = await Promise.race([
        Promise.all([loading.module, loading.rendered]),
        abortSignalPromise(signal),
      ]);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        throw abortError();
      }
      return null;
    }
    // The session can change while the page or its layouts are downloading.
    if (_committedSession !== _sessionChanges) {
      return null;
    }
    const pageData: PageData = {
      component: match.id,
      props: {},
      params: match.params,
      query: pageUrlQuery(fetchUrl),
      shared: _committedShared,
      url: fetchUrl,
      errors: null,
      ...(_defaultHead && { head: _defaultHead }),
    };
    let props: object | null;
    try {
      props = clientPropsFor(module, match, fetchUrl);
      if (props === null) {
        return null;
      }
    } catch (error) {
      if (!hasBoundaries) {
        throw error;
      }
      return recoverImportFailure(pageData, error);
    }
    // A promise stands for a deferred prop: the page renders now and receives the value
    // when it settles, as with `defer()` in the loader.
    pageData.props = { ...(props as Record<string, unknown>) };
    const pending = Object.entries(pageData.props).filter(
      (entry): entry is [string, PromiseLike<unknown>] => isThenable(entry[1]),
    );
    if (pending.length > 0) {
      pageData.deferredKeys = Object.fromEntries(pending.map(([key]) => [key, key]));
    }
    deferredRegistry.setup(pageData);
    for (const [key, value] of pending) {
      Promise.resolve(value).then(
        (resolved) => deferredRegistry.resolve(key, { value: resolved }),
        (error: unknown) =>
          deferredRegistry.resolve(key, {
            error: error instanceof Error ? error.message : error,
            status: isRecoverableHttpException(error) ? error.status : undefined,
          }),
      );
    }
    return { pageData, component, layouts };
  }

  async function loadNavigationShell(
    id: number,
    url: string,
    fetchUrl: string,
    method: string,
    options: VisitOptions,
    signal: AbortSignal,
    commitTarget: NavigationCommitTarget,
    deferredRegistry: DeferredRegistry,
  ): Promise<PageNavigationResult<Component> | undefined> {
    /** A document load that needs no question must not raise the browser's own. */
    const openDocument = (href: string) => {
      if (mayLeaveWithoutAsking(options) || !hasUnsavedChanges(options._leaveConsent)) {
        allowUnload();
      }
      loadDocument(href);
    };
    // Page data only comes from this origin. Other http(s) URLs get a full page
    // load. Capacitor's iOS WebView uses capacitor: for local pages.
    // Unsafe schemes (javascript:, data:, ...) must never reach location.href.
    // Check the scheme first: a blob: URL reports the origin that created it.
    const requestUrl = pageRequestUrl(url);
    const target = new URL(requestUrl, window.location.origin);
    if (
      target.protocol !== 'http:' &&
      target.protocol !== 'https:' &&
      target.protocol !== 'capacitor:'
    ) {
      throw new Error(`Void Router: refusing to navigate to a ${target.protocol} URL.`);
    }
    if (!isSameOrigin(target, window.location.origin)) {
      if (method !== 'GET') {
        throw new Error('Void Router: non-GET visits must target the current origin.');
      }
      openDocument(url);
      return undefined;
    }

    if (method !== 'GET') {
      _prefetchCache.flushAll();
      clearPagePrefetches();
    }

    // Start known GET route imports alongside data. The response still selects
    // the rendered component, since middleware may rewrite or redirect the URL.
    const matchedPage = method === 'GET' ? matchRouteParams(fetchUrl) : null;
    const matchedComponentId = matchedPage?.id ?? null;
    const preload =
      matchedComponentId && !routeMeta[matchedComponentId]?.island && components[matchedComponentId]
        ? loadPage(matchedComponentId)
        : null;
    // Start the page's own requests with the visit, unless a recent prefetch already did.
    // A refresh reloads them, as it does the page data. `clientProps` runs once the layouts
    // load too, after this has called `prefetch`.
    let prefetch: PagePrefetchEntry | undefined;
    if (matchedPage && preload) {
      prefetch = runPagePrefetch(
        matchedPage,
        fetchUrl,
        prefetchTtl(options._prefetchCacheFor),
        preload.module,
        options._refresh ? 'refresh' : 'visit',
        signal,
      );
    }
    function renderedPrefetchSignal(page: PageData): AbortSignal | undefined {
      const key = notePageRendered(commitTarget.fetchUrl, page);
      if (prefetch && prefetch.key === key) {
        return prefetch.controller?.signal;
      }
      // A redirect or rewrite can keep the component but change its params or
      // query. The rendered visit no longer owns the original destination's work.
      if (prefetch?.visit === signal) {
        prefetch.visit = undefined;
        if (Date.now() >= prefetch.reusableUntil) {
          removePagePrefetch(prefetch.key, prefetch);
        }
      }
      return undefined;
    }

    // A page with `clientProps` renders as soon as its code loads. `router.refresh()`
    // still asks the server, so middleware and the loader run again.
    if (
      matchedPage &&
      preload &&
      routeMeta[matchedPage.id]?.clientProps &&
      !options._refresh &&
      _committedSession === _sessionChanges
    ) {
      const instant = await loadClientPropsShell(
        matchedPage,
        fetchUrl,
        preload,
        signal,
        deferredRegistry,
      );
      if (instant) {
        if (id !== _nextNavigationId && signal.aborted) {
          throw abortError();
        }
        instant.prefetchSignal = renderedPrefetchSignal(instant.pageData);
        return instant;
      }
    }

    // A visit that fell back after the imports now requests data for the current session.
    commitTarget.session = _sessionChanges;
    const headers: Record<'X-VoidPages' | 'X-VoidPages-Version' | 'Accept', string> &
      Partial<
        Record<
          typeof PRESERVED_QUERY_HEADER | typeof PAGE_ACTION_RESULT_HEADER | 'Content-Type',
          string
        >
      > = {
      'X-VoidPages': 'true',
      'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
      ...buildHeaders(pageBuild),
      Accept: 'application/json',
    };
    if (options._preservedQuery && method !== 'GET') {
      headers[PRESERVED_QUERY_HEADER] = options._preservedQuery;
    }
    const actionTargetId =
      options._onActionResult && method !== 'GET' ? pageActionTargetId(target) : undefined;
    if (actionTargetId) {
      headers[PAGE_ACTION_RESULT_HEADER] = actionTargetId;
    }
    const fetchOptions: PageFetchOptions = { method, headers, signal };

    if (options.data && method !== 'GET') {
      if (hasFiles(options.data)) {
        fetchOptions.body = objectToFormData(options.data as Record<string, unknown>);
      } else {
        headers['Content-Type'] = 'application/json';
        fetchOptions.body = JSON.stringify(options.data);
      }
    }

    let pageData: PageData | undefined;
    if (options._refresh) {
      _prefetchCache.flush(fetchUrl, method);
    }
    let cacheEntry = method === 'GET' ? _prefetchCache.get(fetchUrl, method) : null;
    if (cacheEntry && !cacheEntry.pending && prefetchOnlyResponses.has(cacheEntry.response)) {
      _prefetchCache.flush(fetchUrl, method);
      cacheEntry = null;
    }

    // Prefetch JSON waits for every deferred prop. An unfinished prefetch must
    // not hold up the streamed shell from an ordinary navigation request.
    if (cacheEntry && !cacheEntry.pending) {
      const cachedPageData = await cacheEntry.response;
      _prefetchCache.consume(fetchUrl, method);
      if (cachedPageData === null) {
        if (signal.aborted) {
          throw abortError();
        }
        const staleBuild = stalePrefetches.get(fetchUrl);
        stalePrefetches.delete(fetchUrl);
        if (staleBuild !== undefined && !claimDocumentReload(url)) {
          // The last reload landed on the same old document; see the visit path below.
          showTerminalPageError(url);
          return undefined;
        }
        openDocument(url);
        return undefined;
      }
      // Deferred initialization and adapters mutate props; retain the cached wire payload.
      pageData = clonePageData(cachedPageData as PageData);
      deferredRegistry.setup(pageData, true);
      if (!_prefetchCache.isFresh(cacheEntry)) {
        void fetchPrefetchPageData(fetchUrl)
          .then(({ data, reuse }) => {
            if (data && reuse === 'visit' && _prefetchCache.get(fetchUrl, method) === cacheEntry) {
              _prefetchCache.flush(fetchUrl, method);
              _prefetchCache.set(
                fetchUrl,
                method,
                Promise.resolve(data),
                PREFETCH_DEFAULT_CACHE_FOR,
              );
            }
          })
          .catch(() => {});
      }
    } else {
      if (method === 'GET' && STATIC_PAGE_DATA_ENABLED && STATIC_PAGE_DATA_FAST_PATH) {
        const staticPageData = await loadStaticPageDataFile(fetchUrl, signal);
        if (staticPageData) {
          pageData = staticPageData.pageData;
          _prefetchCache.set(
            fetchUrl,
            method,
            Promise.resolve(clonePageData(pageData)),
            PREFETCH_DEFAULT_CACHE_FOR,
          );
          deferredRegistry.setup(pageData, staticPageData.resolvedDeferred);
        }
      }

      const fetched =
        pageData === undefined
          ? method === 'GET'
            ? await fetchPageResponse(requestUrl, fetchOptions)
            : await fetchPages(requestUrl, fetchOptions)
          : null;
      let response = fetched?.response ?? null;
      // A 307 or 308 answers a mutation with a mutation, whatever URL it lands on.
      const answeredMethod = fetched?.method ?? method;

      if (pageData === undefined && !response) {
        openDocument(url);
        return undefined;
      }

      if (fetched?.redirectedTo) {
        const redirectUrl = new URL(fetched.redirectedTo, window.location.origin);
        if (!isSameOrigin(redirectUrl, window.location.origin)) {
          openDocument(fetched.redirectedTo);
          return undefined;
        }
        // The fetch transport followed the redirect: treat the final response as the GET
        // result for the destination instead of fetching it a second time.
        method = 'GET';
        fetchUrl = redirectUrl.pathname + redirectUrl.search;
        url = fetchUrl + redirectUrl.hash;
        commitTarget.fetchUrl = fetchUrl;
        commitTarget.hash = redirectUrl.hash;
        commitTarget.method = method;
      }

      // The destination was rendered by another deployment, so this tab's chunks
      // are gone. Treat the payload as absent: the document load below lands on the
      // requested destination with its query and hash. A mutation has already run,
      // so only a GET answer is allowed here, which includes the page a mutation was
      // redirected to with a 303. A response that names no build, from an older
      // Void, is not evidence of a new one.
      const servedBy = response?.headers.get(PAGES_BUILD_HEADER) ?? null;
      if (answeredMethod === 'GET' && servedBy !== null && isStaleBuild(pageBuild, servedBy)) {
        // A newer visit owns the page now. Leaving it is not this visit's call, and
        // neither is the reload this tab may spend.
        if (signal.aborted) {
          throw abortError();
        }
        if (claimDocumentReload(url)) {
          response = null;
          pageData = undefined;
        } else {
          // The last reload landed on the same old document, so this payload would
          // replace the page with components that cannot load here, and reloading
          // again would loop. Stop, and leave the tab a way out.
          showTerminalPageError(url);
          return undefined;
        }
      }

      if (pageData === undefined && !response) {
        openDocument(url);
        return undefined;
      }

      if (response && method !== 'GET' && !response.ok) {
        throw await createActionErrorFromResponse(response, fetchUrl);
      }

      if (
        response?.ok &&
        options._onActionResult &&
        actionTargetId &&
        isPageActionResult(response.headers)
      ) {
        signal.throwIfAborted();
        if (
          response.headers.get(PAGE_ACTION_RESULT_HEADER) === actionTargetId &&
          (!fetched?.redirectedTo || fetchUrl === target.pathname + target.search)
        ) {
          const text = await response.text();
          signal.throwIfAborted();
          const payload: unknown = parse(text);
          if (!isPlainObject(payload) || !Object.hasOwn(payload, 'result')) {
            throw new Error('pages: Invalid action result payload.');
          }
          options._onActionResult(payload.result);
          if (_pendingResource?.id === id) {
            _pendingResource = null;
          }
          return undefined;
        }
      }

      if (response && !response.headers.get('X-VoidPages')) {
        if (method === 'GET') {
          const staticPageData = await loadStaticPageData(
            fetchUrl,
            response,
            signal,
            !STATIC_PAGE_DATA_FAST_PATH,
          );
          if (staticPageData) {
            pageData = staticPageData.pageData;
            deferredRegistry.setup(pageData, staticPageData.resolvedDeferred);
          } else {
            openDocument(url);
            return undefined;
          }
        } else {
          openDocument(url);
          return undefined;
        }
      }

      const contentType = response?.headers.get('content-type') || '';

      if (pageData !== undefined) {
        // Static page-data fallback already loaded the page object.
      } else if (!response) {
        openDocument(url);
        return undefined;
      } else if (contentType.includes('application/x-ndjson')) {
        if (!response.body) {
          throw new Error('pages: Missing response body for streamed page data.');
        }
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let firstLine = true;

        const processLines = () => {
          let newlineIdx;
          while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newlineIdx);
            buffer = buffer.slice(newlineIdx + 1);
            if (!line) {
              continue;
            }

            if (firstLine) {
              pageData = deserializePageData<PageData>(line);
              deferredRegistry.setup(pageData);
              firstLine = false;
            } else {
              const msg = deserializePageData<{
                __deferred?: string;
                data?: unknown;
                error?: unknown;
                status?: number;
              }>(line);
              if (msg.__deferred) {
                deferredRegistry.resolve(
                  msg.__deferred,
                  msg.error === undefined
                    ? { value: msg.data }
                    : { error: msg.error, status: msg.status },
                );
              }
            }
          }
        };

        while (firstLine) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          processLines();
        }

        void (async () => {
          try {
            while (!signal.aborted) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              buffer += decoder.decode(value, { stream: true });
              processLines();
            }
          } catch (e: unknown) {
            if (!(e instanceof Error) || e.name !== 'AbortError') {
              deferredRegistry.rejectPending('Stream closed before resolution');
            }
          }
        })();
      } else {
        pageData = decodePageData<PageData>(await response.json());
        deferredRegistry.setup(pageData);
      }

      if (
        CACHE_VISITED_PAGE_DATA &&
        method === 'GET' &&
        response?.ok &&
        response.headers.get('X-VoidPages') &&
        pageData?.component === matchRoute(fetchUrl) &&
        !pageData.deferredKeys
      ) {
        _prefetchCache.set(
          fetchUrl,
          method,
          Promise.resolve(clonePageData(pageData)),
          PREFETCH_DEFAULT_CACHE_FOR,
        );
      }
    }

    if (!pageData) {
      throw new Error('pages: Missing page payload.');
    }
    pageData = withPageQuery(pageData, commitTarget.fetchUrl);

    if (method !== 'GET') {
      deferredRegistry.preserveValuesFrom(_committedDeferredRegistry, pageData);
      commitTarget.fetchUrl = withoutActionKey(fetchUrl, pageData.url);
    }

    // Reuse the preload only if the response selects the matched page; redirects
    // or rewrites may select another. Cancellation stops waiting for the imports.
    if (!components[pageData.component]) {
      openDocument(url);
      return undefined;
    }
    let component: Component;
    let layouts: Array<Component>;
    try {
      [component, layouts] = await Promise.race([
        (matchedComponentId === pageData.component && preload
          ? preload
          : loadPage(pageData.component)
        ).rendered,
        abortSignalPromise(signal),
      ]);
    } catch (error) {
      if (isAbortError(error) || signal.aborted || method !== 'GET') {
        throw error;
      }
      _prefetchCache.flush(fetchUrl);
      // A deploy can remove chunks this tab still names, and a network failure can pass.
      // Load the page as a new document once before showing an error.
      if (claimDocumentReload(url)) {
        openDocument(url);
        return undefined;
      }
      try {
        const recovered = await Promise.race([
          recoverImportFailure(pageData, error),
          abortSignalPromise(signal),
        ]);
        ({ pageData, component, layouts } = recovered);
        deferredRegistry.setup(pageData);
      } catch (failure) {
        if (signal.aborted || isAbortError(failure)) {
          throw failure;
        }
        showTerminalPageError(url, { error: failure, dev: config.dev, stage: 'failed to load' });
        return undefined;
      }
    }

    if (id !== _nextNavigationId && signal.aborted) {
      throw abortError();
    }

    return { pageData, component, layouts, prefetchSignal: renderedPrefetchSignal(pageData) };
  }

  function makeCommit(
    commitTarget: NavigationCommitTarget,
    options: VisitOptions,
    shell: Promise<PageNavigationResult<Component> | undefined>,
    deferredRegistry: DeferredRegistry,
    resourceId: number,
    getResource: () => PageNavigationResource<Component>,
  ): PageNavigationResource<Component>['commit'] {
    let committed = false;
    return async (keepElementScroll) => {
      if (committed) {
        return false;
      }
      committed = true;
      const result = await shell;
      if (!result) {
        return false;
      }
      // A newer visit committed while this one was being applied. Committing now would put
      // back this page's URL, head, scroll and Deferred ownership over the newer page.
      if (resourceId < _urlNavigationId) {
        return false;
      }
      // Mutations that update the current page keep scroll. A redirect's GET
      // response or an action that opens another page follows normal navigation.
      const preserveScroll =
        options.preserveScroll ??
        (commitTarget.method !== 'GET' &&
          commitTarget.fetchUrl === window.location.pathname + window.location.search);
      // Write history before anything else changes. Disposing the previous page and handing
      // over its Deferred values cannot be undone, so a failed write must find them untouched.
      // preserveState only controls component state; back/forward traversal already moved history.
      if (!options._popstate) {
        const historyUrl = commitTarget.fetchUrl + commitTarget.hash;
        const resource = getResource();
        const currentDocumentUrl = window.location.pathname + window.location.search;
        const replaceHistory =
          !!options.replace ||
          (resource.method !== 'GET' && historyUrl === currentDocumentUrl + commitTarget.hash);
        try {
          writeEntry(historyUrl, replaceHistory);
        } catch (error) {
          if (_pendingResource?.id === resourceId) {
            _pendingResource = null;
          }
          resource.dispose();
          throw error;
        }
      }
      _urlNavigationId = resourceId;
      if (_pendingResource?.id === resourceId) {
        _pendingResource = null;
      }
      const previousResource = _committedResource;
      const previousDeferredRegistry = _committedDeferredRegistry;
      const preservedDeferredRegistry = deferredRegistry.commitPreservedValues(
        previousDeferredRegistry,
        result.pageData,
      );
      _committedResource = getResource();
      const previousResourceOwnsPreservedRegistry = Boolean(
        previousResource &&
        preservedDeferredRegistry &&
        _resourceDeferredRegistries.get(previousResource) === preservedDeferredRegistry,
      );
      if (
        previousResource &&
        previousResource !== _committedResource &&
        !previousResourceOwnsPreservedRegistry
      ) {
        previousResource.dispose();
      }
      if (previousResource && preservedDeferredRegistry && previousResourceOwnsPreservedRegistry) {
        _preservedDeferredResources.set(preservedDeferredRegistry, previousResource);
      }
      _committedDeferredRegistry = preservedDeferredRegistry ?? deferredRegistry;
      _committedDeferredRegistry.markCommitted();
      const preservedDeferredResource = previousDeferredRegistry
        ? _preservedDeferredResources.get(previousDeferredRegistry)
        : undefined;
      if (previousDeferredRegistry && previousDeferredRegistry !== _committedDeferredRegistry) {
        previousDeferredRegistry.dispose();
        if (
          preservedDeferredResource &&
          preservedDeferredResource !== previousResource &&
          preservedDeferredResource !== _committedResource
        ) {
          preservedDeferredResource.dispose();
        }
        _preservedDeferredResources.delete(previousDeferredRegistry);
      }
      if (preservedDeferredRegistry && preservedDeferredRegistry !== deferredRegistry) {
        deferredRegistry.dispose();
      }
      applyClientHead(result.pageData.head);
      _committedShared = result.pageData.shared;
      _committedSession = commitTarget.session;
      _defaultHead = result.pageData.defaultHead ?? result.pageData.head;
      _currentFetchUrl = commitTarget.fetchUrl;
      _currentUrl = commitTarget.fetchUrl;
      scrollRestoration.commit();
      // The page on screen owns its entry now, so the entries shallow visits wrote for the
      // page before it no longer render without a fetch.
      _renderedKeys.clear();
      addRenderedKey();
      _scrollNavigationId = resourceId;

      requestAnimationFrame(() => {
        if (_scrollNavigationId !== resourceId) {
          return;
        }
        if (preserveScroll) {
          keepElementScroll?.();
          return;
        }
        scrollShownPage(
          options._scrollPosition,
          commitTarget.hash,
          // A newer visit started before this frame. Its page must not take this target.
          resourceId === _nextNavigationId,
        );
      });
      return true;
    };
  }

  let initialPageData = withPageQuery(readInitialPageData(), _currentFetchUrl);
  // Matched on first use: start-up doesn't run the route matcher.
  initialRender = { url: _currentFetchUrl, page: initialPageData };
  let initialComponent: Component;
  let initialLayouts: Array<Component>;
  try {
    [initialComponent, initialLayouts] = await loadPage(initialPageData.component).rendered;
    clearMissingFilesReloads();
  } catch (error) {
    // The server's markup stays on screen while the page waits for its missing files.
    if (await window.__voidReloadForMissingFiles?.()) {
      return new Promise<never>(() => {});
    }
    // As on a navigation: one new document load, then the nearest boundary or the fallback.
    if (claimDocumentReload(window.location.href, { startup: true })) {
      loadDocument(window.location.href);
      return new Promise<never>(() => {});
    }
    let recovered: PageNavigationResult<Component>;
    try {
      recovered = await recoverImportFailure(initialPageData, error);
    } catch (failure) {
      showTerminalPageError(undefined, {
        error: failure,
        dev: config.dev,
        stage: 'failed to load',
      });
      return new Promise<never>(() => {});
    }
    ({
      pageData: initialPageData,
      component: initialComponent,
      layouts: initialLayouts,
    } = recovered);
    // The boundary renders in the browser in place of the server's markup, as on a page with
    // `ssr = false`. Svelte and Solid mount next to existing content, so remove it.
    const app = document.getElementById('app');
    app?.setAttribute('data-void-ssr', 'false');
    app?.replaceChildren();
  }

  if (
    CACHE_VISITED_PAGE_DATA &&
    initialPageData.url === _currentFetchUrl &&
    initialPageData.component === matchRoute(_currentFetchUrl) &&
    initialPageData.errors === null &&
    !initialPageData.deferredKeys &&
    !initialPageData.documentProps
  ) {
    _prefetchCache.set(
      _currentFetchUrl,
      'GET',
      Promise.resolve(clonePageData(initialPageData)),
      PREFETCH_DEFAULT_CACHE_FOR,
    );
  }

  _committedShared = initialPageData.shared;
  _defaultHead = initialPageData.defaultHead ?? initialPageData.head;

  const initialDeferredRegistry = new DeferredRegistry();
  initialDeferredRegistry.markCommitted();
  initialDeferredRegistry.setup(initialPageData);
  _committedDeferredRegistry = initialDeferredRegistry;
  _htmlDeferredRegistry = initialDeferredRegistry;

  const engine: PageNavigationEngine<Component> = {
    prefetchScope,
    _hoverDelay: PREFETCH_HOVER_DELAY,
    _prefetchDefaultStrategy: PREFETCH_DEFAULT_STRATEGY,
    initialPageData,
    initialComponent,
    initialLayouts,

    prepareVisit(url, options = {}) {
      // A late hash target of the page being left must not scroll the next one.
      cancelHashTargetWait();
      if (!options._popstate) {
        // Capture the departing page before an adapter replaces or shrinks its DOM.
        scrollRestoration.save();
      }
      const hashIndex = url.indexOf('#');
      const hash = hashIndex !== -1 ? url.slice(hashIndex) : '';
      const fetchUrl = hashIndex !== -1 ? url.slice(0, hashIndex) : url;
      const currentPath = window.location.pathname + window.location.search;
      const effectiveFetchUrl = fetchUrl || currentPath;
      const method = (options.method || 'GET').toUpperCase();
      const id = ++_nextNavigationId;
      // A back/forward visit renders nothing when the entry belongs to the page on screen,
      // including the query variants shallow visits wrote for it. The key decides even when
      // another entry carries the same URL.
      // A pop moves the bar before the page for it commits, so its key comes from the traversal.
      // A programmatic back/forward visit has no traversal and keeps the rendered entry.
      const poppedKey = options._popstate
        ? (scrollRestoration.incomingKey ?? scrollRestoration.currentKey)
        : null;
      // Only a fragment the browser just opened on the visible page, or an entry with no key,
      // may match by URL: two entries can share one address, fragment included, and still
      // belong to different renders.
      const samePageEntry =
        (poppedKey !== null && _renderedKeys.has(poppedKey)) ||
        (effectiveFetchUrl === _currentUrl &&
          (poppedKey === null || scrollRestoration.incomingFragment));
      const samePageBaseUrl = options._popstate ? samePageEntry : effectiveFetchUrl === currentPath;

      if (options.shallow) {
        // A shallow visit moves the URL of the page on screen. Nothing is fetched or rendered,
        // and Deferred values keep their state. It keeps scroll unless asked to reset it. A
        // failed write ends it like any other failed visit: through its shell. A pending
        // navigation keeps running: it renders a page, so it decides where the bar ends up.
        const shallowError = shallowVisitError(
          effectiveFetchUrl,
          _currentFetchUrl,
          method,
          options,
          _pendingResource?.options._popstate === true,
        );
        let shell: Promise<undefined> = Promise.resolve(undefined);
        let wroteUrl: string | undefined;
        if (shallowError) {
          shell = Promise.reject(shallowError);
        } else {
          try {
            writeEntry(effectiveFetchUrl + hash, !!options.replace);
            _currentUrl = effectiveFetchUrl;
            scrollRestoration.commit();
            addRenderedKey();
            wroteUrl = effectiveFetchUrl + hash;
          } catch (error) {
            shell = Promise.reject(error);
          }
          if (wroteUrl && options.preserveScroll === false) {
            _scrollNavigationId = id;
            restoreScroll(options._scrollPosition, hash);
          }
        }
        return {
          id,
          url,
          fetchUrl: effectiveFetchUrl,
          hash,
          destination: { fetchUrl: effectiveFetchUrl, hash },
          method,
          options,
          immediate: true,
          ...(wroteUrl ? { clientOnlyUrl: wroteUrl } : {}),
          shell,
          abort() {},
          async commit() {
            return true;
          },
          dispose() {},
        };
      }

      const isSamePageHashNavigation =
        options.preserveState !== false &&
        !options._refresh &&
        samePageBaseUrl &&
        method === 'GET' &&
        !options.data &&
        Boolean(hash || options._popstate);

      _pendingResource?.abort();
      _pendingResource = null;

      if (isSamePageHashNavigation) {
        // A failed history write ends this visit like any other failed visit: through its shell.
        let shell: Promise<undefined> = Promise.resolve(undefined);
        let wroteUrl: string | undefined;
        try {
          commitHashNavigation(effectiveFetchUrl, hash, options, !options._popstate);
          _scrollNavigationId = id;
          // A shallow history entry can replace a keyed panel when the adapter publishes
          // the URL. Restore only replacements after render, leaving retained panes alone.
          if (options._popstate && options._scrollPosition?.elements?.length) {
            const restore = keepNamedElementScroll(options._scrollPosition.elements);
            requestAnimationFrame(() => {
              if (_scrollNavigationId === id) {
                restore();
              }
            });
          }
          wroteUrl = effectiveFetchUrl + hash;
        } catch (error) {
          shell = Promise.reject(error);
        }
        return {
          id,
          url,
          fetchUrl: effectiveFetchUrl,
          hash,
          destination: { fetchUrl: effectiveFetchUrl, hash },
          method,
          options,
          immediate: true,
          ...(wroteUrl ? { clientOnlyUrl: wroteUrl } : {}),
          shell,
          abort() {},
          // Same-page hash visits commit right away. They do not stop an older visit
          // whose page is already on screen from committing its URL.
          async commit() {
            return true;
          },
          dispose() {},
        };
      }

      if (options._popstate) {
        // The browser has already moved to this entry. A same-page hash entry is left out
        // above: it renders nothing, so an older page on screen still commits its URL.
        _urlNavigationId = id;
      }

      const controller = new AbortController();
      const deferredRegistry = new DeferredRegistry();
      const commitTarget = { fetchUrl: effectiveFetchUrl, hash, method, session: _sessionChanges };
      const shell = loadNavigationShell(
        id,
        url,
        effectiveFetchUrl,
        method,
        options,
        controller.signal,
        commitTarget,
        deferredRegistry,
      );

      let commitResource: PageNavigationResource<Component>['commit'] = skipCommit;
      const stop = () => {
        if (_pendingResource?.id === id) {
          _pendingResource = null;
        }
        controller.abort(abortError());
        deferredRegistry.dispose();
      };
      // A rejected shell never commits, so no later commit will dispose it.
      void shell.catch(stop);
      const resource: PageNavigationResource<Component> = {
        id,
        url,
        fetchUrl: effectiveFetchUrl,
        hash,
        destination: commitTarget,
        method,
        options,
        immediate: false,
        ...((options._popstate || options._refresh) && addressIsAhead()
          ? { entry: currentHistoryEntry() }
          : {}),
        shell,
        abort: stop,
        commit(keepElementScroll) {
          return commitResource(keepElementScroll);
        },
        dispose: stop,
      };
      _resourceDeferredRegistries.set(resource, deferredRegistry);
      commitResource = makeCommit(
        commitTarget,
        options,
        shell,
        deferredRegistry,
        id,
        () => resource,
      );
      _pendingResource = resource;
      return resource;
    },

    prefetch(url, options = {}, automatic) {
      const method = (options.method || 'GET').toUpperCase();
      if (method !== 'GET') {
        throw new Error('Void Router: prefetch() only supports GET requests.');
      }

      // Void matches only the path, which on another site names a different page.
      if (
        !isSameOrigin(resolveRenderedPageUrl(url, window.location.origin), window.location.origin)
      ) {
        return Promise.resolve(undefined);
      }
      const match = matchRouteParams(url);
      if (!match) {
        return Promise.resolve(undefined);
      }
      const { id } = match;

      if (routeMeta[id]?.island) {
        return prefetchIslandDocument(url.split('#')[0], automatic);
      }

      const loading = components[id] ? loadPage(id) : undefined;
      const pageModule = loading?.module;

      const hashIdx = url.indexOf('#');
      const prefetchUrl = hashIdx !== -1 ? url.slice(0, hashIdx) : url;
      const ttl = prefetchTtl(options.cacheFor);
      const hook =
        pageModule === undefined
          ? undefined
          : runPagePrefetch(match, prefetchUrl, ttl, pageModule, 'prefetch', undefined, automatic);
      const signal = automatic?.controller?.signal;
      let loader: Promise<unknown> | undefined;
      const loadData = () => {
        if (!signal?.aborted) {
          loader = prefetchPageData(prefetchUrl, method, ttl, automatic);
        }
        return loader;
      };
      if (automatic) {
        // A rejected hook or flushed loader can be retried while the other is pending.
        automatic.canReuse = () =>
          (!hook || hook.noHook || _pagePrefetches.has(hook.key)) &&
          (!loader || _prefetchCache.has(prefetchUrl, method));
      }
      // A client navigation renders from `clientProps` when it returns props for this
      // URL, so only the URLs it leaves to the loader need page data.
      const data =
        routeMeta[id]?.clientProps && pageModule !== undefined
          ? Promise.all([pageModule, hook?.called]).then(
              ([module]) =>
                rendersFromClientProps(module, match, prefetchUrl) ? undefined : loadData(),
              () => undefined,
            )
          : loadData();
      return automatic
        ? Promise.allSettled([data, pageModule, ...(loading?.layouts ?? []), automatic.hook])
        : Promise.resolve(data);
    },

    flush(url, method = 'GET') {
      const hashIdx = url.indexOf('#');
      const flushUrl = hashIdx !== -1 ? url.slice(0, hashIdx) : url;
      _prefetchCache.flush(flushUrl, method);
      const match = matchRouteParams(flushUrl);
      if (match) {
        removePagePrefetch(pagePrefetchKey(match, flushUrl));
      }
    },

    flushAll() {
      _prefetchCache.flushAll();
      clearPagePrefetches();
    },

    isPrefetched(url) {
      noteInitialRender();
      const target = new URL(url, window.location.origin);
      if (!isSameOrigin(target, window.location.origin)) {
        return false;
      }
      const path = target.pathname + target.search;
      const match = matchRouteParams(path);
      if (match === null) {
        return false;
      }
      const key = pagePrefetchKey(match, path);
      return !_reroutedPagePrefetches.has(key) && isPagePrefetchCurrent(match, key);
    },

    matchPage: matchRouteParams,

    setPopStateHandler(handler) {
      popStateHandler = handler;
    },

    setTraversalGuard(guard) {
      pageTraversalGuard = guard;
    },

    addressIsAhead,

    async returnToShownEntry() {
      // Otherwise the entry in the address bar is this page's, even one the app added itself.
      if (addressIsAhead()) {
        await traversalGuard.returnToShownEntry();
      }
    },

    moveToEntry(entry, url, consent) {
      if (isSameEntry(currentHistoryEntry(), entry)) {
        return false;
      }
      traversalGuard.leaveFor(entry, url, consent);
      return true;
    },

    commitInitialRender() {
      const saved = initialScroll;
      initialScroll = null;
      scrollRestoration.commit();
      if (_nextNavigationId !== 0) {
        return;
      }
      const hash = window.location.hash;
      if (saved) {
        // A reset runs after the render, once a client-rendered page has its hash target.
        scrollShownPage(saved === 'reset' ? null : saved, hash);
      } else if (hash && isUnscrolled()) {
        // The browser jumps to a hash target only while the document loads. One rendered
        // later, by hydration, Suspense or client data, gets the same wait as a navigation.
        // A page that has moved was scrolled by the browser or the reader, so it stays.
        restoreScroll(null, hash);
      }
    },

    start() {
      initialScroll = scrollRestoration.start();
      addRenderedKey();

      initClientHead(initialPageData.head);

      if (deferredWindow.__deferredQueue) {
        for (const entry of deferredWindow.__deferredQueue) {
          if (entry.length === 2) {
            _htmlDeferredRegistry?.resolve(entry[0], { value: entry[1] });
          } else if (entry[3] === true) {
            _htmlDeferredRegistry?.resolve(entry[0], { value: decodePageData(entry[1]) });
          } else {
            _htmlDeferredRegistry?.resolve(entry[0], { error: entry[2], status: entry[3] });
          }
        }
        delete deferredWindow.__deferredQueue;
      }

      if (!SCROLL_RESTORATION) {
        // A document resumed from the back-forward cache keeps its old offset, and the
        // browser may not dispatch popstate for it.
        window.addEventListener('pageshow', (e) => {
          if (!e.persisted) {
            return;
          }
          if (scrollRestoration.ready) {
            scrollShownPage(null, window.location.hash);
          } else {
            // The initial render has not committed, so its hash target may not exist yet.
            initialScroll = 'reset';
          }
        });
      }

      window.addEventListener('popstate', (e) => {
        const url = window.location.pathname + window.location.search + window.location.hash;
        const arrival = traversalGuard.arrive(url);
        if (arrival === 'held') {
          return;
        }
        const saved = scrollRestoration.pop(e.state);
        if (!scrollRestoration.ready && url === initialUrl) {
          // With restoration off, an unkeyed state keeps the reset the document load found.
          initialScroll = SCROLL_RESTORATION ? saved : (saved ?? initialScroll);
          return;
        }
        const options = {
          _scrollPosition: saved === 'reset' ? null : saved,
          _popstate: true,
          _leaveConsent: arrival === 'unguarded' ? undefined : arrival,
        };
        if (popStateHandler) {
          popStateHandler(url, options);
        }
      });
    },
  };

  return engine;
}
