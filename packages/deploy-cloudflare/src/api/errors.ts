/** A message and code from a Cloudflare v4 envelope's `errors` list. */
export type CloudflareApiMessage = Readonly<{ code: number; message: string }>;

/**
 * Codes Cloudflare uses when a create names something that is already there. Services
 * report the same condition with their own codes, so callers ask the error instead.
 */
const ALREADY_EXISTS_CODES: ReadonlySet<number> = new Set([
  // D1: a database with that name already exists.
  7502,
  // R2: the bucket you tried to create already exists.
  10_004,
  // Workers KV: a namespace with this title already exists.
  10_014,
  // Queues: the queue name is already taken.
  11_009,
]);

/** Codes Cloudflare uses when the addressed Worker, deployment or resource does not exist. */
const NOT_FOUND_CODES: ReadonlySet<number> = new Set([10_006, 10_007, 10_090, 7404]);

const ALREADY_EXISTS_MESSAGE = /already exists|already been created|already taken|duplicate/i;

/**
 * A Cloudflare API call that failed. Carries the HTTP status, the envelope's error codes
 * and the method and path it answers. The path stays out of the message because some
 * callers show the message to tenants and the path holds account and resource IDs.
 */
export class CloudflareApiError extends Error {
  readonly status: number;
  /** The envelope's numeric error codes. Empty when the body was not a Cloudflare envelope. */
  readonly codes: ReadonlyArray<number>;
  /** The envelope's error messages, in order. */
  readonly messages: ReadonlyArray<CloudflareApiMessage>;
  /** The method and path, such as `POST /client/v4/accounts/<id>/d1/database`. */
  readonly request: string | undefined;
  /** How long Cloudflare asked us to wait before retrying, when it said. */
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    init: {
      status: number;
      codes?: ReadonlyArray<number>;
      messages?: ReadonlyArray<CloudflareApiMessage>;
      request?: string;
      retryAfterMs?: number;
    },
  ) {
    super(message);
    this.name = 'CloudflareApiError';
    this.status = init.status;
    this.codes = init.codes ?? [];
    this.messages = init.messages ?? [];
    this.request = init.request;
    this.retryAfterMs = init.retryAfterMs;
  }

  /** The first error code, which is the one Cloudflare's docs and support refer to. */
  get code(): number | undefined {
    return this.codes[0];
  }

  /** Cloudflare refused a create because the name or resource is already there. */
  isAlreadyExists(): boolean {
    if (this.status === 409 || this.codes.some((code) => ALREADY_EXISTS_CODES.has(code))) {
      return true;
    }
    return this.messages.some((entry) => ALREADY_EXISTS_MESSAGE.test(entry.message));
  }

  /** The addressed resource does not exist. */
  isNotFound(): boolean {
    // 410 is Vectorize's answer for an index that was deleted.
    return (
      this.status === 404 ||
      this.status === 410 ||
      this.codes.some((code) => NOT_FOUND_CODES.has(code))
    );
  }
}

/** The request did not finish within its deadline. A write may still have been applied. */
export class CloudflareApiTimeoutError extends Error {
  readonly request: string;
  constructor(request: string, deadlineMs: number, write: boolean) {
    super(
      `Cloudflare API request timed out after ${Math.round(deadlineMs / 1000)} seconds: ${request}.` +
        (write ? ' The write may have succeeded; inspect its state before retrying.' : ''),
    );
    this.name = 'CloudflareApiTimeoutError';
    this.request = request;
  }
}

/**
 * Whether an HTTP status refuses the request outright. A timeout (408) or rate limit
 * (429) leaves a write's outcome open, and a 5xx may have applied it.
 */
export function isDefinitiveRefusalStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Whether Cloudflare itself refused the request. Only a parsed envelope with error codes
 * proves that: an HTML or plain-text 4xx may come from a proxy or the edge in front of
 * the API, so the write's outcome stays open.
 */
export function isDefinitiveCloudflareRefusal(error: unknown): error is CloudflareApiError {
  return (
    error instanceof CloudflareApiError &&
    error.codes.length > 0 &&
    isDefinitiveRefusalStatus(error.status)
  );
}

/** A `CloudflareApiError` for a missing resource. */
export function isCloudflareNotFound(error: unknown): error is CloudflareApiError {
  return error instanceof CloudflareApiError && error.isNotFound();
}

/** A `CloudflareApiError` for a create that found the resource already there. */
export function isCloudflareAlreadyExists(error: unknown): error is CloudflareApiError {
  return error instanceof CloudflareApiError && error.isAlreadyExists();
}
