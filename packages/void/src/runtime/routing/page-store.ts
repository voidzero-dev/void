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
  render: () => Promise<Response>;
}>;

/** Answers with the stored copy of a page, or renders it. The server entry has one for a request. */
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
 * The last step of a page or route, after all middleware: sends the stored copy, or renders. The
 * store sees the page alone. Headers that middleware set before this step are for this visitor, so
 * they are added to the answer and not to the copy.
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
  // Hono merges these into the response of `c.html()` and the like. Reading `c.res` instead would
  // create its response early.
  const earlier = [...c.newResponse(null).headers];
  for (const [name] of earlier) {
    c.header(name, undefined);
  }
  let answer: Response;
  try {
    const path = new URL(request.url).pathname;
    answer = await store({
      asked,
      originalUrl,
      path,
      render: () => renderFor(asked, path, render),
    });
  } catch (error) {
    for (const [name, value] of earlier) {
      c.header(name, value, { append: true });
    }
    throw error;
  }
  return withEarlierHeaders(answer, earlier);
}

/** Adds what middleware set, as if the page had set its headers after that. */
function withEarlierHeaders(
  answer: Response,
  earlier: ReadonlyArray<readonly [string, string]>,
): Response {
  const headers = new Headers(answer.headers);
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
  return new Response(answer.body, { status: answer.status, headers });
}

/** The page's own response, with its path when that isn't the one that names the copy. */
async function renderFor(asked: Request, path: string, render: () => Promise<Response>) {
  const page = await render();
  if (path === new URL(asked.url).pathname) {
    return page;
  }
  const marked = new Response(page.body, page);
  marked.headers.set(VoidHeader.PagePath.name, path);
  return marked;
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
      const rendered = await render();
      page = rendered.clone();
      return rendered;
    });
    const response = await serve(again);
    void response.body?.cancel();
    return { page, sent: response };
  };
  setPageStore(request, async ({ asked, originalUrl, path, render }) => {
    // Once `serve()` has returned its promise.
    const sent = Promise.resolve().then(() => served.catch(() => null));
    return (await answer(asked, { path, originalUrl, sent, refresh }, render)) ?? render();
  });
  const served = serve(request);
  return served;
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
    setPageStore(asked, ({ path, render }) => {
      isUsed = (page.headers.get(VoidHeader.PagePath.name) ?? url.pathname) === path;
      return isUsed ? Promise.resolve(page) : render();
    });
    return withHeader(await serve(asked), VoidHeader.StoredPage.name, isUsed ? 'used' : 'unused');
  }
  if (!request.headers.has(VoidHeader.PageHeaders.name)) {
    return serve(request);
  }
  let page: Response | undefined;
  setPageStore(request, async ({ render }) => {
    page = await render();
    return page;
  });
  const response = await serve(request);
  // A page that middleware replaced can't be stored: what is left of it is the visitor's answer.
  return page?.body && page.body === response.body
    ? withHeader(response, VoidHeader.PageHeaders.name, JSON.stringify([...page.headers]))
    : response;
}

function withHeader(response: Response, name: string, value: string): Response {
  const marked = new Response(response.body, response);
  marked.headers.set(name, value);
  return marked;
}
