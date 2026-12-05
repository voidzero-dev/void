import type { VoidRouter } from './client.ts';
import { decodePagePath } from './url.ts';

/** A page of the app. `path` writes params as `[id]` and catch-all params as `[...slug]`. */
export type ClientPage = { path: string; title?: string };

/** What the default export of a Pages client extension module receives. */
export type PagesClientContext = {
  router: VoidRouter;
  /** The app's pages, with their Markdown titles. */
  pages: ReadonlyArray<ClientPage>;
  /** Whether a page matches `pathname`, a URL pathname such as `/users/1`. */
  matchPage: (pathname: string) => boolean;
};

export function createPagesClientContext(
  router: VoidRouter,
  matchRoute: (path: string) => string | null,
  pages: ReadonlyArray<ClientPage>,
): PagesClientContext {
  return {
    router,
    pages,
    matchPage: (pathname) => matchRoute(decodePagePath(pathname)) !== null,
  };
}
