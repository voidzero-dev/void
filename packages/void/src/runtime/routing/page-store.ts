import { PAGES_BUILD_HEADER, STORED_PAGE_PATH, VoidHeader } from '@void/edge';
import { readHeaderList, shouldBypassIsr, usesCspNonce } from '@void/isr/core';
import type { StoredPageStep } from '@void/isr/core';
import type { Context } from 'hono';
import { replaceContextMethod } from '../../pages/context-method.ts';
import { requestNonce } from '../../pages/nonce.ts';
import { followBody } from './followed-body.ts';
import type { FollowedBody } from './followed-body.ts';

/** What a page's last step tells the store that may have a copy of the page. */
export type PageToAnswer = Readonly<{
  /**
   * The request after the routing rules, before middleware rewrote it or changed its headers. Its URL
   * names the copy.
   */
  asked: Request;
  /** The visitor's URL, when a routing rule rewrote it. */
  originalUrl: URL | null;
  /**
   * Whether a copy with these headers is of the page that answers, and not HTML with the nonce of
   * another request when this one already has a policy. `serveWithoutOldNonce` has the final say.
   */
  takesCopy: (copyHeaders: Headers) => boolean;
  render: () => Promise<RenderedPage>;
}>;

type RenderedPage = Readonly<{
  /** With the headers that middleware set. A store returns it unchanged. */
  response: Response;
  /** The headers for its copy. They say `private` when there can be none. */
  copyHeaders: Headers;
}>;

/** Returns the stored copy of a page, or renders it. The server entry has one for a request. */
export type PageStore = (page: PageToAnswer) => Promise<Response>;

type AskedPage = Pick<PageToAnswer, 'asked' | 'originalUrl'> & { store: PageStore };
const askedPages = new WeakMap<Request, AskedPage>();

/** `asked` is a copy of the request that no middleware gets, with the headers that the store goes by. */
function setPageStore(
  request: Request,
  store: PageStore,
  asked = request.clone() as Request,
): void {
  askedPages.set(request, { asked, originalUrl: null, store });
}

const pageToAnswer = ({ req }: Context): AskedPage | undefined =>
  req.method === 'GET' ? askedPages.get(req.raw) : undefined;

/** Whether the next page or route that answers this request can send a stored copy. */
export const asksPageStore = (c: Context): boolean => pageToAnswer(c) !== undefined;

/** A rewritten request uses the store of the one before it. A routing rule names another copy. */
export function keepPageStore(from: Request, to: Request, ruleOriginal?: URL): void {
  const page = askedPages.get(from);
  if (page && ruleOriginal) {
    const { headers, cf } = page.asked;
    const asked = new Request(to.url, { headers, cf });
    askedPages.set(to, { ...page, asked, originalUrl: ruleOriginal });
  } else if (page) {
    askedPages.set(to, page);
  }
}

/** Headers that say which form of a page a request gets: its HTML, or its data for a build of the app. */
const PAGE_FORM_HEADERS = ['X-VoidPages', 'X-VoidPages-Version', PAGES_BUILD_HEADER];

/**
 * Whether a request can still use the store after middleware changed its headers. The store goes by the
 * headers of the visitor, and has the copy for those.
 */
const asksForStoredForm = (request: Request, asked: Request): boolean =>
  !shouldBypassIsr(request) &&
  !request.headers.has('Range') &&
  PAGE_FORM_HEADERS.every((name) => request.headers.get(name) === asked.headers.get(name));

const renderedBodies = new WeakMap<Request, FollowedBody>();

/** Tells the pass that rewrote a request that its response is a page, for `serveForPlatform`. */
export function keepRenderedPage(c: Context, rewritten: Request, response: Response): void {
  if (renderedBodies.get(rewritten)?.isSent) {
    renderedBodies.set(c.req.raw, followBody(c, response));
  }
}

