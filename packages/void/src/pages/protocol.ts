import {
  buildHeaders,
  isStaleBuild,
  PAGE_ACTION_RESULT_HEADER,
  PAGE_ACTION_RESULT_TYPE,
  PAGE_ACTION_VALIDATION_HEADER,
  PAGES_BUILD_HEADER,
  PAGES_PROTOCOL_VERSION,
  protectPageActionResultCache,
} from '@void/edge';
import { stringify } from 'devalue';
import type { Context } from 'hono';
import type { HTTPException } from 'hono/http-exception';
import type { StatusCode } from 'hono/utils/http-status';
import { executeComposedHandler, getHandlerComposition } from '../runtime/handler/composition.ts';
import type { HandlerLeaf, LoaderValidationOptions } from '../runtime/handler/composition.ts';
import type { CloudBindings, CloudContext } from '../runtime/handler/index.ts';
import { isConvertedResponse } from '../runtime/handler/response.ts';
import type { ClientAssetTags } from '../runtime/routing/assets.ts';
import { isPrerender } from '../runtime/routing/prerender-context.ts';
import { isPlainObject } from '../shared/plain-object.ts';
import type { StandardSchemaV1 } from '../standard-schema.ts';
import { hasActionKey, pageActionTargetId, searchWithoutActionKey } from './action-key.ts';
import { pagesBuildId } from './build-id.ts';
import { replaceContextMethod } from './context-method.ts';
import { DEFERRED, separateDeferred } from './defer.ts';
import type { ResolvedDeferredGroup } from './defer.ts';
import { renderPageDocument } from './document.ts';
import {
  absolutizeHead,
  nonceAttr,
  resolveHead,
  resolvePageTitle,
  resolveTitleTemplate,
  renderBodyAttrs,
  renderHeadToString,
  renderHtmlAttrs,
} from './head.ts';
import type { HeadConfig } from './head.ts';
import { httpExceptionMessage, isRecoverableHttpException } from './http-exception.ts';
import { requestNonce } from './nonce.ts';
import { withLoaderNotFoundDecision } from './not-found-context.ts';
import { logPageError } from './page-error-log.ts';
import { requestPageErrorId } from './page-error.ts';
import { setPageNonce } from './page-nonce.ts';
import { recordPageRenderModules } from './render-imports.ts';
import {
  hasDocumentProps,
  isPageDataRequest,
  resolvesDeferredInline,
  withLoaderRequestKind,
} from './request-kind.ts';
import { escapeScriptJson } from './script-json.ts';
import { serializePageData } from './serialize.ts';
import type { DevCssAsset, PageError, PageRenderMode } from './types.ts';
import { decodePagePath } from './url.ts';
import { ValidationError } from './validation-error.ts';

export { ValidationError };

const POWERED_BY = { 'X-Powered-By': 'Void' } as const;
const RENDER_ERROR_ASSET_TAGS_KEY = '__voidPageAssetTags';

/** Escape characters that are unsafe inside inline <script> tags to prevent XSS. */
export function safeJsonStringify(value: unknown): string {
  return escapeScriptJson(JSON.stringify(value) ?? 'null');
}

export type PageObject = {
  /** Build-only server document; never bootstraps an interactive Pages root. */
  documentOnly?: boolean | undefined;
  /**
   * The loader asked how the page was requested, so these props are the full page
   * load's. A client navigation fetches its own page data instead of reusing them.
   */
  documentProps?: true | undefined;
  component: string;
  props: Record<string, unknown>;
  params: Record<string, string>;
  /** The loader's validated query when the page opts into sharing it. */
  query?: Record<string, unknown> | undefined;
  shared: Record<string, unknown>;
  url: string;
  errors: Record<string, string> | null;
  /** The resolved head, with the `titleTemplate` its title used for client-side titles. */
  head?: HeadConfig | undefined;
  /**
   * The head without the page's own `head()`: site and middleware defaults. Sent when
   * it differs from `head` in apps with `clientProps` pages, which render without a
   * request and reset the head to it.
   */
  defaultHead?: HeadConfig | undefined;
  deferred?: Array<string> | undefined;
  deferredKeys?: Record<string, string> | undefined;
  /** Error message per failed deferred group in a prefetch payload. */
  deferredErrors?: Record<string, string> | undefined;
  /** Status per failed deferred group whose message an error component may show. */
  deferredErrorStatuses?: Record<string, number> | undefined;
};

export type PageRenderResult = string | ReadableStream<Uint8Array>;

type ValidationIssue = {
  message?: string;
  path?: string;
};

type ValidationSlotIssue = {
  slot?: string;
  issues?: Array<ValidationIssue>;
};

type ValidationErrorBody = {
  issues?: Array<ValidationSlotIssue>;
};

type PageHandler = ((c: CloudContext) => unknown | Promise<unknown>) | undefined;
type PageHeadHandler =
  | ((c: CloudContext, props: Record<string, unknown>) => HeadConfig | undefined)
  | undefined;
type BoundaryHeadHandler = (c: CloudContext, props: { error: PageError }) => HeadConfig | undefined;
type PageRequestContext = Context | CloudContext;
type PageRenderOptions = {
  renderMode?: PageRenderMode | undefined;
  /** Dev server build: rejected deferred props keep their raw error message. */
  dev?: boolean | undefined;
  /**
   * Whether the page publishes the query its loader validated. Off unless the
   * page sets `export const exposeQuery = true`, since a schema's output can be
   * data the loader never chose to send.
   */
  exposeQuery?: boolean | undefined;
  querySchema?: StandardSchemaV1 | undefined;
  /** Send `defaultHead` with the page, for client navigations that render without a request. */
  defaultHead?: boolean | undefined;
  boundaries?:
    | {
        notFound?: string | undefined;
        notFoundErrors?: Array<string> | undefined;
        errors: Array<string>;
        /** Loads a boundary's `.server` companion, by plan id. Added at runtime, never serialized. */
        loadHeads?:
          | Readonly<Record<string, () => Promise<{ head?: BoundaryHeadHandler | undefined }>>>
          | undefined;
      }
    | undefined;
};
type AssetTags = {
  recovery?: ClientAssetTags['recovery'] | undefined;
  css: string;
  preloads: string;
  body: string;
  devCss?: Array<DevCssAsset> | undefined;
  devCssNonce?: string | undefined;
  /** The request's CSP nonce from Hono's `secureHeaders`, for inline tags a renderer adds. */
  nonce?: string | undefined;
  importedCss?: ClientAssetTags['importedCss'] | undefined;
  /**
   * Stylesheet tags for the lazy components the render has loaded so far, once they finish
   * loading and rendering, leaving out what `css` and earlier calls include. A renderer adds them
   * to the head after it renders. One whose render can fail partway passes `stopped`, which
   * resolves on failure and ends the wait.
   */
  renderedCss?: ((stopped?: Promise<unknown>) => Promise<string>) | undefined;
};
type RenderPage = (
  pageObj: PageObject,
  assetTags: AssetTags,
  requestUrl: string,
  request: CloudContext['req'],
) => Promise<PageRenderResult>;
type RenderPageWithMetadata = RenderPage & {
  preamble?: (nonce: string | undefined) => string;
};
type GetAssetTags = (
  req: Request,
  env: CloudBindings,
  componentId: string,
  nonce: string | undefined,
) => Promise<AssetTags>;

