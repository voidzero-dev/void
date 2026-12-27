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
  /** The page's own headers, for its copy, once the visitor's response is complete. */
  ownHeaders: (sent: Response) => Headers;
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
 * The last step of a page or route, after all middleware: sends the stored copy, or renders. A
 * rendered response is returned as the page made it, so Hono adds the headers of middleware the same
 * way with and without a store. Only a stored copy needs them added here.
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
  const earlier = [...c.newResponse(null).headers];
  let rendered: Response | undefined;
  const answer = await store({
    asked,
    originalUrl,
    path,
    render: async () => {
      rendered = await render();
      const own = new Headers(rendered.headers);
      const onContext = [...c.newResponse(null).headers];
      return {
        response: rendered,
        ownHeaders: (sent) => {
          const headers = pageHeaders(own, onContext, earlier, sent);
          if (path !== new URL(asked.url).pathname) {
            headers.set(VoidHeader.PagePath.name, path);
          }
          return headers;
        },
      };
    },
  });
  if (answer === rendered) {
    return answer;
  }
  // Hono would write these over the headers of the copy.
  for (const [name] of earlier) {
    c.header(name, undefined);
  }
  return withEarlierHeaders(answer, earlier);
}

/**
 * The headers of a page without those that middleware set before it. A header that both set to the
 * same value counts as middleware's, which sets it again for the next visitor.
 */
function pageHeaders(
  rendered: Headers,
  /** What Hono's context held after the page rendered. */
  onContext: ReadonlyArray<readonly [string, string]>,
  earlier: ReadonlyArray<readonly [string, string]>,
  sent: Response,
): Headers {
  const headers = new Headers(rendered);
  for (const [name, value] of onContext) {
    // Hono adds these to a `new Response()` only when something read `c.res` before.
    if (name !== 'set-cookie' && sent.headers.get(name) === value) {
      headers.set(name, value);
    }
  }
  for (const [name, value] of earlier) {
    if (name !== 'content-type' && headers.get(name) === value) {
      headers.delete(name);
    }
  }
  return headers;
}

/** Adds what middleware set to a stored copy, as if the page had set its headers after that. */
function withEarlierHeaders(
  copy: Response,
  earlier: ReadonlyArray<readonly [string, string]>,
): Response {
  const headers = new Headers(copy.headers);
  headers.delete(VoidHeader.PagePath.name);
  for (const [name, value] of earlier) {
    if (name === 'set-cookie' || name === 'vary') {
      headers.append(name, value);
    } else if (
      !headers.has(name) ||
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
    let page: { copy: Response; ownHeaders: RenderedPage['ownHeaders'] } | undefined;
    setPageStore(again, async ({ render }) => {
      const { response, ownHeaders } = await render();
      page = { copy: response.clone(), ownHeaders };
      return response;
    });
    const sent = await serve(again);
    void sent.body?.cancel();
    return {
      page:
        page &&
        new Response(page.copy.body, { status: page.copy.status, headers: page.ownHeaders(sent) }),
      sent,
    };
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
  return finish ? finish(sent, rendered?.ownHeaders(sent) ?? sent.headers) : sent;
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
    ? withHeader(
        response,
        VoidHeader.PageHeaders.name,
        JSON.stringify([...page.ownHeaders(response)]),
      )
    : response;
}

function withHeader(response: Response, name: string, value: string): Response {
  const marked = new Response(response.body, response);
  marked.headers.set(name, value);
  return marked;
}