/**
 * The last step of a page or route, after all middleware: sends the stored copy, or renders. Hono adds
 * the headers of middleware to a rendered response. Only a stored copy needs them added here.
 */
export async function answerFromPageStore(
  c: Context,
  render: () => Promise<Response>,
): Promise<Response> {
  const request = c.req.raw;
  const page = pageToAnswer(c);
  if (!page) {
    return render();
  }
  askedPages.delete(request);
  const { asked, originalUrl, store } = page;
  if (!asksForStoredForm(request, asked)) {
    return render();
  }
  const { pathname, search } = new URL(request.url);
  const { pathname: askedPath, search: askedSearch } = new URL(asked.url);
  // Middleware can rewrite to another query of the same page. The visitor's own query isn't in here:
  // the store knows it.
  const path = search === askedSearch ? pathname : pathname + search;
  // Without a policy, a nonce in the HTML does nothing.
  const hasNonce = requestNonce(c) !== undefined && c.get('csp') !== false;
  // Reading `c.res` instead would create Hono's response early.
  const fromMiddleware = c.newResponse(null).headers;
  const usesNonce = (headers: Headers) =>
    hasNonce && headers.get('content-type')?.toLowerCase().startsWith('text/html') === true;
  let rendered: Response | undefined;
  const answer = await store({
    asked,
    originalUrl,
    takesCopy: (copy) =>
      (copy.get(VoidHeader.PagePath.name) ?? askedPath) === path && !usesNonce(copy),
    render: async () => {
      // A `new Response()` that ignores the context doesn't get this, nor any header of middleware.
      c.header(VoidHeader.PageOverrides.name, EVERY_HEADER);
      const changes = recordHeaderChanges(c);
      try {
        const own = await render();
        renderedBodies.set(request, followBody(c, own));
        // Hono merges the headers here, as it would after this step. They are complete before any
        // middleware continues after `next()`.
        c.res = own;
        changes.finish(own);
      } catch (error) {
        c.header(VoidHeader.PageOverrides.name, undefined);
        throw error;
      } finally {
        changes.stop();
      }
      rendered = c.res;
      const takesHeaders = rendered.headers.has(VoidHeader.PageOverrides.name);
      if (takesHeaders) {
        rendered.headers.delete(VoidHeader.PageOverrides.name);
      }
      const copyHeaders = takesHeaders
        ? headersForCopy(fromMiddleware, rendered.headers, changes.seen)
        : new Headers([...rendered.headers, [VoidHeader.PageOverrides.name, EVERY_HEADER]]);
      if (path !== askedPath) {
        copyHeaders.set(VoidHeader.PagePath.name, path);
      }
      if (usesNonce(rendered.headers)) {
        copyHeaders.set('Cache-Control', 'private');
      }
      return { response: rendered, copyHeaders };
    },
  });
  if (answer === rendered) {
    return answer;
  }
  // Hono would write these over the headers of the copy.
  for (const name of new Set(fromMiddleware.keys())) {
    c.header(name, undefined);
  }
  // Like a rendered page, it takes the place of a response that middleware made before `next()`.
  c.res = withMiddlewareHeaders(answer, fromMiddleware);
  return c.res;
}

/** In a copy: the page takes no header of middleware. */
const EVERY_HEADER = '*';

type PageHeaderChange = 'set' | 'append';

/**
 * Records what a page does with each header: it sets or removes one, or it appends to one. The rendered
 * headers alone don't show it when middleware set the same value for this visitor, or sets the header
 * only for others.
 */
