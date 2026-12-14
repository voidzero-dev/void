import { pagesHeaderNames } from '@void/edge';

/**
 * Whether the admin's Pages client asked for a page object. A tab opened before
 * the Pages headers joined the `x-void-*` family asks with the old names.
 */
export function isPagesRequest(request: Request): boolean {
  const names = pagesHeaderNames(request.headers);
  return names !== null && request.headers.get(names.pages) === 'true';
}