function needsPageReload(c: CloudContext): boolean {
  if (!isPageDataRequest(c)) {
    return false;
  }
  // A tab that outlived its deployment holds chunks that are gone. Its next GET
  // navigation reloads the destination instead of importing a stale component.
  // Mutations keep their response: the action already ran, and a page load would
  // throw away its result.
  return (
    c.req.header('X-VoidPages-Version') !== PAGES_PROTOCOL_VERSION ||
    (c.req.method === 'GET' && isStaleBuild(pagesBuildId(), c.req.header(PAGES_BUILD_HEADER)))
  );
}

/** Old clients reload a successful non-Pages response; form errors stay readable. */
function legacyPageResponse(
  c: CloudContext,
  errors: Record<string, string> | null = null,
): Response {
  c.header('Cache-Control', 'no-store');
  const headers = pageResponseHeaders(c, {
    'Content-Type': errors ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'X-VoidPages, X-VoidPages-Version',
    // Tells the client why it is reloading, and from which build to reload.
    ...buildHeaders(pagesBuildId()),
  });
  headers.delete('X-VoidPages');
  return new Response(errors ? JSON.stringify({ errors }) : null, {
    status: errors ? 422 : 200,
    headers,
  });
}

function pageResponseHeaders(c: CloudContext, headers: Record<string, string>): Headers {
  const out = new Headers(c.res.headers);
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'vary') {
      for (const name of value.split(',')) {
        appendVary(out, name.trim());
      }
    } else {
      out.set(key, value);
    }
  }
  return out;
}

function appendVary(headers: Headers, name: string): void {
  const existing =
    headers
      .get('Vary')
      ?.split(',')
      .map((value) => value.trim().toLowerCase()) ?? [];
  if (!existing.includes('*') && !existing.includes(name.toLowerCase())) {
    headers.append('Vary', name);
  }
}

function varyPagesResponse(c: CloudContext): void {
  const headers = new Headers(c.res.headers);
  appendVary(headers, 'X-VoidPages');
  appendVary(headers, 'X-VoidPages-Version');
  c.header('Vary', headers.get('Vary') ?? undefined);
}

function escapeHtmlAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

function serializeStyleCss(css: string): string {
  return css.replaceAll(/<\/style/gi, String.raw`<\/style`);
}

function serializeDevCssAssets(assets: Array<DevCssAsset>, nonce: string): string {
  return assets
    .map(
      (asset) =>
        `<style data-vite-dev-id="${escapeHtmlAttr(asset.id ?? asset.url)}" nonce="${escapeHtmlAttr(nonce)}">${serializeStyleCss(asset.css)}</style>`,
    )
    .join('\n');
}

// Browsers ignore 'unsafe-inline' once a directive lists a nonce or hash.
function allowsDevStyles(sources: Array<string>, nonceSource: string): boolean {
  return (
    sources.includes(nonceSource) ||
    (sources.some((source) => source.toLowerCase() === "'unsafe-inline'") &&
      !sources.some((source) => /^'(nonce|sha256|sha384|sha512)-[\w+/-]+={0,2}'$/i.test(source)))
  );
}

// A header can hold several comma-separated policies, each enforced on its own.
function adjustCspValue(value: string, nonce: string): string {
  return value
    .split(',')
    .map((policy) => adjustCspPolicy(policy.trim(), nonce))
    .join(', ');
}

function adjustCspPolicy(value: string, nonce: string): string {
  const nonceSource = `'nonce-${nonce}'`;
  const directives = value
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  const parsed = directives.map((directive) => {
    const [name = '', ...sources] = directive.split(/\s+/);
    return { name: name.toLowerCase(), originalName: name, sources };
  });

  // The directive that governs <style> elements. Without one, styles are
  // unrestricted, and adding a nonce source would block every other stylesheet.
  // A nonce also makes browsers ignore 'unsafe-inline', so leave that alone too.
  const style =
    parsed.find((directive) => directive.name === 'style-src-elem') ??
    parsed.find((directive) => directive.name === 'style-src') ??
    parsed.find((directive) => directive.name === 'default-src');
  if (!style || allowsDevStyles(style.sources, nonceSource)) {
    return value;
  }
  if (style.name === 'default-src') {
    parsed.push({
      name: 'style-src',
      originalName: 'style-src',
      sources: [...style.sources, nonceSource],
    });
  } else {
    style.sources.push(nonceSource);
  }
  return parsed
    .map((directive) => [directive.originalName, ...directive.sources].join(' '))
    .join('; ');
}

function adjustDevCssCsp(c: CloudContext, headers: Headers, nonce: string | undefined): Headers {
  if (!nonce) {
    return headers;
  }
  for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
    const policy = headers.get(name);
    if (policy) {
      const adjusted = adjustCspValue(policy, nonce);
      headers.set(name, adjusted);
      // Hono copies the context's headers over the returned Response when it
      // finalizes it, so the context needs the rewritten policy too.
      c.header(name, adjusted);
    }
  }
  return headers;
}

function prepareAssetTags(
  assetTags: AssetTags,
  nonce: string | undefined,
  readRenderModules: (stopped?: Promise<unknown>) => Promise<Array<string>>,
): AssetTags {
  const prepared: AssetTags = { ...assetTags, nonce };
  const styleNonce = assetTags.devCss ? (nonce ?? crypto.randomUUID().replaceAll('-', '')) : '';
  const withDevCss = (css: string, devCss: Array<DevCssAsset> | undefined): string => {
    if (!devCss?.length) {
      return css;
    }
    // A policy can list the app's nonce for scripts only, so the style directive
    // still gets checked. One that already allows the nonce stays unchanged.
    prepared.devCssNonce = styleNonce;
    return [css, serializeDevCssAssets(devCss, styleNonce)].filter(Boolean).join('\n');
  };
  prepared.css = withDevCss(assetTags.css, assetTags.devCss);
  const { importedCss } = assetTags;
  if (importedCss) {
    prepared.renderedCss = async (stopped) => {
      const modules = await readRenderModules(stopped);
      if (modules.length === 0) {
        return '';
      }
      const added = await importedCss(modules);
      return withDevCss(added.css, added.devCss);
    };
  }
  return prepared;
}

