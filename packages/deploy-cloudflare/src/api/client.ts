import { deadline, readBytes, readText, sleep, within } from '@void/deploy-core/async';
import { cloudflareResponseError, readCloudflareEnvelope, readRetryAfterMs } from './envelope.ts';
import type { CloudflareEnvelope, CloudflareResultInfo } from './envelope.ts';
import { CloudflareApiError, CloudflareApiTimeoutError } from './errors.ts';

export const CLOUDFLARE_API_BASE_URL = 'https://api.cloudflare.com/client/v4';

/** Cloudflare's own deadline for API requests. */
export const CLOUDFLARE_API_DEADLINE_MS = 60_000;

/**
 * Supplies the authentication headers for each request. It is called per attempt, so an
 * OAuth session can refresh its bearer between retries.
 */
export type CloudflareApiAuth = () => Promise<Record<string, string>> | Record<string, string>;

/** Authenticate with an API token or an OAuth bearer. */
export function cloudflareBearerAuth(token: string): CloudflareApiAuth {
  return () => ({ Authorization: `Bearer ${token}` });
}

/** Authenticate with a Global API Key and the email of the user who owns it. */
export function cloudflareApiKeyAuth(credentials: {
  email: string;
  key: string;
}): CloudflareApiAuth {
  return () => ({ 'X-Auth-Email': credentials.email, 'X-Auth-Key': credentials.key });
}

/** When to retry. Writes are retried only after a 429, which Cloudflare never applied. */
export type CloudflareApiRetryPolicy = Readonly<{
  /** Total attempts, including the first. */
  attempts: number;
  /** Wait before the second attempt when Cloudflare gives no `Retry-After`; doubles after. */
  baseDelayMs: number;
  /** Longest wait. A longer `Retry-After` fails the request with the wait on the error. */
  maxDelayMs: number;
}>;

export const DEFAULT_CLOUDFLARE_RETRY_POLICY: CloudflareApiRetryPolicy = {
  attempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
};

/** The cf CLI release whose requests Void's match. Bump it with cf's releases. */
export const CLOUDFLARE_CLI_VERSION = '1.1.0';

/**
 * The User-Agent of every request to Cloudflare, as cf 1.1.0's version module builds it. The
 * CLI sends the rest of cf's headers through its fetch (`withCloudflareCliHeaders`).
 */
export const CLOUDFLARE_CLI_USER_AGENT: string = `cf-cli/${CLOUDFLARE_CLI_VERSION}`;

export type CloudflareApiInit = Readonly<{
  auth: CloudflareApiAuth;
  /** Defaults to the global `fetch`. Read at call time, so test doubles installed later apply. */
  fetch?: typeof fetch;
  baseUrl?: string;
  /** Per-attempt deadline, covering the body read. Defaults to 60 seconds. */
  deadlineMs?: number;
  retry?: CloudflareApiRetryPolicy;
  /** Extra headers sent with every request, such as an API date or attribution. */
  headers?: Record<string, string>;
  /**
   * Sees every response before its body is read and returns the one to read; a throw stops
   * the call. The platform's read budget records rate limits here. `signal` is the attempt's
   * deadline, for a body read here.
   */
  inspectResponse?: (
    response: Response,
    request: string,
    signal: AbortSignal,
  ) => Promise<Response> | Response;
}>;

export type CloudflareApiQuery = Record<string, string | number | boolean | undefined>;

export type CloudflareApiRequestInit = Readonly<{
  query?: CloudflareApiQuery;
  /** A JSON body. Mutually exclusive with `form` and `rawBody`. */
  json?: unknown;
  form?: FormData;
  /**
   * A body sent as is. A stream is read once, so a request with one is never repeated; a
   * caller that retries builds a new stream per attempt.
   */
  rawBody?: {
    body: string | Uint8Array<ArrayBuffer> | Blob | ReadableStream<Uint8Array>;
    contentType: string;
  };
  headers?: Record<string, string>;
  /** Replaces the client's auth for this request, such as an assets upload JWT. */
  auth?: CloudflareApiAuth;
  signal?: AbortSignal;
  deadlineMs?: number;
  /** Like the client's `inspectResponse`, for this request only; runs after the client's. */
  inspectResponse?: (
    response: Response,
    request: string,
    signal: AbortSignal,
  ) => Promise<Response> | Response;
  /**
   * Safe to repeat after a 5xx or a dropped connection. Defaults to true for GET and HEAD.
   * Every method is retried after a 429.
   */
  idempotent?: boolean;
}>;

