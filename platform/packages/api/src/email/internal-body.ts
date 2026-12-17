import { isRecord } from '@void/deploy-core';
import { BodyTooLarge, deadline, readBytes } from '@void/deploy-core/async';

const INTERNAL_BODY_DEADLINE_MS = 5000;

export class EmailInternalBodyError extends Error {
  constructor(
    readonly status: 400 | 408 | 413,
    message: string,
  ) {
    super(message);
  }
}

/** Read an internal JSON request within a strict byte and time budget. */
export async function readBoundedInternalJson(
  request: Request,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  let bytes: Uint8Array;
  try {
    bytes = await readBytes(request, {
      limit: maxBytes,
      signal: deadline(INTERNAL_BODY_DEADLINE_MS, {
        reason: () => new EmailInternalBodyError(408, 'body timed out'),
      }),
    });
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      throw new EmailInternalBodyError(413, 'body too large');
    }
    throw error;
  }
  let body: unknown;
  try {
    // A missing body reads as empty, which is not JSON.
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new EmailInternalBodyError(400, 'invalid body');
  }
  if (!isRecord(body)) {
    throw new EmailInternalBodyError(400, 'invalid body');
  }
  return body;
}