function attachRenderErrorAssetTags(error: unknown, assetTags: AssetTags): never {
  if ((typeof error === 'object' || typeof error === 'function') && error !== null) {
    Object.defineProperty(error, RENDER_ERROR_ASSET_TAGS_KEY, {
      configurable: true,
      value: assetTags,
    });
  }
  throw error;
}

async function renderWithAssetTags(
  renderFn: RenderPage,
  pageObj: PageObject,
  assetTags: AssetTags,
  request: CloudContext,
): Promise<PageRenderResult> {
  try {
    return await renderFn(pageObj, assetTags, request.req.url, request.req);
  } catch (error) {
    attachRenderErrorAssetTags(error, assetTags);
  }
}

function renderClientOnlyPage(
  pageObj: PageObject,
  assetTags: AssetTags,
  renderFn: RenderPageWithMetadata,
): string {
  return renderPageDocument({
    page: pageObj,
    assetTags,
    head: renderFn.preamble?.(assetTags.nonce),
    appAttributes: ' data-void-ssr="false"',
    appHtml: '',
  });
}

async function renderPageHtml(
  c: CloudContext,
  pageObj: PageObject,
  componentId: string,
  renderMode: PageRenderMode,
  renderFn: RenderPageWithMetadata,
  getAssetTags: GetAssetTags,
): Promise<{ html: PageRenderResult; assetTags: AssetTags }> {
  const nonce = requestNonce(c);
  if (nonce) {
    setPageNonce(nonce);
  }
  const readRenderModules = recordPageRenderModules();
  const assetTags = prepareAssetTags(
    await getAssetTags(c.req.raw, c.env, componentId, nonce),
    nonce,
    readRenderModules,
  );
  // Keep the request origin in render context, rather than serialized navigation URLs.
  const html =
    renderMode === 'client'
      ? renderClientOnlyPage(pageObj, assetTags, renderFn)
      : await renderWithAssetTags(renderFn, pageObj, assetTags, c);
  return { html, assetTags };
}

function pageJsonResponse(c: CloudContext, pageObj: PageObject, status?: number): Response {
  return new Response(serializePageData(pageObj), {
    // Hono's lazy c.res getter ignores the private status set by c.status().
    // Use its response factory to read that status without changing our header merging.
    // https://github.com/honojs/hono/blob/v4.13.17/src/context.ts#L403-L407
    // https://github.com/honojs/hono/blob/v4.13.17/src/context.ts#L652-L659
    status: status ?? c.newResponse(null).status,
    headers: pageResponseHeaders(c, {
      'X-VoidPages': 'true',
      'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
      ...buildHeaders(pagesBuildId()),
      'Content-Type': 'application/json',
      // Not in Vary: the body does not depend on the build, and a per-build key
      // would split every shared cache entry. Only the reload response differs,
      // and it is no-store.
      Vary: 'X-VoidPages, X-VoidPages-Version',
      ...POWERED_BY,
    }),
  });
}

/**
 * The URL in the address bar, which a rewrite keeps while it serves another
 * route. The path is decoded like c.req.path.
 */
function requestPathWithSearch(c: CloudContext, withoutActionKey = false): string {
  // Build-time renders run without the routing middleware that adds originalUrl.
  const original = c.originalUrl?.();
  const requestSearch = new URL(c.req.url).search;
  if (!original) {
    return c.req.path + (withoutActionKey ? searchWithoutActionKey(requestSearch) : requestSearch);
  }
  // The action key is in the query this request carries. It is also in the
  // original query only when the rewrite kept that query; a destination with
  // its own query leaves the original's parameters as they were.
  const search =
    withoutActionKey && original.search === requestSearch
      ? searchWithoutActionKey(original.search)
      : original.search;
  return decodePagePath(original.pathname) + search;
}

function requestParams(c: CloudContext): Record<string, string> {
  return c.req.param() as Record<string, string>;
}

/**
 * The query the page reads. Publishing a loader's validated values is opt-in:
 * a schema can transform a value into something the loader never returned, and
 * that must not reach the browser on its own.
 */
type ValidatedPageQuery = { schema: StandardSchemaV1; value: unknown };

function exposedLoaderQuery(
  query: ValidatedPageQuery | undefined,
  schema: StandardSchemaV1 | undefined,
): Record<string, unknown> | undefined {
  if (schema && query?.schema !== schema) {
    throw new TypeError(
      'pages: exposeQuery requires the loader to validate with the exported query schema.',
    );
  }
  const validated = query?.value;
  if (isPlainObject(validated)) {
    return validated;
  }
  if (
    typeof validated === 'function' ||
    (validated !== null && typeof validated === 'object' && !Array.isArray(validated))
  ) {
    throw new TypeError('pages: exposeQuery requires the query schema to return a plain object.');
  }
  return undefined;
}

/** Fail in dev with the reason, instead of a 500 from page serialization. */
function assertSerializableQuery(componentId: string, query: Record<string, unknown>): void {
  try {
    serializePageData({ query });
  } catch (cause) {
    throw new Error(
      `pages: '${componentId}' sets exposeQuery, but a value its query schema returned cannot be serialized. Keep class instances and functions out of the schema's output, or leave exposeQuery off.`,
      { cause },
    );
  }
}

/** Extract props from a handler result, handling Response wrapping from withValidator */
async function extractProps(result: unknown): Promise<Record<string, unknown>> {
  if (result instanceof Response) {
    const contentType = result.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      return await result.json<Record<string, unknown>>();
    }
    return {};
  }
  return (result as Record<string, unknown>) ?? {};
}

/**
 * Run a page loader and `render` its props. Responses from convertReturnValue
 * (withValidator) always flow through to extractProps — they wrap plain return values
 * (objects as 200 JSON, null/undefined as 204, strings as text/html) and must be
 * unwrapped as page props.
 *
 * User-returned Responses: pass through errors/redirects (>= 300) and non-JSON
 * 200s (file downloads, streams). JSON 200s are still extracted as props for
 * backward compat with loaders using c.json().
 */