export type CloudflareApiMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type CloudflarePaginationInit = Readonly<{
  query?: CloudflareApiQuery;
  perPage?: number;
  /** Fail rather than return a partial list when there are more pages than this. */
  maxPages?: number;
  signal?: AbortSignal;
}>;

/** An answer of any status, read to its end within the request's deadline. */
export type CloudflareApiAnswer = Readonly<{
  status: number;
  headers: Headers;
  body: Uint8Array;
}>;

/** One Cloudflare account or user's REST API, shared by native deploys, the installer and the platform. */
export interface CloudflareApi {
  readonly baseUrl: string;
  /** Send a request and return the envelope's `result`. */
  request<T>(
    method: CloudflareApiMethod,
    path: string,
    init?: CloudflareApiRequestInit,
  ): Promise<T>;
  /** Send a request and return the whole envelope, for `result_info`. */
  requestEnvelope<T>(
    method: CloudflareApiMethod,
    path: string,
    init?: CloudflareApiRequestInit,
  ): Promise<CloudflareEnvelope<T>>;
  /**
   * Send a request whose success body is not an envelope, such as a KV value or a GraphQL
   * answer, and read it to its end within the deadline, so a body that stalls fails like
   * stalled headers. Failures throw a `CloudflareApiError`. More than `limit` bytes of a
   * success body rejects with `BodyTooLarge`.
   */
  requestBytes(
    method: CloudflareApiMethod,
    path: string,
    init?: CloudflareApiRequestInit & { limit?: number },
  ): Promise<Uint8Array>;
  /**
   * Send a request and read its answer to the end within the deadline, whatever its status, for
   * an endpoint whose errors are not envelopes. A status is returned, never thrown, so only a
   * failed connection is retried. More than `limit` bytes rejects with `BodyTooLarge`.
   */
  requestAnswer(
    method: CloudflareApiMethod,
    path: string,
    init?: CloudflareApiRequestInit & { limit?: number },
  ): Promise<CloudflareApiAnswer>;
  /** {@link CloudflareApi.requestBytes}, decoded as UTF-8. */
  requestText(
    method: CloudflareApiMethod,
    path: string,
    init?: CloudflareApiRequestInit & { limit?: number },
  ): Promise<string>;
  /**
   * Send a request and return the 2xx response with its body unread, for a body the caller
   * streams elsewhere or discards. The deadline stops at the headers. Failures throw a
   * `CloudflareApiError`.
   */
  requestResponse(
    method: CloudflareApiMethod,
    path: string,
    init?: CloudflareApiRequestInit,
  ): Promise<Response>;
  /** Read every page of a list, by page number or by cursor. */
  paginate<T>(path: string, init?: CloudflarePaginationInit): Promise<Array<T>>;
}

/**
 * Build a path from a template, encoding each interpolated value as one path segment.
 * `apiPath\`/accounts/${id}/workers/scripts/${name}\`` cannot be redirected by a name with a slash.
 */
export function apiPath(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  let path = strings[0] ?? '';
  for (const [index, value] of values.entries()) {
    path += encodeURIComponent(String(value)) + (strings[index + 1] ?? '');
  }
  return path;
}

/**
 * Whether a failure leaves a retry safe and worthwhile. A deadline timeout is not retried: the
 * attempt already waited the whole deadline, and retrying would multiply a hung call's wait.
 */
function retryable(error: unknown, idempotent: boolean): boolean {
  if (error instanceof CloudflareApiError) {
    return error.status === 429 || (idempotent && error.status >= 500);
  }
  // fetch rejects with a TypeError when the connection fails before a response.
  return idempotent && error instanceof TypeError;
}

/**
 * The same client with `signal` on every request, alongside any signal the request has, so work
 * that takes the client (uploads, migrations, polls) stops with an operation's deadline.
 */
