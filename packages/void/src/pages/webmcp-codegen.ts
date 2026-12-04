import type { PageScanResult } from './types.ts';
import type { NavigateToolPage } from './webmcp.ts';

/** WebMCP options of a framework adapter. */
export type WebMcpConfig = {
  /** Offer a `navigate` tool that opens any of the app's pages. */
  navigate?: boolean;
};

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

export function navigateToolPages(scan: PageScanResult): Array<NavigateToolPage> {
  const pages: Array<NavigateToolPage> = [];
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
 * Client entry code that registers the WebMCP tools the adapter options enable. It expects
 * `router` and `matchRoute` in scope, as every generated client entry defines them.
 */
export function generateWebMcpClientCode(
  scan: PageScanResult,
  webmcp: WebMcpConfig | undefined,
): string {
  if (!webmcp?.navigate) {
    return '';
  }
  return `
import { registerNavigateTool as __voidRegisterNavigateTool } from "void/pages-client";
__voidRegisterNavigateTool(router, matchRoute, ${JSON.stringify(navigateToolPages(scan))});
`;
}