async function runLoader(
  handler: PageHandler,
  c: CloudContext,
  render: (
    props: Record<string, unknown>,
    validatedQuery?: ValidatedPageQuery,
  ) => Promise<Response>,
  recover?: (
    error: unknown,
    response?: Response,
    validatedQuery?: ValidatedPageQuery,
  ) => Promise<Response | undefined>,
  options?: { ownsNotFoundBoundary?: boolean; exposeQuery?: boolean; withoutActionKey?: boolean },
): Promise<Response> {
  if (!handler) {
    return render({});
  }
  return withLoaderRequestKind(c, () =>
    runPageHandler(handler, c, async (leaf) => {
      let result: unknown;
      let validatedQuery: ValidatedPageQuery | undefined;
      let queryUrl: string | undefined;
      if (options?.withoutActionKey) {
        // Strip the selector before validation. The remaining query is decoded
        // the same way as on a GET.
        const url = new URL(c.req.url);
        url.search = searchWithoutActionKey(url.search);
        queryUrl = url.href;
      }
      const validation: LoaderValidationOptions = {
        queryUrl,
        onQuery: options?.exposeQuery
          ? (schema, value) => {
              validatedQuery = { schema, value };
            }
          : undefined,
      };
      try {
        // Always wrapped: even without a boundary, a loader's `c.notFound()`
        // decides the response and keeps the asset fallback out of the URL.
        result = await withLoaderNotFoundDecision(c, options?.ownsNotFoundBoundary === true, () =>
          leaf(c, validation),
        );
      } catch (error) {
        const recovered = await recover?.(error, undefined, validatedQuery);
        if (recovered) {
          return recovered;
        }
        throw error;
      }
      if (result instanceof Response && !isConvertedResponse(result)) {
        if (
          result.status === 404 &&
          !result.headers.get('Content-Disposition')?.includes('attachment')
        ) {
          const recovered = await recover?.(undefined, result, validatedQuery);
          if (recovered) {
            return recovered;
          }
        }
        const contentType = result.headers.get('content-type') || '';
        if (result.status >= 300 || !contentType.includes('application/json')) {
          return result;
        }
      }
      let props: Record<string, unknown>;
      try {
        props = await extractProps(result);
      } catch (error) {
        const recovered = await recover?.(error, undefined, validatedQuery);
        if (recovered) {
          return recovered;
        }
        throw error;
      }
      return render(props, validatedQuery);
    }),
  );
}

export function isPageResponseError(error: unknown): error is Pick<HTTPException, 'getResponse'> {
  return (
    !!error &&
    typeof error === 'object' &&
    'getResponse' in error &&
    typeof error.getResponse === 'function'
  );
}

/** Failures of boundary rendering itself, which another recovery attempt would repeat. */
const unrenderableBoundaries = new WeakSet<Error>();
function boundaryRenderFailure(cause: unknown): Error {
  const error = new Error('Unable to render Pages error boundary', { cause });
  unrenderableBoundaries.add(error);
  return error;
}

/**
 * Recover failures outside the loader leaf, such as a middleware throw, without executing
 * application code again. An error that carries its own response keeps it.
 */
export async function recoverPageFailure(
  error: unknown,
  c: PageRequestContext,
  renderFn: RenderPage,
  getAssetTags: GetAssetTags,
  configHead?: HeadConfig,
  options?: PageRenderOptions,
): Promise<Response | undefined> {
  if (
    (isPageResponseError(error) && !isRecoverableHttpException(error)) ||
    (error instanceof Error && unrenderableBoundaries.has(error)) ||
    c.finalized
  ) {
    return undefined;
  }
  const context = asCloudContext(c);
  if (options?.renderMode !== 'island' && needsPageReload(context)) {
    return legacyPageResponse(context);
  }
  return renderPageFailure(context, error, undefined, renderFn, getAssetTags, configHead, options);
}

/**
 * The head for one boundary render: its `.server` companion's head() merged with the config
 * and middleware head, with the built-in title when none is set. An error page must still
 * render when that file fails, so any failure (import, head(), reading what it returned, or
 * a value the page payload or HTML head can't hold) is logged and the default head applies.
 */
async function boundaryPageHead(
  c: CloudContext,
  load: (() => Promise<{ head?: BoundaryHeadHandler }>) | undefined,
  props: Parameters<BoundaryHeadHandler>[1],
  configHead: HeadConfig | undefined,
  middlewareHead: HeadConfig | undefined,
  defaultHead: HeadConfig | undefined,
  defaultTitle: string,
): Promise<HeadConfig> {
  const build = (declared: HeadConfig | undefined, resolved = defaultHead): HeadConfig => {
    if (resolved?.title !== undefined) {
      return { ...resolved };
    }
    const titleTemplate = resolveTitleTemplate(configHead, middlewareHead, declared);
    return {
      ...resolved,
      title: resolvePageTitle({ page: defaultTitle, template: titleTemplate }),
      ...(titleTemplate && { titleTemplate }),
    };
  };
  if (load) {
    try {
      const declared = (await load()).head?.(c, props);
      if (declared) {
        const head = build(declared, resolveRequestHead(c, configHead, middlewareHead, declared));
        // Render here, inside the guard, so bad values fall back instead of failing the page.
        serializePageData({ head });
        renderHeadToString(head);
        renderHtmlAttrs(head);
        renderBodyAttrs(head);
        return head;
      }
    } catch (failure) {
      logPageError(c.req.raw, props.error.status, failure, 'error page head failed');
    }
  }
  return build(undefined);
}