function recordHeaderChanges(c: Context) {
  const seen = new Map<string, PageHeaderChange>();
  /** Responses with the `Content-Type` of middleware. Any other gives its own, without `c.header()`. */
  const untyped = new WeakSet<Response>();
  const { header, body, newResponse } = c;
  const noteType = <M extends Context['body'] | Context['newResponse']>(create: M): M => {
    const call = create as (...args: Array<unknown>) => Response;
    return ((data: unknown, init?: ResponseInit | number, headers?: HeadersInit) => {
      const response = call(data, init, headers);
      const own = [typeof init === 'object' ? init.headers : undefined, headers];
      if (!own.some((given) => new Headers(given).has('content-type'))) {
        untyped.add(response);
      }
      return response;
    }) as M;
  };
  const restore = [
    replaceContextMethod(c, 'header', (name, value, options) => {
      const key = name.toLowerCase();
      seen.set(key, options?.append && seen.get(key) !== 'set' ? 'append' : 'set');
      header(name, value, options);
    }),
    replaceContextMethod(c, 'body', noteType(body)),
    replaceContextMethod(c, 'newResponse', noteType(newResponse)),
  ];
  return {
    seen,
    finish: (response: Response) => {
      if (!untyped.has(response)) {
        seen.set('content-type', 'set');
      }
    },
    stop: () => {
      for (const undo of restore) {
        undo();
      }
    },
  };
}

/**
 * The headers of a page's copy, with the list of what the page changed. The copy leaves out what the
 * page kept from middleware, which sets it again for the next visitor. A page that put a value for this
 * visitor into its own can't be stored.
 */
function headersForCopy(
  fromMiddleware: Headers,
  rendered: Headers,
  changes: ReadonlyMap<string, PageHeaderChange>,
): Headers {
  const headers = new Headers(rendered);
  const changed: Array<string> = [];
  let isForOneVisitor = false;
  for (const name of new Set([...fromMiddleware.keys(), ...rendered.keys(), ...changes.keys()])) {
    const before = fromMiddleware.get(name);
    const after = rendered.get(name);
    if (before === after && !changes.has(name)) {
      headers.delete(name);
      continue;
    }
    changed.push(before === null && changes.get(name) === 'append' ? `+${name}` : name);
    isForOneVisitor ||=
      before !== null &&
      after !== null &&
      before !== after &&
      `, ${after}, `.includes(`, ${before}, `);
  }
  if (isForOneVisitor) {
    headers.set('Cache-Control', 'private');
  }
  headers.set(VoidHeader.PageOverrides.name, changed.join(', '));
  return headers;
}

/**
 * Makes the changes of a stored page to the headers that middleware set for this visitor, as rendering
 * it would. The store adds headers of its own, which aren't in the list and give way to middleware's.
 */
function withMiddlewareHeaders(copy: Response, fromMiddleware: Headers): Response {
  const changed = new Set(copy.headers.get(VoidHeader.PageOverrides.name)?.split(', '));
  const isReplaced = (name: string) => changed.has(EVERY_HEADER) || changed.has(name);
  const headers = new Headers([...fromMiddleware].filter(([name]) => !isReplaced(name)));
  for (const [name, value] of copy.headers) {
    if (changed.has(`+${name}`) || !headers.has(name)) {
      headers.append(name, value);
    }
  }
  headers.delete(VoidHeader.PageOverrides.name);
  headers.delete(VoidHeader.PagePath.name);
  return new Response(copy.body, { status: copy.status, headers });
}

/**
 * Serves a request that can get a stored page, whose HTML has the nonce of an earlier request. Middleware
 * can add a policy until the end, so only the final response shows whether the browser would refuse that
 * nonce. The request is served again then, without the store. Page data is JSON, which has no nonce.
 * Middleware can change the headers of `request`, so `again` gives it as the visitor sent it.
 */
async function serveWithoutOldNonce(
  request: Request,
  serve: (request: Request) => Promise<Response>,
  hasCopy: () => boolean,
  again: () => Request,
): Promise<{ sent: Response; isCopy: boolean }> {
  const sent = await serve(request);
  const isCopy = hasCopy();
  const isJson = sent.headers.get('content-type')?.startsWith('application/json') === true;
  if (!isCopy || isJson || !usesCspNonce(sent.headers)) {
    return { sent, isCopy };
  }
  void sent.body?.cancel();
  return { sent: await serve(again()), isCopy: false };
}