export function cloudflareApiWithSignal(api: CloudflareApi, signal: AbortSignal): CloudflareApi {
  const combined = (own: AbortSignal | undefined) =>
    own && own !== signal ? AbortSignal.any([own, signal]) : signal;
  return {
    baseUrl: api.baseUrl,
    request: (method, path, init) =>
      api.request(method, path, { ...init, signal: combined(init?.signal) }),
    requestEnvelope: (method, path, init) =>
      api.requestEnvelope(method, path, { ...init, signal: combined(init?.signal) }),
    requestBytes: (method, path, init) =>
      api.requestBytes(method, path, { ...init, signal: combined(init?.signal) }),
    requestText: (method, path, init) =>
      api.requestText(method, path, { ...init, signal: combined(init?.signal) }),
    requestAnswer: (method, path, init) =>
      api.requestAnswer(method, path, { ...init, signal: combined(init?.signal) }),
    requestResponse: (method, path, init) =>
      api.requestResponse(method, path, { ...init, signal: combined(init?.signal) }),
    paginate: (path, init) => api.paginate(path, { ...init, signal: combined(init?.signal) }),
  };
}

export function createCloudflareApi(init: CloudflareApiInit): CloudflareApi {
  const baseUrl = (init.baseUrl ?? CLOUDFLARE_API_BASE_URL).replace(/\/+$/, '');
  const policy = init.retry ?? DEFAULT_CLOUDFLARE_RETRY_POLICY;
  const defaultDeadlineMs = init.deadlineMs ?? CLOUDFLARE_API_DEADLINE_MS;

  function url(path: string, query: CloudflareApiQuery | undefined): URL {
    const target = new URL(`${baseUrl}${path.startsWith('/') ? path : `/${path}`}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) {
        target.searchParams.set(key, String(value));
      }
    }
    return target;
  }

  /**
   * One attempt with its own deadline. `read` consumes the response inside the deadline;
   * a stalled body is as much a hung provider as stalled headers.
   */
  async function attempt<T>(
    method: CloudflareApiMethod,
    target: URL,
    request: string,
    options: CloudflareApiRequestInit,
    read: (response: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const deadlineMs = options.deadlineMs ?? defaultDeadlineMs;
    using signal = deadline(deadlineMs, {
      parent: options.signal,
      reason: () =>
        new CloudflareApiTimeoutError(request, deadlineMs, method !== 'GET' && method !== 'HEAD'),
    });
    try {
      const headers = new Headers({
        // cf's mode without a terminal, as in the platform Worker.
        'X-CF-CLI-Mode': 'non-interactive',
        ...init.headers,
        ...(await (options.auth ?? init.auth)()),
        ...options.headers,
      });
      // Set after the caller's headers, so none replaces it. The CLI's fetch wrapper runs after
      // this and sets cf's own User-Agent and mode for the process.
      headers.set('User-Agent', CLOUDFLARE_CLI_USER_AGENT);
      // After auth, which may await a token refresh, so an abort during it sends nothing.
      signal.throwIfAborted();
      let body: BodyInit | undefined;
      if (options.json !== undefined) {
        headers.set('Content-Type', 'application/json');
        body = JSON.stringify(options.json);
      } else if (options.form) {
        body = options.form;
      } else if (options.rawBody) {
        headers.set('Content-Type', options.rawBody.contentType);
        body = options.rawBody.body;
      }
      const fetcher = init.fetch ?? globalThis.fetch;
      // Node's fetch refuses a stream body unless the request is marked half-duplex.
      const streamed = body instanceof ReadableStream ? { duplex: 'half' } : {};
      // Cloudflare's API never redirects, and fetch re-sends X-Auth-Key on a cross-origin
      // redirect, so a redirect surfaces as a failed response instead of being followed.
      // Raced against the deadline too, even when a fetch implementation ignores the signal.
      const response = await within(signal, async () =>
        fetcher(target.href, {
          method,
          headers,
          body,
          signal,
          redirect: 'manual',
          ...streamed,
        }),
      );
      const checked = (await init.inspectResponse?.(response, request, signal)) ?? response;
      const inspected = (await options.inspectResponse?.(checked, request, signal)) ?? checked;
      // Bound the body read too, even when a fetch implementation ignores the signal for it.
      return await within(signal, () => read(inspected, signal));
    } catch (error) {
      // The deadline's own timeout, not the caller's signal, is reported as a timeout.
      if (signal.aborted && !options.signal?.aborted) {
        throw signal.reason;
      }
      throw error;
    }
  }

  async function send<T>(
    method: CloudflareApiMethod,
    path: string,
    options: CloudflareApiRequestInit,
    read: (response: Response, request: string, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const target = url(path, options.query);
    const request = `${method} ${target.pathname}`;
    const idempotent = options.idempotent ?? (method === 'GET' || method === 'HEAD');
    for (let index = 1; ; index++) {
      try {
        return await attempt(method, target, request, options, (response, signal) =>
          read(response, request, signal),
        );
      } catch (error) {
        if (
          index >= policy.attempts ||
          options.rawBody?.body instanceof ReadableStream ||
          !retryable(error, idempotent)
        ) {
          throw error;
        }
        const asked = error instanceof CloudflareApiError ? error.retryAfterMs : undefined;
        if (asked !== undefined && asked > policy.maxDelayMs) {
          throw error;
        }
        await sleep(
          asked ?? Math.min(policy.baseDelayMs * 2 ** (index - 1), policy.maxDelayMs),
          options.signal,
        );
      }
    }
  }

  const api: CloudflareApi = {
    baseUrl,
    async request<T>(
      method: CloudflareApiMethod,
      path: string,
      options: CloudflareApiRequestInit = {},
    ) {
      const envelope = await api.requestEnvelope<T>(method, path, options);
      return envelope.result;
    },
    requestEnvelope<T>(
      method: CloudflareApiMethod,
      path: string,
      options: CloudflareApiRequestInit = {},
    ) {
      return send(method, path, options, (response, request, signal) =>
        readCloudflareEnvelope<T>(response, request, signal),
      );
    },
    requestBytes(
      method: CloudflareApiMethod,
      path: string,
      options: CloudflareApiRequestInit & { limit?: number } = {},
    ) {
      return send(method, path, options, async (response, request, signal) => {
        if (!response.ok) {
          throw cloudflareResponseError(
            response,
            await readText(response, { limit: Number.POSITIVE_INFINITY, signal }),
            request,
          );
        }
        // Read with the deadline's signal, which cancels the stream: in workerd a pending
        // read does not stop for the signal given to fetch.
        return readBytes(response, { limit: options.limit ?? Number.POSITIVE_INFINITY, signal });
      });
    },
    requestAnswer(
      method: CloudflareApiMethod,
      path: string,
      options: CloudflareApiRequestInit & { limit?: number } = {},
    ) {
      return send(method, path, options, async (response, _request, signal) => ({
        status: response.status,
        headers: response.headers,
        body: await readBytes(response, {
          limit: options.limit ?? Number.POSITIVE_INFINITY,
          signal,
        }),
      }));
    },
    async requestText(
      method: CloudflareApiMethod,
      path: string,
      options: CloudflareApiRequestInit & { limit?: number } = {},
    ) {
      return new TextDecoder().decode(await api.requestBytes(method, path, options));
    },
    requestResponse(
      method: CloudflareApiMethod,
      path: string,
      options: CloudflareApiRequestInit = {},
    ) {
      return send(method, path, options, async (response, request, signal) => {
        if (response.ok) {
          return response;
        }
        throw cloudflareResponseError(
          response,
          await readText(response, { limit: Number.POSITIVE_INFINITY, signal }),
          request,
        );
      });
    },
    async paginate<T>(path: string, options: CloudflarePaginationInit = {}) {
      const perPage = options.perPage ?? 100;
      const maxPages = options.maxPages ?? 50;
      const items: Array<T> = [];
      let cursor: string | undefined;
      for (let page = 1; page <= maxPages + 1; page++) {
        if (page > maxPages) {
          throw new Error(
            `Cloudflare returned more than ${maxPages} pages for GET ${new URL(`${baseUrl}${path}`).pathname}; refusing to use a partial list.`,
          );
        }
        const envelope = await api.requestEnvelope<Array<T>>('GET', path, {
          query: {
            ...options.query,
            per_page: perPage,
            ...(cursor === undefined ? { page } : { cursor }),
          },
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!Array.isArray(envelope.result)) {
          throw new Error(`Cloudflare returned a list page that is not an array for ${path}.`);
        }
        items.push(...envelope.result);
        const info: CloudflareResultInfo = envelope.result_info ?? {};
        if (typeof info.cursor === 'string' && info.cursor) {
          cursor = info.cursor;
          continue;
        }
        if (cursor !== undefined) {
          return items;
        }
        if (typeof info.total_pages === 'number') {
          if (page >= info.total_pages) {
            return items;
          }
          continue;
        }
        if (typeof info.total_count === 'number') {
          if (items.length >= info.total_count) {
            return items;
          }
          continue;
        }
        // Without totals, a short page is the last one.
        if (envelope.result.length < perPage) {
          return items;
        }
      }
      return items;
    },
  };
  return api;
}

export { readRetryAfterMs };
