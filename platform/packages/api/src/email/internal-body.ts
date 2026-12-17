import { isRecord } from '@void/deploy-core';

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
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) {
    throw new EmailInternalBodyError(413, 'The request body is too large.');
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = request.body?.getReader();
  if (!reader) {
    throw new EmailInternalBodyError(400, 'The request body is not a JSON object.');
  }
  const chunks: Array<Uint8Array> = [];
  let size = 0,
    timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 5000);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) {
        throw new EmailInternalBodyError(408, 'The request body timed out.');
      }
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new EmailInternalBodyError(413, 'The request body is too large.');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (timedOut) {
      throw new EmailInternalBodyError(408, 'The request body timed out.');
    }
    throw error;
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new EmailInternalBodyError(400, 'The request body is not a JSON object.');
  }
  if (!isRecord(body)) {
    throw new EmailInternalBodyError(400, 'The request body is not a JSON object.');
  }
  return body;
}
