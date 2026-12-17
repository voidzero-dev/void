/** Shape of a single page's head metadata. */
export type HeadDescriptor = {
  title?: string | undefined;
  meta?:
    | Array<{
        name?: string | undefined;
        property?: string | undefined;
        content?: string | undefined;
        charset?: string | undefined;
      }>
    | undefined;
  link?: Array<{ rel: string; href: string; [key: string]: string | undefined }> | undefined;
  script?:
    | Array<{
        src?: string | undefined;
        innerHTML?: string | undefined;
        [key: string]: string | undefined;
      }>
    | undefined;
  htmlAttrs?: Record<string, string> | undefined;
  bodyAttrs?: Record<string, string> | undefined;
};

/** Head metadata with title template support, for config, middleware and pages. */
export type HeadConfig = HeadDescriptor & {
  /**
   * Title template — `%s` is replaced with the title the page supplies. A
   * default `title` from config or middleware is used as written. A page or
   * middleware value replaces the one from a lower layer; an empty string
   * drops the template.
   */
  titleTemplate?: string | undefined;
};

/** Replace the first `%s` in a title template; an empty or missing template keeps the title. */
function applyTitleTemplate(template: string | undefined, title: string): string {
  return template ? template.replace('%s', () => title) : title;
}

/**
 * The title the server renders and the client shows, so both follow one rule:
 *
 * - `page`, a title the page supplies (from `head()` or `useHead()`), is wrapped by `template`.
 * - Without one, `fallback` is used as written: a default from config or middleware, or the
 *   page's title the server already resolved. A site name set as both the default title and the
 *   template's suffix isn't doubled.
 * - Each of `wrappers`, the `useHead({ titleTemplate })` calls without a `title`, then wraps the
 *   result in order, outside the page's own template.
 */
export function resolvePageTitle({
  page,
  fallback,
  template,
  wrappers = [],
}: {
  page?: string | undefined;
  fallback?: string | undefined;
  template?: string | undefined;
  wrappers?: ReadonlyArray<string> | undefined;
}): string | undefined {
  const title = page === undefined ? fallback : applyTitleTemplate(template, page);
  return title === undefined
    ? undefined
    : wrappers.reduce((wrapped, wrapper) => applyTitleTemplate(wrapper, wrapped), title);
}

/** The title template from the page, else middleware, else config; `""` drops the ones below. */
export function resolveTitleTemplate(
  configHead: HeadConfig | undefined,
  middlewareHead: HeadConfig | undefined,
  pageHead: HeadConfig | undefined,
): string | undefined {
  return (
    (pageHead?.titleTemplate ?? middlewareHead?.titleTemplate ?? configHead?.titleTemplate) ||
    undefined
  );
}

/**
 * Merge head descriptors with precedence: page > middleware > config.
 *
 * - `title`: page wins, wrapped by `titleTemplate` from the page, else middleware, else config.
 *   An empty template drops the ones below it. Without a page title, the middleware or config
 *   title is used as written.
 * - `meta`: page overrides entries with same `name`/`property`; others appended
 * - `link`/`script`: concatenated (config first, then middleware, then page)
 * - `htmlAttrs`/`bodyAttrs`: shallow merge, page wins conflicts
 */
export function resolveHead(
  configHead: HeadConfig | undefined,
  middlewareHead: HeadConfig | undefined,
  pageHead: HeadConfig | undefined,
): HeadDescriptor | undefined {
  if (!configHead && !middlewareHead && !pageHead) {
    return undefined;
  }

  const layers = [configHead, middlewareHead, pageHead];
  const result: HeadDescriptor = {};

  const title = resolvePageTitle({
    page: pageHead?.title,
    fallback: middlewareHead?.title ?? configHead?.title,
    template: resolveTitleTemplate(configHead, middlewareHead, pageHead),
  });
  if (title !== undefined) {
    result.title = title;
  }

  // Meta entries dedupe by charset/property/name; later layers win but keep
  // the first position (Map.set on an existing key preserves insertion order).
  const metaMap = new Map<string, NonNullable<HeadDescriptor['meta']>[number]>();
  for (const layer of layers) {
    if (!layer?.meta) {
      continue;
    }
    for (const entry of layer.meta) {
      const key = entry.charset
        ? 'charset'
        : entry.property
          ? `property:${entry.property}`
          : `name:${entry.name ?? ''}`;
      metaMap.set(key, entry);
    }
  }
  if (metaMap.size > 0) {
    result.meta = [...metaMap.values()];
  }

  const links = layers.flatMap((layer) => layer?.link ?? []);
  if (links.length > 0) {
    result.link = links;
  }

  const scripts = layers.flatMap((layer) => layer?.script ?? []);
  if (scripts.length > 0) {
    result.script = scripts;
  }

  const htmlAttrs = mergeAttrs(layers, 'htmlAttrs');
  if (htmlAttrs) {
    result.htmlAttrs = htmlAttrs;
  }

  const bodyAttrs = mergeAttrs(layers, 'bodyAttrs');
  if (bodyAttrs) {
    result.bodyAttrs = bodyAttrs;
  }

  if (
    result.title === undefined &&
    !result.meta &&
    !result.link &&
    !result.script &&
    !result.htmlAttrs &&
    !result.bodyAttrs
  ) {
    return undefined;
  }

  return result;
}

