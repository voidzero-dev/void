import { STORED_PAGE_PATH, VoidHeader } from '@void/edge';
import { readHeaderList } from '@void/isr/core';
import type { StoredPageStep } from '@void/isr/core';
import type { Context } from 'hono';

/** What a page's last step tells the store that may have a copy of the page. */
export type PageToAnswer = Readonly<{
  /** The request after the routing rules, before middleware rewrote it. Its URL names the copy. */
  asked: Request;
  /** The visitor's URL, when a routing rule rewrote it. */
  originalUrl: URL | null;
  /** The path of the page that answers. */
  path: string;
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

export function setPageStore(request: Request, store: PageStore): void {
  askedPages.set(request, { asked: request, originalUrl: null, store });
}

/** A rewritten request uses the store of the one before it. A routing rule names another copy. */
export function keepPageStore(from: Request, to: Request, ruleOriginal?: URL): void {
  const page = askedPages.get(from);
  if (page) {
    askedPages.set(to, ruleOriginal ? { ...page, asked: to, originalUrl: ruleOriginal } : page);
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
  const page = request.method === 'GET' ? askedPages.get(request) : undefined;
  if (!page) {
    return render();
  }
  askedPages.delete(request);
  const { asked, originalUrl, store } = page;
  const path = new URL(request.url).pathname;
  // Reading `c.res` instead would create Hono's response early.
  const fromMiddleware = c.newResponse(null).headers;
  let rendered: Response | undefined;
  const answer = await store({
    asked,
    originalUrl,
    path,
    render: async () => {
      // A `new Response()` that ignores the context doesn't get this, nor any header of middleware.
      c.header(VoidHeader.PageOverrides.name, EVERY_HEADER);
      const calls = recordHeaderCalls(c);
      try {
        // Hono merges the headers here, as it would after this step. They are complete before any
        // middleware continues after `next()`.
        c.res = await render();
      } catch (error) {
        c.header(VoidHeader.PageOverrides.name, undefined);
        throw error;
      } finally {
        calls.stop();
      }
      rendered = c.res;
      const takesHeaders = rendered.headers.has(VoidHeader.PageOverrides.name);
      if (takesHeaders) {
        rendered.headers.delete(VoidHeader.PageOverrides.name);
      }
      const copyHeaders = headersForCopy(
        takesHeaders ? fromMiddleware : new Headers(),
        rendered.headers,
        calls.seen,
      );
      if (!takesHeaders) {
        copyHeaders.set(VoidHeader.PageOverrides.name, EVERY_HEADER);
      }
      if (path !== new URL(asked.url).pathname) {
        copyHeaders.set(VoidHeader.PagePath.name, path);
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
  return withMiddlewareHeaders(answer, fromMiddleware);
}

/** In a copy: the page takes no header of middleware. */
const EVERY_HEADER = '*';

/** What a page did with a header through `c.header()`. */
type PageHeaderCall = 'set' | 'append';

/**
 * Records the headers that a page sets, removes or appends to with `c.header()`. The result alone
 * doesn't show it when middleware set the same value for this visitor, or sets the header only for
 * others.
 */
function recordHeaderCalls(c: Context) {
  const seen = new Map<string, PageHeaderCall>();
  const { header } = c;
  const replace = (value: Context['header']) =>
    Object.defineProperty(c, 'header', { value, configurable: true, writable: true });
  replace((name, value, options) => {
    const key = name.toLowerCase();
    // Void names its own headers in `Vary` on every page, after what is there.
    const appends = options?.append || (key === 'vary' && value !== undefined);
    seen.set(key, appends && seen.get(key) !== 'set' ? 'append' : 'set');
    header(name, value, options);
  });
  return { seen, stop: () => replace(header) };
}

/**
 * What a page did to each header of middleware, for its copy:
 * - It kept the header. The copy leaves it out, since middleware sets it again for the next visitor.
 * - It replaced or removed the header. The copy lists the name, so that a hit doesn't add it again.
 * - It added to the value. A part of it is for this visitor, so the page can't be stored.
 *
 * When middleware set nothing for this visitor, the copy lists what the page appended to, with a `+`.
 * A hit then adds it to the value that middleware has for the next visitor.
 */
function headersForCopy(
  fromMiddleware: Headers,
  rendered: Headers,
  calls: ReadonlyMap<string, PageHeaderCall>,
): Headers {
  const headers = new Headers(rendered);
  const overrides: Array<string> = [];
  let isForOneVisitor = false;
  for (const name of new Set([...fromMiddleware.keys(), ...calls.keys(), 'cache-control'])) {
    const before = fromMiddleware.get(name);
    const after = rendered.get(name);
    // A page has a `Content-Type` of its own.
    if (name === 'content-type') {
      continue;
    }
    if (before === after && !calls.has(name)) {
      headers.delete(name);
    } else if (name === 'cache-control' || after === null || before === after) {
      // A copy never has the page's `Cache-Control`, so only its name shows that the page set one.
      overrides.push(name);
    } else if (before === null) {
      overrides.push(calls.get(name) === 'append' ? `+${name}` : name);
    } else {
      overrides.push(name);
      isForOneVisitor ||= `, ${after}, `.includes(`, ${before}, `);
    }
  }
  if (isForOneVisitor) {
    headers.set('Cache-Control', 'private');
  }
  if (overrides.length > 0) {
    headers.set(VoidHeader.PageOverrides.name, overrides.join(', '));
  }
  return headers;
}

/** Adds what middleware set to a stored copy, except where the page replaced or removed it. */
function withMiddlewareHeaders(copy: Response, fromMiddleware: Headers): Response {
  const headers = new Headers(copy.headers);
  const overrides = headers.get(VoidHeader.PageOverrides.name)?.split(', ') ?? [];
  headers.delete(VoidHeader.PageOverrides.name);
  headers.delete(VoidHeader.PagePath.name);
  for (const [name, value] of fromMiddleware) {
    if (overrides.includes(EVERY_HEADER) || overrides.includes(name)) {
      continue;
    }
    const own = headers.get(name);
    if (name === 'set-cookie') {
      headers.append(name, value);
    } else if (own !== null && (name === 'vary' || overrides.includes(`+${name}`))) {
      headers.set(name, `${value}, ${own}`);
    } else if (
      own === null ||
      // The store's own policy says no more than that a browser has to ask again.
      (name === 'cache-control' && headers.has(VoidHeader.IsrCache.name))
    ) {
      headers.set(name, value);
    }
  }
  return new Response(copy.body, { status: copy.status, headers });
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
  let finish: Parameters<StoredPageStep['onSent']>[0] | undefined;
  const onSent: StoredPageStep['onSent'] = (act) => {
    finish = act;
  };
  setPageStore(request, async ({ asked, originalUrl, path, render }) => {
    const renderPage = async (): Promise<Response> => {
      rendered = await render();
      return rendered.response;
    };
    return (
      (await answer(asked, { path, originalUrl, onSent, refresh }, renderPage)) ?? renderPage()
    );
  });
  const sent = await serve(request);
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
    const asked = new Request(url, { headers, cf: request.cf });
    const page = new Response(request.body, { headers: readHeaderList(copy) });
    let isUsed = false;
    setPageStore(asked, async ({ path, render }) => {
      isUsed = (page.headers.get(VoidHeader.PagePath.name) ?? url.pathname) === path;
      return isUsed ? page : (await render()).response;
    });
    return withHeader(await serve(asked), VoidHeader.StoredPage.name, isUsed ? 'used' : 'unused');
  }
  if (!request.headers.has(VoidHeader.PageHeaders.name)) {
    return serve(request);
  }
  let page: RenderedPage | undefined;
  let body: ReadableStream | null = null;
  setPageStore(request, async ({ render }) => {
    page = await render();
    ({ body } = page.response);
    return page.response;
  });
  const response = await serve(request);
  // A page that middleware replaced can't be stored: what is left of it is the visitor's answer.
  return page && body && body === response.body
    ? withHeader(response, VoidHeader.PageHeaders.name, JSON.stringify([...page.copyHeaders]))
    : response;
}

function withHeader(response: Response, name: string, value: string): Response {
  const marked = new Response(response.body, response);
  marked.headers.set(name, value);
  return marked;
}
