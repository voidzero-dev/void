/**
 * Outcomes Cloudflare records when the connection closed early. That is usually the visitor
 * leaving: `responseStreamDisconnected` is common for a WebSocket whose client closed it.
 */
export const DISCONNECTED_REQUEST_OUTCOMES: ReadonlyArray<string> = [
  'canceled',
  'responseStreamDisconnected',
];

/**
 * Outcomes that are not an error by themselves. Every other one is, including any Cloudflare adds
 * later. The CLI and the platform both filter `void project logs --level error` with this list.
 */
export const NON_ERROR_REQUEST_OUTCOMES: ReadonlyArray<string> = [
  'ok',
  ...DISCONNECTED_REQUEST_OUTCOMES,
];
