import { isRecord } from '@void/deploy-core';
import { BodyTooLarge, deadline, readBytes } from '@void/deploy-core/async';
import type { ProxyBody } from './types.ts';

const REQUEST_BODY_IDLE_MS = 5000;
/** For a request whose token is in its body, so it isn't checked yet. */
const UNVERIFIED_REQUEST_BODY_DEADLINE_MS = 5000;
/** For a request whose token is checked. 8 MiB then needs about 1.1 Mbit/s of upload. */
export const VERIFIED_REQUEST_BODY_DEADLINE_MS = 60_000;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

const DEFAULT_JSON_BODY_MAX_BYTES = 1024 * 1024;
const LARGE_JSON_BODY_MAX_BYTES = 8 * 1024 * 1024;

export class RequestBodyError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 408 | 413,
  ) {
    super(message);
    this.name = 'RequestBodyError';
  }
}

function requestBodyTimeout(): RequestBodyError {
  return new RequestBodyError('request body timeout', 408);
}

/** File and binary payload routes need more room than control operations. */
export function requestBodyMaxBytes(path: string): number {
  switch (path) {
    case '/ai/run':
    case '/ai/provider':
    case '/ai/toMarkdown':
    case '/ai/toMarkdown-files':
    case '/kv/put':
    case '/r2/put':
    case '/r2/put-conditional':
      return LARGE_JSON_BODY_MAX_BYTES;
    default:
      return DEFAULT_JSON_BODY_MAX_BYTES;
  }
}

/** The size of the files that fit into a request as base64, for a route that takes only files. */
export function requestFilesMaxBytes(path: string): number | undefined {
  return path === '/ai/toMarkdown-files' ? (requestBodyMaxBytes(path) / 4) * 3 : undefined;
}

/**
 * Bound public request bodies before JSON parsing or authentication. A body may take
 * `deadlineMs` in all, and stops earlier when nothing arrives for five seconds.
 */
export async function readRequestJson(
  request: Request,
  maxBytes: number,
  deadlineMs: number = UNVERIFIED_REQUEST_BODY_DEADLINE_MS,
): Promise<ProxyBody> {
  const declaredLength = request.headers.get('content-length');
  if (
    declaredLength !== null &&
    /^\d+$/.test(declaredLength) &&
    Number(declaredLength) > maxBytes
  ) {
    void request.body?.cancel().catch(() => {});
    throw new RequestBodyError('request body too large', 413);
  }
  if (
    request.headers.has('content-encoding') ||
    !request.body ||
    (declaredLength !== null && !/^\d+$/.test(declaredLength))
  ) {
    void request.body?.cancel().catch(() => {});
    throw new RequestBodyError('invalid request body', 400);
  }
  const expectedLength = declaredLength === null ? null : Number(declaredLength);
  using signal = deadline(deadlineMs, { reason: requestBodyTimeout });
  let bytes: Uint8Array;
  try {
    bytes = await readBytes(request.body, {
      limit: maxBytes,
      signal,
      idle: { ms: REQUEST_BODY_IDLE_MS, reason: requestBodyTimeout },
    });
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      throw new RequestBodyError('request body too large', 413);
    }
    throw error;
  }
  if (bytes.byteLength === 0 || (expectedLength !== null && bytes.byteLength !== expectedLength)) {
    throw new RequestBodyError('invalid request body length', 400);
  }
  const body: unknown = JSON.parse(decoder.decode(bytes));
  if (!isRecord(body)) {
    throw new RequestBodyError('invalid JSON body', 400);
  }
  return body;
}
