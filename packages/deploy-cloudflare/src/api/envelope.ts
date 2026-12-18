import { readText } from '@void/deploy-core/async';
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

/**
 * A Cloudflare v4 envelope reporting a failure. Cloudflare sometimes sends an error with a code
 * and no message, which the generated schemas don't allow for, so `message` is optional here.
 */
type CloudflareFailureEnvelope = Readonly<{
  success: false;
  errors?: ReadonlyArray<Readonly<{ code?: number; message?: string }>>;
  result?: null;
}>;

/** A response body as Cloudflare sends it, or undefined when it is not JSON (an edge HTML page). */
export function parseCloudflareEnvelope<T>(
  text: string,
): CloudflareEnvelope<T> | CloudflareFailureEnvelope | undefined {
  try {
    // The one place the client trusts Cloudflare's JSON: every response is parsed here and
    // read through these types, so no caller checks the envelope's shape again.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const body = JSON.parse(text) as CloudflareEnvelope<T> | CloudflareFailureEnvelope | null;
    return body ?? undefined;
  } catch {
    return undefined;
  }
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

/** The errors that carry a message, with their codes. */
function readMessages(body: CloudflareFailureEnvelope | undefined): Array<CloudflareApiMessage> {
  const messages: Array<CloudflareApiMessage> = [];
  for (const entry of body?.errors ?? []) {
    if (entry.message !== undefined) {
      messages.push({ code: entry.code ?? 0, message: entry.message });
    }
  }
  return messages;
}

/** Every error code, including those of errors that carry no message. */
function readCodes(body: CloudflareFailureEnvelope | undefined): Array<number> {
  const codes: Array<number> = [];
  for (const entry of body?.errors ?? []) {
    if (entry.code) {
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
  // A 2xx body that is not a successful envelope is a failure too; read it for its errors.
  const parsed = parseCloudflareEnvelope<unknown>(text);
  const body = parsed?.success === true ? undefined : parsed;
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
  // An HTML error page from a proxy says what happened in its title.
  const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1];
  const snippet = (title ?? text).replaceAll(/\s+/g, ' ').trim();
  const shortened =
    snippet.length > BODY_SNIPPET_LENGTH ? `${snippet.slice(0, BODY_SNIPPET_LENGTH)}…` : snippet;
  return new CloudflareApiError(
    `Cloudflare API error: HTTP ${response.status}` + (shortened ? `: ${shortened}` : ''),
    { status: response.status, codes, messages, request, retryAfterMs },
  );
}

/**
 * Read a Cloudflare v4 envelope, the one place every client parses one. Anything other than
 * a 2xx response carrying `success: true` becomes a `CloudflareApiError`. `signal` stops
 * the read and cancels the body.
 */
export async function readCloudflareEnvelope<T>(
  response: Response,
  request: string,
  signal?: AbortSignal,
): Promise<CloudflareEnvelope<T>> {
  const text = await readText(response, { limit: Number.POSITIVE_INFINITY, signal });
  const body = parseCloudflareEnvelope<T>(text);
  // `result` is typed by the endpoint the caller named.
  if (response.ok && body?.success === true) {
    return body;
  }
  throw cloudflareResponseError(response, text, request);
}