/** Shallow-merge an attribute map across layers; undefined when no layer sets it. */
function mergeAttrs(
  layers: ReadonlyArray<HeadDescriptor | undefined>,
  key: 'htmlAttrs' | 'bodyAttrs',
): Record<string, string> | undefined {
  let merged: Record<string, string> | undefined;
  for (const layer of layers) {
    const attrs = layer?.[key];
    if (attrs) {
      merged = Object.assign(merged ?? {}, attrs);
    }
  }
  return merged;
}

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** A ` nonce="…"` attribute for an inline tag Void renders, or nothing without a nonce. */
export function nonceAttr(nonce: string | undefined): string {
  return nonce ? ` nonce="${escapeHtml(nonce)}"` : '';
}

function serializeAttrs(attrs: Record<string, string | undefined>): string {
  return Object.entries(attrs)
    .filter((entry): entry is [string, string] => entry[1] !== null && entry[1] !== undefined)
    .map(([key, value]) => `${key}="${escapeHtml(value)}"`)
    .join(' ');
}

/** Meta tags that only work as an absolute URL, so crawlers can read them. */
const ABSOLUTE_URL_META = new Set([
  'og:image',
  'og:image:url',
  'og:image:secure_url',
  'og:video',
  'og:video:url',
  'og:video:secure_url',
  'og:audio',
  'og:audio:url',
  'og:audio:secure_url',
  'og:url',
  'twitter:image',
]);

/** Any scheme, or a protocol-relative `//host/path`, is already absolute. */
function isAbsoluteUrl(value: string): boolean {
  return value.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(value);
}

/**
 * Resolve relative values of the meta tags that must be absolute against the
 * request URL. Config, middleware and page layers all end up here after
 * merging, so a root-relative `og:image` becomes a URL social crawlers accept
 * without the app having to know its own origin.
 *
 * `requestUrl` is undefined while prerendering, which runs on a placeholder
 * origin: baking that origin into the built HTML would be worse than the
 * relative value, so the tags stay as written.
 */
export function absolutizeHead(
  head: HeadDescriptor | undefined,
  requestUrl: string | undefined,
): HeadDescriptor | undefined {
  const entries = head?.meta;
  if (!entries?.length || requestUrl === undefined) {
    return head;
  }
  let base: URL;
  try {
    base = new URL(requestUrl);
  } catch {
    // A request URL is always valid; keep the values as written if it is not.
    return head;
  }
  let meta: NonNullable<HeadDescriptor['meta']> | undefined;
  for (const [index, entry] of entries.entries()) {
    const key = entry.property ?? entry.name;
    const content = entry.content;
    if (!key || !content || !ABSOLUTE_URL_META.has(key) || isAbsoluteUrl(content)) {
      continue;
    }
    let resolved: string;
    try {
      resolved = new URL(content, base).href;
    } catch {
      // Leave a malformed value exactly as the app wrote it.
      continue;
    }
    meta ??= [...entries];
    meta[index] = { ...entry, content: resolved };
  }
  return meta ? { ...head, meta } : head;
}

/**
 * Serialize a HeadDescriptor to HTML tags for injection into `<head>`. Scripts
 * get the request's CSP nonce, which the page data leaves out.
 */
export function renderHeadToString(head: HeadDescriptor, nonce?: string): string {
  const parts: Array<string> = [];

  if (head.title !== undefined) {
    parts.push(`<title>${escapeHtml(head.title)}</title>`);
  }

  if (head.meta) {
    for (const entry of head.meta) {
      const attrs: Array<string> = [];
      if (entry.charset) {
        attrs.push(`charset="${escapeHtml(entry.charset)}"`);
      }
      if (entry.name) {
        attrs.push(`name="${escapeHtml(entry.name)}"`);
      }
      if (entry.property) {
        attrs.push(`property="${escapeHtml(entry.property)}"`);
      }
      if (entry.content !== undefined) {
        attrs.push(`content="${escapeHtml(entry.content)}"`);
      }
      parts.push(`<meta ${attrs.join(' ')}>`);
    }
  }

  if (head.link) {
    for (const entry of head.link) {
      parts.push(`<link ${serializeAttrs(entry)}>`);
    }
  }

  if (head.script) {
    for (const entry of head.script) {
      const { innerHTML, ...rest } = entry;
      const attrs = serializeAttrs(nonce ? { ...rest, nonce } : rest);
      if (innerHTML) {
        parts.push(`<script${attrs ? ' ' + attrs : ''}>${innerHTML}</script>`);
      } else if (attrs) {
        parts.push(`<script ${attrs}></script>`);
      }
    }
  }

  return parts.join('\n');
}

/** Serialize htmlAttrs to an attribute string (includes leading space). */
export function renderHtmlAttrs(head: HeadDescriptor): string {
  const attrs = head.htmlAttrs ? serializeAttrs(head.htmlAttrs) : '';
  return attrs ? ' ' + attrs : '';
}

/** Serialize bodyAttrs to an attribute string (includes leading space). */
export function renderBodyAttrs(head: HeadDescriptor): string {
  const attrs = head.bodyAttrs ? serializeAttrs(head.bodyAttrs) : '';
  return attrs ? ' ' + attrs : '';
}