/** Serves a request whose page can be in this Worker's own cache. */
export async function serveWithPageCache(
  request: Request,
  serve: (request: Request) => Promise<Response>,
  answer: (
    asked: Request,
    page: StoredPageStep,
    render: () => Promise<Response>,
  ) => Promise<Response | null>,
): Promise<Response> {
  if (request.method !== 'GET') {
    return serve(request);
  }
  const received = request.clone() as Request;
  const refresh: StoredPageStep['refresh'] = async (again) => {
    let page: Response | undefined;
    setPageStore(again, async ({ render }) => {
      const { response, copyHeaders } = await render();
      const { body, status } = response.clone();
      page = new Response(body, { status, headers: copyHeaders });
      return response;
    });
    const sent = await serve(again);
    void sent.body?.cancel();
    return { page, sent };
  };
  let rendered: RenderedPage | undefined;
  let hasCopy = false;
  let finish: Parameters<StoredPageStep['onSent']>[0] | undefined;
  const onSent: StoredPageStep['onSent'] = (act) => {
    finish = act;
  };
  const store: PageStore = async ({ asked, originalUrl, takesCopy, render }) => {
    const renderPage = async (): Promise<Response> => {
      rendered = await render();
      return rendered.response;
    };
    const page =
      (await answer(asked, { takesCopy, originalUrl, onSent, refresh }, renderPage)) ??
      (await renderPage());
    hasCopy ||= page !== rendered?.response;
    return page;
  };
  setPageStore(request, store, received);
  const { sent } = await serveWithoutOldNonce(
    request,
    serve,
    () => hasCopy,
    () => received.clone() as Request,
  );
  return finish ? finish(sent, rendered?.copyHeaders ?? sent.headers) : sent;
}

/**
 * Serves a request that the platform's router sent. The router has the store: it hands over its copy
 * of the page, or asks which headers are the page's own so that it can store one. Both take a header
 * that the server entry leaves only when the router sent it.
 */
export async function serveForPlatform(
  request: Request,
  serve: (request: Request) => Promise<Response>,
): Promise<Response> {
  const url = new URL(request.url);
  const copy = request.headers.get(VoidHeader.StoredPage.name);
  if (copy !== null && url.pathname.startsWith(`${STORED_PAGE_PATH}/`)) {
    url.pathname = url.pathname.slice(STORED_PAGE_PATH.length);
    const headers = new Headers(request.headers);
    headers.delete(VoidHeader.StoredPage.name);
    const received = () => new Request(url, { headers, cf: request.cf });
    const asked = received();
    const page = new Response(request.body, { headers: readHeaderList(copy) });
    let isUsed = false;
    // Middleware can rewrite the request more than once, and send the page of any of them.
    setPageStore(asked, async ({ takesCopy, render }) => {
      const isTaken = takesCopy(page.headers);
      isUsed ||= isTaken;
      return isTaken ? page : (await render()).response;
    });
    const { sent, isCopy } = await serveWithoutOldNonce(asked, serve, () => isUsed, received);
    return withHeader(sent, VoidHeader.StoredPage.name, isCopy ? 'used' : 'unused');
  }
  if (!request.headers.has(VoidHeader.PageHeaders.name)) {
    return serve(request);
  }
  let page: RenderedPage | undefined;
  setPageStore(request, async ({ render }) => {
    page = await render();
    return page.response;
  });
  const response = await serve(request);
  // A page that middleware replaced can't be stored: what is left of it is the visitor's answer.
  return page && renderedBodies.get(request)?.isSent
    ? withHeader(response, VoidHeader.PageHeaders.name, JSON.stringify([...page.copyHeaders]))
    : response;
}

function withHeader(response: Response, name: string, value: string): Response {
  const marked = new Response(response.body, response);
  marked.headers.set(name, value);
  return marked;
}
