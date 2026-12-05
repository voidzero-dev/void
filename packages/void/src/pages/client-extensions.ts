import type { Plugin } from 'vite';
import type { ClientPage } from './client-context.ts';
import type { PageScanResult } from './types.ts';

/**
 * Code another Vite plugin adds to the Pages client entry. A plugin offers it as
 * `api.voidPagesClient`. The client entry imports `module` and calls its default export with a
 * `PagesClientContext` and `options` once the router exists.
 */
export type PagesClientExtension = {
  /** A module specifier the client entry can import, such as a package export. */
  module: string;
  /** A JSON-serializable value passed to the default export. */
  options?: unknown;
};

function isClientExtension(value: unknown): value is PagesClientExtension {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { module?: unknown }).module === 'string'
  );
}

/** The client extensions that resolved Vite plugins offer, in plugin order. */
export function collectClientExtensions(
  plugins: ReadonlyArray<Plugin>,
): Array<PagesClientExtension> {
  const extensions: Array<PagesClientExtension> = [];
  for (const plugin of plugins) {
    const extension: unknown = (plugin.api as { voidPagesClient?: unknown } | undefined)
      ?.voidPagesClient;
    if (extension === undefined) {
      continue;
    }
    if (!isClientExtension(extension)) {
      throw new TypeError(
        `Vite plugin "${plugin.name}" sets api.voidPagesClient without a module specifier.`,
      );
    }
    extensions.push(extension);
  }
  return extensions;
}

/** `/users/:id` as `/users/[id]`, the route syntax of page files and typed route strings. */
function displayPattern(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => {
      if (segment === '*') {
        return '[...path]';
      }
      const match = /^:([^{}]+)(\{\.\+\})?$/.exec(segment);
      if (!match) {
        return segment;
      }
      return match[2] ? `[...${match[1]}]` : `[${match[1]}]`;
    })
    .join('/');
}

/** The app's pages, once each, with their Markdown titles. */
export function clientPages(scan: PageScanResult): Array<ClientPage> {
  const pages: Array<ClientPage> = [];
  const seen = new Set<string>();
  for (const page of scan.pages) {
    const path = displayPattern(page.pattern);
    if (seen.has(path)) {
      continue;
    }
    seen.add(path);
    const title = page.metadata?.title;
    pages.push(title ? { path, title } : { path });
  }
  return pages;
}

/**
 * Client entry code that runs each extension. It expects `router` and `matchRoute` in scope, as
 * every generated client entry defines them.
 */
export function generateClientExtensionCode(
  scan: PageScanResult,
  extensions: ReadonlyArray<PagesClientExtension>,
): string {
  if (extensions.length === 0) {
    return '';
  }
  const lines = [
    '',
    'import { createPagesClientContext as __voidPagesClientContext } from "void/pages-client";',
    ...extensions.map(
      (extension, index) =>
        `import __voidClientExtension${index} from ${JSON.stringify(extension.module)};`,
    ),
    `const __voidClientContext = __voidPagesClientContext(router, matchRoute, ${JSON.stringify(clientPages(scan))});`,
    ...extensions.map(
      (extension, index) =>
        `__voidClientExtension${index}(__voidClientContext, ${JSON.stringify(extension.options ?? null)});`,
    ),
    '',
  ];
  return lines.join('\n');
}
