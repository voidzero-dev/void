import { LEGACY_PAGES_HEADER_NAMES, PAGES_HEADER_NAMES } from '@void/edge';
import type { PagesHeaderNames } from '@void/edge';

type RequestHeaders = { header(name: string): string | undefined };

/**
 * The names the admin's Pages client asked for a page object with, or `null` for
 * a document request. A tab opened before the Pages headers joined the `x-void-*`
 * family asks with the old names, and reads its answer under them.
 */
export function pagesRequestNames(req: RequestHeaders): PagesHeaderNames | null {
  return (
    [PAGES_HEADER_NAMES, LEGACY_PAGES_HEADER_NAMES].find(
      (names) => req.header(names.pages) === 'true',
    ) ?? null
  );
}

export function isPagesRequest(req: RequestHeaders): boolean {
  return pagesRequestNames(req) !== null;
}