/** Recover one completed GET operation without replaying its middleware or loader. */
async function renderPageFailure(
  c: CloudContext,
  error: unknown,
  original: Response | undefined,
  renderFn: RenderPage,
  getAssetTags: GetAssetTags,
  configHead: HeadConfig | undefined,
  options: PageRenderOptions | undefined,
  validatedQuery?: ValidatedPageQuery,
): Promise<Response | undefined> {
  const httpError = isPageResponseError(error);
  const explicit = httpError ? error.getResponse() : original;
  const recoverHttpError = isRecoverableHttpException(error);
  if (
    explicit &&
    ((!recoverHttpError && explicit.status !== 404) || explicit.headers.has('Content-Disposition'))
  ) {
    return undefined;
  }
  const notFound = explicit?.status === 404;
  const candidates = notFound
    ? [
        options?.boundaries?.notFound,
        ...(options?.boundaries?.notFoundErrors ?? options?.boundaries?.errors ?? []),
      ]
    : options?.boundaries?.errors;
  if (!candidates?.[0]) {
    return undefined;
  }
  c.header('Cache-Control', 'no-store');
  if (options?.renderMode !== 'island') {
    varyPagesResponse(c);
  }
  let status = recoverHttpError ? error.status : notFound ? 404 : 500;
  let message = recoverHttpError
    ? httpExceptionMessage(error, explicit?.statusText)
    : notFound
      ? (httpError && error instanceof Error && error.message) || 'Not Found'
      : 'Internal Server Error';
  if (!notFound && !recoverHttpError && options?.dev && error instanceof Error) {
    message = error.message;
  }
  if (error && !notFound && !recoverHttpError) {
    logPageError(c.req.raw, status, error);
  }
  const id = requestPageErrorId(c.req.raw);
  let stack = options?.dev && error instanceof Error ? error.stack : undefined;
  let lastFailure: unknown;
  const shared = (c.get('shared') as Record<string, unknown> | undefined) ?? {};
  const middlewareHead = c.get('headDefaults');
  let head: HeadConfig | undefined;
  // Invalid shared/head input is not repairable by trying another component.
  try {
    head = resolveRequestHead(c, configHead, middlewareHead, undefined);
    serializePageData({ shared, head });
  } catch (cause) {
    throw boundaryRenderFailure(cause);
  }
  const url = requestPathWithSearch(c);
  let query: Record<string, unknown> | undefined;
  if (validatedQuery) {
    try {
      const capturedQuery = exposedLoaderQuery(validatedQuery, options?.querySchema);
      if (capturedQuery) {
        serializePageData({ query: capturedQuery });
        query = capturedQuery;
      }
    } catch {
      // The recovery page can use raw values when the captured query cannot be published.
    }
  }
  const attempted = new Set<string>();
  for (const component of candidates) {
    if (!component || attempted.has(component)) {
      continue;
    }
    attempted.add(component);
    const props = {
      error: { status, message, id, origin: 'server', ...(stack && { stack }) } satisfies PageError,
    };
    const page: PageObject = {
      component,
      props,
      shared,
      params: requestParams(c),
      ...(query && { query }),
      url,
      errors: null,
      head: await boundaryPageHead(
        c,
        options?.boundaries?.loadHeads?.[component],
        props,
        configHead,
        middlewareHead,
        head,
        status === 404
          ? 'Not Found'
          : recoverHttpError && status !== 500
            ? message
            : 'Internal Server Error',
      ),
      ...(options?.defaultHead && { defaultHead: head ?? {} }),
    };
    try {
      let response: Response;
      if (isPageDataRequest(c) && options?.renderMode !== 'island') {
        response = pageJsonResponse(c, page);
      } else {
        const { html, assetTags } = await renderPageHtml(
          c,
          page,
          component,
          options?.renderMode ?? 'server',
          renderFn,
          getAssetTags,
        );
        response = renderedResponse(c, html, 'text/html; charset=utf-8', assetTags);
      }
      const headers = new Headers(explicit?.headers);
      for (const [key, value] of response.headers) {
        if (key !== 'set-cookie') {
          headers.set(key, value);
        }
      }
      for (const cookie of response.headers.getSetCookie()) {
        if (!headers.getSetCookie().includes(cookie)) {
          headers.append('Set-Cookie', cookie);
        }
      }
      for (const key of [
        'Content-Length',
        'Content-Encoding',
        'Content-Range',
        'ETag',
        'Last-Modified',
      ]) {
        headers.delete(key);
        c.header(key, undefined);
      }
      headers.set('Cache-Control', 'no-store');
      // Hono merges its current headers into the returned Response at finalization.
      c.header('Cache-Control', 'no-store');
      c.header('Set-Cookie', undefined);
      for (const cookie of headers.getSetCookie()) {
        c.header('Set-Cookie', cookie, { append: true });
      }
      if (original) {
        await original.body?.cancel();
      }
      return new Response(c.req.method === 'HEAD' ? null : response.body, { status, headers });
    } catch (failure) {
      logPageError(c.req.raw, 500, failure, 'error page failed');
      lastFailure = failure;
      status = 500;
      message =
        options?.dev && failure instanceof Error ? failure.message : 'Internal Server Error';
      stack = options?.dev && failure instanceof Error ? failure.stack : undefined;
    }
  }
  throw boundaryRenderFailure(lastFailure);
}

/**
 * Per-route middleware from `defineHandler(middleware..., handler)` wraps the
 * response `endpoint` builds from the leaf handler, as it wraps a route's
 * response, so it sees and may edit the rendered page after `next()`.
 */
function runPageHandler(
  handler: NonNullable<PageHandler>,
  c: CloudContext,
  endpoint: (leaf: HandlerLeaf) => Promise<Response>,
): Promise<Response> {
  const composition = getHandlerComposition(handler);
  return composition
    ? executeComposedHandler(c, composition.middlewares, () => endpoint(composition.leaf))
    : endpoint((context) => handler(context));
}

interface FormValidationErrors {
  [key: string]: string;
}

/** Flatten withValidator's { issues: [{ slot, issues: [{ message, path }] }] } into { field: message } */
export function flattenValidationErrors(body: unknown): FormValidationErrors {
  const errors: Record<string, string> = {};
  const issues = (body as ValidationErrorBody | null)?.issues;
  if (issues) {
    for (const slotIssue of issues) {
      for (const issue of slotIssue.issues ?? []) {
        // path is a dot-joined string from flattenIssues (e.g. "name", "address.city")
        const key = typeof issue.path === 'string' ? issue.path : slotIssue.slot;
        if (typeof key === 'string') {
          errors[key] = issue.message ?? 'Invalid value';
        }
      }
    }
  }
  return errors;
}

/** Strip deferred sentinels from props, setting their keys to null. Used by mutations. */
function stripDeferred(props: Record<string, unknown>) {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (value && typeof value === 'object' && DEFERRED in value) {
      result[key] = null;
    } else {
      result[key] = value;
    }
  }
  return result;
}

async function writeRenderResult(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  encoder: TextEncoder,
  result: PageRenderResult,
): Promise<void> {
  if (typeof result === 'string') {
    await writer.write(encoder.encode(result));
    return;
  }

  const reader = result.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      return;
    }
    await writer.write(value);
  }
}

