import type { Plugin } from 'vite';
import type { PagesClientExtension } from 'void/pages';

export type VoidWebMcpOptions = {
  /** Offer a `navigate` tool that opens any of the app's pages. Defaults to `true`. */
  navigate?: boolean;
};

/** Offer the app's pages to agents in the browser through WebMCP. */
export function voidWebMcp(options: VoidWebMcpOptions = {}): Plugin {
  const extension: PagesClientExtension = {
    module: '@void/webmcp/client',
    options: { navigate: options.navigate ?? true },
  };
  return { name: 'void:webmcp', api: { voidPagesClient: extension } };
}
