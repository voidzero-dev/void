import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { sleep } from '@void/deploy-core/async';
import { discardResponse } from './discard-response.ts';
import { sanitizeTerminalLogText } from './terminal-log-text.ts';

type Json = Record<string, unknown>;

// Bounds one D1 API request. The import as a whole runs under the caller's
// operation deadline, which allows for a large file to upload and ingest.
const D1_IMPORT_REQUEST_TIMEOUT_MS = 2 * 60_000;

// The presigned upload gets the request timeout plus the time to send the file at 1 Mbit/s,
// so a stalled PUT fails, while a normal CI link sends a 25 MB file well within its 5 minutes.
const D1_IMPORT_UPLOAD_MIN_BYTES_PER_SECOND = 128 * 1024;

export function d1ImportUploadTimeoutMs(bytes: number): number {
  return (
    D1_IMPORT_REQUEST_TIMEOUT_MS + Math.ceil(bytes / D1_IMPORT_UPLOAD_MIN_BYTES_PER_SECOND) * 1000
  );
}

/** D1 reported that the import failed, so the database is back where it started. */
class D1ImportStatusError extends Error {}

/** The D1 API answered a request with a client error, so it did not act on that request. */
class D1ImportRefusedError extends Error {}

function object(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

function strings(value: unknown): Array<string> {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: Array<string> = [];
  for (const item of value) {
    const text = typeof item === 'string' ? item : object(item).message;
    if (typeof text === 'string' && text) {
      out.push(text);
    }
  }
  return out;
}

/**
 * A failed ingest reports the SQL error in `errors` (and progress in
 * `messages`) with `status: 'error'`; `error` is set only when the import
 * itself was refused. Show all of them, as wrangler does.
 */
function importFailureDetail(state: Json): string {
  const errors = strings(state.errors);
  if (typeof state.error === 'string' && state.error) {
    errors.unshift(state.error);
  }
  const lines = [...errors, ...strings(state.messages)];
  return lines.length > 0 ? sanitizeTerminalLogText(lines.join('\n')) : 'Unknown import error.';
}

function unknownOutcome(error: unknown, bookmark: string | undefined): Error {
  const message = error instanceof Error ? error.message : String(error);
  const cause = message.endsWith('.') ? message : `${message}.`;
  return new Error(
    sanitizeTerminalLogText(
      `D1 did not report whether the import finished: ${cause} ` +
        `The import may still be running on Cloudflare${bookmark ? ` (bookmark ${bookmark})` : ''}. ` +
        'Check the database before running the file again.',
    ),
    { cause: error },
  );
}

/** Upload SQL separately from process arguments and wait for D1 to finish ingesting it. */
export async function importD1SqlFile({
  api,
  path,
  file,
  pollIntervalMs = 1000,
  signal,
}: {
  /** Sends every D1 request; the caller binds it to the operation's deadline. */
  api: CloudflareApi;
  /** The database's `/import` path under the account. */
  path: string;
  file: string;
  pollIntervalMs?: number;
  /** Stops the upload and the polling, so nothing is sent once the operation's deadline passes. */
  signal?: AbortSignal;
}): Promise<void> {
  const blob = await openAsBlob(file);
  const hash = createHash('md5');
  for await (const chunk of blob.stream()) {
    hash.update(chunk);
  }
  const etag = hash.digest('hex');

  async function request(body: Json): Promise<Json> {
    let result: unknown;
    try {
      result = await api.request('POST', path, {
        json: body,
        deadlineMs: D1_IMPORT_REQUEST_TIMEOUT_MS,
      });
    } catch (error) {
      if (!(error instanceof CloudflareApiError)) {
        throw error;
      }
      const detail = error.messages
        .map((entry) => entry.message)
        .filter(Boolean)
        .join('; ');
      const message = `D1 import failed (HTTP ${error.status})${detail ? ': ' + sanitizeTerminalLogText(detail) : '.'}`;
      // A server error, or a 2xx body that is not an answer, does not prove that the request
      // was not acted on. A 4xx refusal is still a refusal when a proxy answers it with HTML.
      const refused = error.status < 500 && (error.status >= 300 || error.messages.length > 0);
      throw refused
        ? new D1ImportRefusedError(message, { cause: error })
        : new Error(message, { cause: error });
    }
    const state = object(result);
    if (state.status === 'error' || state.success === false) {
      throw new D1ImportStatusError(`D1 import failed: ${importFailureDetail(state)}`);
    }
    return state;
  }

  // When D1 already has a file with this etag, init itself starts the import, so only an
  // answer from D1 proves that nothing started.
  let initialized: Json;
  try {
    initialized = await request({ action: 'init', etag });
  } catch (error) {
    if (error instanceof D1ImportStatusError || error instanceof D1ImportRefusedError) {
      throw error;
    }
    throw unknownOutcome(error, undefined);
  }
  let state = initialized;
  if (!initialized.at_bookmark) {
    // Like wrangler, a reply without an upload URL means D1 already has the file.
    if (typeof initialized.upload_url !== 'string') {
      throw unknownOutcome(
        new Error('Cloudflare returned an invalid D1 import upload.'),
        undefined,
      );
    }
    // D1 asked for the file, so it has not started; failures until ingest are plain.
    if (typeof initialized.filename !== 'string' || !initialized.filename) {
      throw new Error('Cloudflare returned an invalid D1 import upload.');
    }
    let uploadUrl: URL;
    try {
      uploadUrl = new URL(initialized.upload_url);
    } catch {
      throw new Error('Cloudflare returned an invalid D1 import upload URL.');
    }
    const localApi = new URL(api.baseUrl);
    if (
      uploadUrl.protocol !== 'https:' &&
      !(
        uploadUrl.protocol === 'http:' &&
        localApi.protocol === 'http:' &&
        ['127.0.0.1', '[::1]', 'localhost'].includes(uploadUrl.hostname) &&
        uploadUrl.hostname === localApi.hostname
      )
    ) {
      throw new Error('Cloudflare returned an insecure D1 import upload URL.');
    }
    const uploadTimeoutMs = d1ImportUploadTimeoutMs(blob.size);
    let upload: Response;
    try {
      // The presigned URL authorizes this request; never forward the account's credentials.
      upload = await fetch(uploadUrl, {
        method: 'PUT',
        body: blob,
        redirect: 'error',
        signal: signal
          ? AbortSignal.any([AbortSignal.timeout(uploadTimeoutMs), signal])
          : AbortSignal.timeout(uploadTimeoutMs),
      });
      discardResponse(upload);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new Error(
          `D1 import upload did not finish within ${Math.round(uploadTimeoutMs / 1000)} seconds.`,
          { cause: error },
        );
      }
      throw error;
    }
    if (!upload.ok || upload.headers.get('etag')?.replaceAll('"', '') !== etag) {
      throw new Error(`D1 import upload failed verification (HTTP ${upload.status}).`);
    }
  }

  // From here D1 may be ingesting the file. Only a status that D1 reports
  // tells whether it finished; any other failure leaves the outcome unknown.
  let bookmark: string | undefined;
  try {
    if (!initialized.at_bookmark) {
      state = await request({ action: 'ingest', etag, filename: initialized.filename });
    }
    for (;;) {
      if (state.status === 'complete' && state.success === true) {
        return;
      }
      if (typeof state.at_bookmark !== 'string' || !state.at_bookmark) {
        throw new Error('Cloudflare returned an invalid D1 import status.');
      }
      bookmark = state.at_bookmark;
      await sleep(pollIntervalMs, signal);
      state = await request({ action: 'poll', current_bookmark: bookmark });
    }
  } catch (error) {
    if (error instanceof D1ImportStatusError) {
      throw error;
    }
    throw unknownOutcome(error, bookmark);
  }
}
