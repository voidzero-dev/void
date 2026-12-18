import { isRecord } from '@void/deploy-core';
import { BodyTooLarge, deadline, readBytes } from '@void/deploy-core/async';

const INTERNAL_BODY_DEADLINE_MS = 5000;

const INTERNAL_BODY_ERROR_CODES = {
  400: 'invalid_request',
  408: 'request_timeout',
  413: 'request_too_large',
} as const;

export class EmailInternalBodyError extends Error {
  readonly code: (typeof INTERNAL_BODY_ERROR_CODES)[400 | 408 | 413];

  constructor(
    readonly status: 400 | 408 | 413,
    message: string,
  ) {
    super(message);
    this.code = INTERNAL_BODY_ERROR_CODES[status];
  }
}

/** Read an internal JSON request within a strict byte and time budget. */
export async function readBoundedInternalJson(
  request: Request,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  let bytes: Uint8Array;
  try {
    using signal = deadline(INTERNAL_BODY_DEADLINE_MS, {
      reason: () => new EmailInternalBodyError(408, 'The request body timed out.'),
    });
    bytes = await readBytes(request, { limit: maxBytes, signal });
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      throw new EmailInternalBodyError(413, 'The request body is too large.');
    }
    throw error;
  }
  let body: unknown;
  try {
    // A missing body reads as empty, which is not JSON.
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new EmailInternalBodyError(400, 'The request body is not a JSON object.');
  }
  if (!isRecord(body)) {
    throw new EmailInternalBodyError(400, 'The request body is not a JSON object.');
  }
  return body;
}
