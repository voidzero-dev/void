import { renderBodyAttrs, renderHeadToString, renderHtmlAttrs } from './head.ts';
import type { HeadDescriptor } from './head.ts';
import { serializePageData } from './serialize.ts';

/** What a page renderer puts into the HTML document around its app's markup. */
export type PageDocumentParts = {
  /** The page object the document bootstraps. */
  page: {
    head?: HeadDescriptor | undefined;
    /** A build-only document leaves out the page data, so it never hydrates. */
    documentOnly?: boolean | undefined;
  };
  assetTags: {
    recovery?: string | undefined;
    css: string;
    preloads: string;
    body: string;
    nonce?: string | undefined;
  };
  /** Stylesheets of the lazy components the render loaded, from `assetTags.renderedCss()`. */
  renderedCss?: string | undefined;
  /**
   * Tags after the page's head tags and before the stylesheets: what the framework rendered
   * into the head, or React's dev preamble.
   */
  head?: string | undefined;
  /** Tags at the end of `<head>`, such as Solid's hydration script. */
  headEnd?: string | undefined;
  /**
   * Tags after the asset scripts at the end of `<body>`, such as Vue's app state. Called after
   * the page data is serialized, so it may move values out of the page's props.
   */
  bodyEnd?: (() => string) | undefined;
  /** Attributes of the `#app` element, each with a leading space. */
  appAttributes?: string | undefined;
};

/** The document split around the app's markup, for a renderer that streams it. */
export type PageDocumentShell = {
  /** From the doctype to the opening `#app` tag. */
  start: string;
  /** From the closing `#app` tag to the end. */
  end: string;
};

/**
 * The HTML document of a Pages response: the page's head and attributes, the asset tags,
 * the page data the client router starts from, and the app's mount element.
 */
export function renderPageDocumentShell(parts: PageDocumentParts): PageDocumentShell {
  const { page, assetTags } = parts;
  const headHtml = page.head ? renderHeadToString(page.head, assetTags.nonce) : '';
  const htmlAttrs = page.head ? renderHtmlAttrs(page.head) : '';
  const bodyAttrs = page.head ? renderBodyAttrs(page.head) : '';
  const pageData = page.documentOnly
    ? ''
    : `<script id="__VOID_PAGE_DATA__" type="application/json">${serializePageData(page)}</script>`;
  const bodyEnd = parts.bodyEnd?.() ?? '';
  return {
    start: `<!doctype html>
<html${htmlAttrs}>
<head>${headHtml}${parts.head ?? ''}${assetTags.recovery ?? ''}${assetTags.css}${parts.renderedCss ?? ''}${assetTags.preloads}${parts.headEnd ?? ''}</head>
<body${bodyAttrs}>
  ${pageData}
  <div id="app"${parts.appAttributes ?? ''}>`,
    end: `</div>
  ${assetTags.body}${bodyEnd}
</body>
</html>`,
  };
}

/** `renderPageDocumentShell` with the app's server-rendered markup inside `#app`. */
export function renderPageDocument(parts: PageDocumentParts & { appHtml: string }): string {
  const { start, end } = renderPageDocumentShell(parts);
  return start + parts.appHtml + end;
}