function renderedResponse(
  c: CloudContext,
  result: PageRenderResult,
  contentType: string,
  assetTags?: AssetTags,
): Response {
  return new Response(result, {
    // Hono's lazy c.res getter ignores the private status set by c.status().
    // Use its response factory to read that status without changing our header merging.
    // https://github.com/honojs/hono/blob/v4.13.17/src/context.ts#L403-L407
    // https://github.com/honojs/hono/blob/v4.13.17/src/context.ts#L652-L659
    status: c.newResponse(null).status,
    headers: adjustDevCssCsp(
      c,
      pageResponseHeaders(c, {
        'content-type': contentType,
        // ISR copies the page data out of this document into its JSON cache, and
        // keeps the build with it.
        ...buildHeaders(pagesBuildId()),
        ...POWERED_BY,
      }),
      assetTags?.devCssNonce,
    ),
  });
}

/** `status` is set when an error component may show the message too. */
type DeferredRejection = { error: string; status?: number };

/**
 * What the browser receives for a rejected deferred prop. HTTPException
 * messages are deliberate and pass through, as in the page error handler.
 * Anything else is logged and, outside dev, replaced with a generic message so
 * internal details (SQL, hostnames, URLs) do not reach the page.
 */
function deferredRejection(c: CloudContext, err: unknown, dev: boolean): DeferredRejection {
  const error = err instanceof Error ? err.message : String(err);
  if (isPageResponseError(err)) {
    return { error, ...(isRecoverableHttpException(err) && { status: err.status }) };
  }
  logPageError(c.req.raw, 500, err, 'deferred prop failed');
  return { error: dev ? error : 'Internal Server Error' };
}

/** Build a streaming response that sends an initial chunk then streams deferred results. */
function streamDeferredResponse(
  initialChunk: PageRenderResult,
  deferredMap: Record<string, ResolvedDeferredGroup>,
  c: CloudContext,
  contentType: string,
  dev: boolean,
  formatResolved: (group: string, data: unknown) => string,
  formatRejected: (group: string, rejection: DeferredRejection) => string,
  assetTags?: AssetTags,
): Response {
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  const entries = Object.entries(deferredMap);
  const pendingChunks = entries.map(([group, { resolver }]) =>
    resolver(c)
      .then((data) => formatResolved(group, data))
      .catch((err: unknown) => formatRejected(group, deferredRejection(c, err, dev))),
  );

  (async () => {
    await writeRenderResult(writer, encoder, initialChunk);
    await Promise.all(
      pendingChunks.map(async (chunk) => writer.write(encoder.encode(await chunk))),
    );
    await writer.close();
  })().catch((error: unknown) => {
    writer.abort(error).catch(() => {});
  });

  return renderedResponse(c, readable, contentType, assetTags);
}

function asCloudContext(c: PageRequestContext): CloudContext {
  return c as CloudContext;
}

/** Handle GET page request — run handler, return page object or SSR HTML */
export async function handlePageGet(
  handler: PageHandler,
  headFn: PageHeadHandler,
  c: PageRequestContext,
  componentId: string,
  renderFn: RenderPage,
  getAssetTags: GetAssetTags,
  configHead?: HeadConfig,
  options?: PageRenderOptions,
): Promise<Response> {
  return runPageGet(
    handler,
    headFn,
    asCloudContext(c),
    componentId,
    renderFn,
    getAssetTags,
    configHead,
    options,
  );
}

/**
 * Resolve the head for this request and make the crawler-only tags absolute.
 * A prerender renders on a placeholder origin, so it keeps relative values.
 * The title template stays on the page payload so the client can wrap a `useHead` title.
 */
function resolveRequestHead(
  c: CloudContext,
  configHead: HeadConfig | undefined,
  middlewareHead: HeadConfig | undefined,
  pageHead: HeadConfig | undefined,
): HeadConfig | undefined {
  let head = absolutizeHead(
    resolveHead(configHead, middlewareHead, pageHead),
    isPrerender() ? undefined : (c.originalUrl?.()?.href ?? c.req.url),
  );
  // The renderer adds the request's nonce to head scripts. Keep it out of the page
  // data, where injected markup could read it.
  if (head?.script && requestNonce(c)) {
    head = { ...head, script: head.script.map(({ nonce: _, ...script }) => script) };
  }
  const titleTemplate = resolveTitleTemplate(configHead, middlewareHead, pageHead);
  return titleTemplate ? { ...head, titleTemplate } : head;
}

/**
 * The page's head and, when `options.defaultHead` is set and the page adds its own,
 * the head without it.
 */
function resolveRequestHeads(
  c: CloudContext,
  configHead: HeadConfig | undefined,
  middlewareHead: HeadConfig | undefined,
  pageHead: HeadConfig | undefined,
  options: PageRenderOptions | undefined,
): Pick<PageObject, 'head' | 'defaultHead'> {
  const head = resolveRequestHead(c, configHead, middlewareHead, pageHead);
  // An empty head stands for "no defaults", so the client still drops the page's.
  const defaultHead =
    options?.defaultHead && pageHead
      ? (resolveRequestHead(c, configHead, middlewareHead, undefined) ?? {})
      : undefined;
  return { ...(head && { head }), ...(defaultHead && { defaultHead }) };
}

