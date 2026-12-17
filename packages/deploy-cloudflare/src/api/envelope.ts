import { CloudflareApiError } from './errors.ts';
import type { CloudflareApiMessage } from './errors.ts';

/** Paging details Cloudflare returns beside a list. */
export type CloudflareResultInfo = Readonly<{
  page?: number | null;
  per_page?: number | null;
  count?: number | null;
  total_count?: number | null;
  total_pages?: number | null;
  cursor?: string | null;
}>;

/** A successful Cloudflare v4 envelope. */
export type CloudflareEnvelope<T> = Readonly<{
  success: true;
  result: T;
  errors: ReadonlyArray<CloudflareApiMessage>;
  messages?: ReadonlyArray<unknown>;
  result_info?: CloudflareResultInfo;
}>;

const BODY_SNIPPET_LENGTH = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read `Retry-After` as seconds or an HTTP date. */
export function readRetryAfterMs(response: Response, now: number = Date.now()): number | undefined {
  const value = response.headers.get('Retry-After')?.trim();
  if (!value) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    return Math.ceil(Number(value) * 1000);
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** Read the `errors` list from a parsed body, keeping only well-formed entries. */
function readMessages(body: unknown): Array<CloudflareApiMessage> {
  if (!isRecord(body) || !Array.isArray(body.errors)) {
    return [];
  }
  const messages: Array<CloudflareApiMessage> = [];
  for (const entry of body.errors) {
    if (isRecord(entry) && typeof entry.message === 'string') {
      messages.push({
        code: typeof entry.code === 'number' ? entry.code : 0,
        message: entry.message,
      });
    }
  }
  return messages;
}

/** Read every error code, including those of entries that carry no message. */
function readCodes(body: unknown): Array<number> {
  if (!isRecord(body) || !Array.isArray(body.errors)) {
    return [];
  }
  const codes: Array<number> = [];
  for (const entry of body.errors) {
    if (isRecord(entry) && typeof entry.code === 'number' && entry.code !== 0) {
      codes.push(entry.code);
    }
  }
  return codes;
}

/**
 * Build the error for a failed response from its text. A body that is not an envelope (an
 * HTML page from Cloudflare's edge, a plain-text 429) or a failure without messages names
 * the status and the start of the body, so the operator can see what failed.
 */
export function cloudflareResponseError(
  response: Response,
  text: string,
  request: string,
): CloudflareApiError {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON; reported below with the start of the body.
  }
  const messages = readMessages(body);
  const codes = readCodes(body);
  const retryAfterMs = readRetryAfterMs(response);
  if (messages.length > 0) {
    // Callers match on this text, so it keeps the messages only; the codes are on the error.
    return new CloudflareApiError(
      `Cloudflare API error: ${messages.map((entry) => entry.message).join(', ')}`,
      { status: response.status, codes, messages, request, retryAfterMs },
    );
  }
  const snippet = text.replaceAll(/\s+/g, ' ').trim();
  const shortened =
    snippet.length > BODY_SNIPPET_LENGTH ? `${snippet.slice(0, BODY_SNIPPET_LENGTH)}…` : snippet;
  return new CloudflareApiError(
    `Cloudflare API error: HTTP ${response.status}` + (shortened ? `: ${shortened}` : ''),
    { status: response.status, codes, messages, request, retryAfterMs },
  );
}

/**
 * Read a Cloudflare v4 envelope, the one place every client parses one. Anything other than
 * a 2xx response carrying `success: true` becomes a `CloudflareApiError`.
 */
export async function readCloudflareEnvelope<T>(
  response: Response,
  request: string,
): Promise<CloudflareEnvelope<T>> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw cloudflareResponseError(response, text, request);
  }
  if (response.ok && isRecord(body) && body.success === true) {
    // The envelope shape is checked; `result` is typed by the endpoint the caller named.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return body as CloudflareEnvelope<T>;
  }
  throw cloudflareResponseError(response, text, request);
}
