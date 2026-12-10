import { matchPatternCaptures, substituteParams } from '@void/edge';

/**
 * A `routing.redirects` or `routing.rewrites` rule from `void.config.ts`, as the
 * client router applies it. A null destination is a redirect: the server answers
 * those URLs itself, so they never resolve to a page.
 */
export type ClientRoutingRule = Readonly<{
  source: string;
  destination: string | null;
  host?: string;
}>;

/**
 * The pathname the server routes `url` to once static routing rules have run, or
 * null when a redirect answers it. Like the server, the first matching rule wins,
 * it matches the encoded pathname, and its destination is not matched again.
 */
export function resolveRoutingRules(
  url: URL,
  rules: ReadonlyArray<ClientRoutingRule>,
): string | null {
  for (const rule of rules) {
    if (rule.host !== undefined && rule.host !== url.hostname) {
      continue;
    }
    const params = matchPatternCaptures(rule.source, url.pathname);
    if (!params) {
      continue;
    }
    if (rule.destination === null) {
      return null;
    }
    // The URL setter encodes the destination the same way the server's does.
    const rewritten = new URL(url);
    rewritten.pathname = substituteParams(rule.destination, params);
    return rewritten.pathname;
  }
  return url.pathname;
}