async function runPageGet(
  handler: PageHandler,
  headFn: PageHeadHandler,
  c: CloudContext,
  componentId: string,
  renderFn: RenderPage,
  getAssetTags: GetAssetTags,
  configHead?: HeadConfig,
  options?: PageRenderOptions,
): Promise<Response> {
  const renderMode = options?.renderMode ?? 'server';

  if (renderMode !== 'island' && needsPageReload(c)) {
    return legacyPageResponse(c);
  }

  const recover = (error: unknown, response?: Response, validatedQuery?: ValidatedPageQuery) =>
    renderPageFailure(
      c,
      error,
      response,
      renderFn,
      getAssetTags,
      configHead,
      options,
      validatedQuery,
    );
  // Recovery runs within the loader leaf, leaving composed middleware in control.
  return runLoader(
    handler,
    c,
    async (props, validatedQuery) => {
      try {
        // Read at render time so per-route middleware can set them before next()
        const shared = (c.get('shared') as Record<string, unknown> | undefined) ?? {};
        const pageHead = headFn ? headFn(c, props) : undefined;
        const middlewareHead = c.get('headDefaults');
        const heads = resolveRequestHeads(c, configHead, middlewareHead, pageHead, options);
        if (renderMode !== 'island') {
          varyPagesResponse(c);
        }

        const { immediateProps, deferredMap } = separateDeferred(props);
        const hasDeferred = Object.keys(deferredMap).length > 0;
        if (hasDeferred && (options?.boundaries?.notFound || options?.boundaries?.errors.length)) {
          c.header('Cache-Control', 'no-store');
        }

        const deferredKeys: Record<string, string> = {};
        for (const [group, { keys }] of Object.entries(deferredMap)) {
          for (const key of keys) {
            deferredKeys[key] = group;
          }
        }

        const url = requestPathWithSearch(c);
        const query = exposedLoaderQuery(validatedQuery, options?.querySchema);
        const pageObj: PageObject = {
          component: componentId,
          props: immediateProps,
          params: requestParams(c),
          ...(query && { query }),
          shared,
          url,
          errors: null,
          ...heads,
          ...(hasDocumentProps(c) && { documentProps: true as const }),
          ...(hasDeferred && {
            deferred: Object.keys(deferredMap),
            deferredKeys,
          }),
        };
        if (options?.dev && query) {
          assertSerializableQuery(componentId, query);
        }

        // Island pages always render HTML — no Inertia JSON navigation
        if (renderMode !== 'island' && isPageDataRequest(c)) {
          // Prefetch and prerender requests: resolve all deferred props inline
          // (plain JSON, no streaming).
          if (resolvesDeferredInline(c) && hasDeferred) {
            const resolvedProps = { ...immediateProps };
            let deferredErrors: Record<string, string> | undefined;
            let deferredErrorStatuses: Record<string, number> | undefined;
            await Promise.all(
              Object.entries(deferredMap).map(async ([group, { resolver, keys }]) => {
                try {
                  const data = await resolver(c);
                  if (keys.length === 1) {
                    resolvedProps[keys[0]] = data ?? null;
                  } else {
                    const obj =
                      typeof data === 'object' && data !== null
                        ? (data as Record<string, unknown>)
                        : {};
                    for (const key of keys) {
                      resolvedProps[key] = obj[key];
                    }
                  }
                } catch (err) {
                  const { error, status } = deferredRejection(c, err, options?.dev === true);
                  (deferredErrors ??= {})[group] = error;
                  if (status !== undefined) {
                    (deferredErrorStatuses ??= {})[group] = status;
                  }
                  for (const key of keys) {
                    delete resolvedProps[key];
                  }
                }
              }),
            );
            return pageJsonResponse(c, {
              ...pageObj,
              props: resolvedProps,
              deferred: undefined,
              ...(deferredErrors && { deferredErrors }),
              ...(deferredErrorStatuses && { deferredErrorStatuses }),
            });
          }

          if (!hasDeferred) {
            return pageJsonResponse(c, pageObj);
          }
          // Stream NDJSON: first line is PageObject, subsequent lines are deferred groups
          c.header('X-VoidPages', 'true');
          c.header('X-VoidPages-Version', PAGES_PROTOCOL_VERSION);
          const build = pagesBuildId();
          if (build !== '') {
            c.header(PAGES_BUILD_HEADER, build);
          }
          return streamDeferredResponse(
            serializePageData(pageObj) + '\n',
            deferredMap,
            c,
            'application/x-ndjson',
            options?.dev === true,
            (group, data) => serializePageData({ __deferred: group, data }) + '\n',
            (group, rejection) => serializePageData({ __deferred: group, ...rejection }) + '\n',
          );
        }

        const { html, assetTags } = await renderPageHtml(
          c,
          pageObj,
          componentId,
          renderMode,
          renderFn,
          getAssetTags,
        );

        if (!hasDeferred) {
          return renderedResponse(c, html, 'text/html; charset=utf-8', assetTags);
        }

        // Stream HTML followed by deferred <script> tags
        return streamDeferredResponse(
          html,
          deferredMap,
          c,
          'text/html; charset=utf-8',
          options?.dev === true,
          (group, data) => {
            const g = safeJsonStringify(group);
            return `\n<script${nonceAttr(assetTags.nonce)}>(function(d){window.__resolveDeferred?window.__resolveDeferred(${g},d,true):(window.__deferredQueue??=[]).push([${g},d,0,true])})(${serializePageData(data)})</script>`;
          },
          (group, { error, status }) => {
            const g = safeJsonStringify(group);
            return `\n<script${nonceAttr(assetTags.nonce)}>(function(e,s){window.__rejectDeferred?window.__rejectDeferred(${g},e,s):(window.__deferredQueue??=[]).push([${g},0,e,s])})(${safeJsonStringify(error)}${status === undefined ? '' : `,${status}`})</script>`;
          },
          assetTags,
        );
      } catch (error) {
        const recovered = await recover(error, undefined, validatedQuery);
        if (recovered) {
          return recovered;
        }
        throw error;
      }
    },
    recover,
    {
      ownsNotFoundBoundary: options?.boundaries?.notFound !== undefined,
      exposeQuery: options?.exposeQuery,
    },
  );
}

function isSameOriginAction(request: Request): boolean {
  const origin = new URL(request.url).origin;
  const suppliedOrigin = request.headers.get('Origin');
  if (suppliedOrigin !== null) {
    return suppliedOrigin === origin;
  }
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none') {
    return false;
  }
  const referer = request.headers.get('Referer');
  if (referer !== null) {
    try {
      return new URL(referer).origin === origin;
    } catch {
      return false;
    }
  }
  // Non-browser clients may omit browser-controlled origin metadata entirely.
  return true;
}

/** Handle POST/PUT/PATCH/DELETE page request — run mutation, then re-run GET or redirect */
export async function handlePageMutation(
  mutationHandler: PageHandler,
  getHandler: PageHandler,
  headFn: PageHeadHandler,
  c: PageRequestContext,
  componentId: string,
  renderFn: RenderPage,
  getAssetTags: GetAssetTags,
  configHead?: HeadConfig,
  options?: PageRenderOptions,
): Promise<Response> {
  return runPageMutation(
    mutationHandler,
    getHandler,
    headFn,
    asCloudContext(c),
    componentId,
    renderFn,
    getAssetTags,
    configHead,
    options,
  );
}

