import { LEGACY_PAGES_HEADER_NAMES, PAGES_HEADER_NAMES, withPagesHeaderNames } from '@void/edge';

/**
 * Answers a request from a tab that still uses the Pages header names from before
 * they joined the `x-void-*` family (`X-VoidPages-*`), such as a tab opened before
 * the deploy that crossed the rename. Its headers are renamed on the way in and the
 * answer's on the way out, so the tab gets the protocol it speaks. When its build
 * is gone, that answer is the build reload every stale tab already gets.
 */
export async function withLegacyPagesHeaders(
  request: Request,
  handle: (request: Request) => Promise<Response>,
): Promise<Response> {
  if (
    !request.headers.has(LEGACY_PAGES_HEADER_NAMES.pages) ||
    request.headers.has(PAGES_HEADER_NAMES.pages)
  ) {
    return handle(request);
  }
  const headers = withPagesHeaderNames(request.headers, PAGES_HEADER_NAMES);
  const response = await handle(new Request(request, { headers }));
  // A WebSocket handshake carries no Pages headers and can't be rebuilt.
  if (response.status === 101) {
    return response;
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: withPagesHeaderNames(response.headers, LEGACY_PAGES_HEADER_NAMES),
  });
}