async function runPageMutation(
  mutationHandler: PageHandler,
  getHandler: PageHandler,
  headFn: PageHeadHandler,
  c: CloudContext,
  componentId: string,
  renderFn: RenderPage,
  getAssetTags: GetAssetTags,
  configHead?: HeadConfig,
  options?: PageRenderOptions,
): Promise<Response> {
  if (!isSameOriginAction(c.req.raw)) {
    return new Response('Cross-origin page actions are not allowed.', { status: 403 });
  }
  const renderMode = options?.renderMode ?? 'server';
  // Rewrites and HTTP redirects can forward the original capability header.
  const requestedTargetId = c.req.header(PAGE_ACTION_RESULT_HEADER);
  let resultTargetId: string | undefined;
  if (
    requestedTargetId &&
    renderMode !== 'island' &&
    mutationHandler &&
    '__pageActionResult' in mutationHandler &&
    mutationHandler.__pageActionResult === true &&
    isPageDataRequest(c) &&
    !needsPageReload(c) &&
    requestedTargetId === pageActionTargetId(new URL(c.req.url))
  ) {
    resultTargetId = requestedTargetId;
  }

  function buildMutationPageObj(
    props: Record<string, unknown>,
    errors: Record<string, string> | null,
    validatedQuery: ValidatedPageQuery | undefined,
  ): PageObject {
    const shared = (c.get('shared') as Record<string, unknown> | undefined) ?? {};
    const middlewareHead = c.get('headDefaults');
    const pageHead = headFn ? headFn(c, props) : undefined;
    const heads = resolveRequestHeads(c, configHead, middlewareHead, pageHead, options);
    const url = requestPathWithSearch(c, hasActionKey(c.req.raw));
    const query = exposedLoaderQuery(validatedQuery, options?.querySchema);
    const page: PageObject = {
      component: componentId,
      props,
      params: requestParams(c),
      ...(query && { query }),
      shared,
      url,
      errors,
      ...heads,
    };
    if (options?.dev && query) {
      assertSerializableQuery(componentId, query);
    }
    return page;
  }

  // Errors from re-running the loader, which are not the action's.
  const rerenderErrors = new WeakSet<object>();

  // `c` has one status. App middleware and the loader set the page's own there, the action and its
  // middleware set theirs.
  function currentStatus(): StatusCode | undefined {
    try {
      return c.newResponse(null).status as StatusCode;
    } catch {
      // Middleware can set a status that no response can have, such as 103.
      return undefined;
    }
  }
  const statusBefore = currentStatus() ?? 200;
  let actionStatus = 200;
  const setStatus = c.status.bind(c);
  const restoreStatusMethod = replaceContextMethod(c, 'status', (status) => {
    actionStatus = status;
    setStatus(status);
  });

  /** Re-run the GET loader and respond with the page, optionally carrying validation errors. */
  async function respondWithPage(errors: Record<string, string> | null): Promise<Response> {
    // Middleware may have saved c.status before we wrapped it. Read the effective status
    // before the loader runs, keeping explicit calls even when they repeat the page status.
    const effective = currentStatus();
    if (effective !== undefined && effective !== statusBefore) {
      actionStatus = effective;
    }
    // The page and a loader's `c.json()` have a body, which these statuses don't allow. An action
    // that sets one counts as one that sets none.
    if (effective === undefined || [204, 205, 304].includes(actionStatus)) {
      setStatus(statusBefore);
      actionStatus = 200;
    }
    // Read before the loader runs, which may call `c.status()` too.
    const routerStatus = errors ? 200 : actionStatus;
    if (needsPageReload(c)) {
      return legacyPageResponse(c, errors);
    }
    try {
      return await runLoader(
        getHandler,
        c,
        async (props, validatedQuery) => {
          const pageObj = buildMutationPageObj(stripDeferred(props), errors, validatedQuery);
          varyPagesResponse(c);
          if (isPageDataRequest(c)) {
            // The router reads a 4xx or 5xx as the action's failure, so a page's own 403 or 503
            // gives way to the action's status.
            const pageStatus = c.newResponse(null).status;
            return pageJsonResponse(
              c,
              pageObj,
              routerStatus >= 400 || pageStatus >= 400 ? routerStatus : pageStatus,
            );
          }
          const { html, assetTags } = await renderPageHtml(
            c,
            pageObj,
            componentId,
            renderMode,
            renderFn,
            getAssetTags,
          );
          return renderedResponse(c, html, 'text/html; charset=utf-8', assetTags);
        },
        undefined,
        {
          exposeQuery: options?.exposeQuery,
          withoutActionKey: options?.exposeQuery && hasActionKey(c.req.raw),
        },
      );
    } catch (e) {
      if (e instanceof Error) {
        rerenderErrors.add(e);
      }
      throw e;
    }
  }

  function respondWithErrors(errors: Record<string, string>): Promise<Response> {
    if (resultTargetId !== undefined) {
      const response = legacyPageResponse(c, errors);
      response.headers.set(PAGE_ACTION_VALIDATION_HEADER, 'true');
      protectPageActionResultCache(response.headers);
      return Promise.resolve(response);
    }
    if (renderMode === 'island') {
      return Promise.resolve(Response.json({ errors }, { status: 422 }));
    }
    return respondWithPage(errors);
  }

  /** Respond to the action's result: a redirect, an error, or the re-rendered page. */
  async function respondToAction(leaf: NonNullable<PageHandler>): Promise<Response> {
    let result: unknown;
    try {
      result = await leaf(c);
    } catch (e) {
      if (e instanceof ValidationError) {
        return respondWithErrors(e.errors);
      }
      throw e;
    }

    // Handle Response results (from withValidator or explicit redirect)
    if (result instanceof Response) {
      const status = result.status;
      // Redirect
      if (status >= 300 && status < 400) {
        return result;
      }
      // Only a withValidator issues body becomes field errors; other 400s pass through
      if (status === 400) {
        const body: unknown = await result
          .clone()
          .json()
          .catch(() => null);
        if (Array.isArray((body as ValidationErrorBody | null)?.issues)) {
          return respondWithErrors(flattenValidationErrors(body));
        }
        return result;
      }
      // 204 (void from withValidator) — fall through to re-run GET
      if (status !== 204) {
        return result;
      }
    } else if (resultTargetId !== undefined) {
      const headers = pageResponseHeaders(c, {
        'Content-Type': PAGE_ACTION_RESULT_TYPE,
        [PAGE_ACTION_RESULT_HEADER]: resultTargetId,
      });
      headers.delete('X-VoidPages');
      protectPageActionResultCache(headers);
      return new Response(stringify({ result }), { headers });
    }

    // Re-run GET with fresh props for legacy clients and explicit 204s.
    if (renderMode === 'island') {
      return Response.json({ success: true });
    }
    return respondWithPage(null);
  }

  try {
    return await runPageHandler(mutationHandler ?? (() => undefined), c, respondToAction);
  } catch (e) {
    // Action middleware may throw ValidationError before the response exists. One
    // from the re-render, or after the response is set, is not turned into errors.
    if (e instanceof ValidationError && !rerenderErrors.has(e) && !c.finalized) {
      return await respondWithErrors(e.errors);
    }
    throw e;
  } finally {
    restoreStatusMethod();
  }
}
