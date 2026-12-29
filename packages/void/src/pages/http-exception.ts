// Type only: the browser client uses this module and must not bundle Hono.
import type { HTTPException } from 'hono/http-exception';

/**
 * Whether `_error` and `_not-found` show a failure's own status and message, on the server and
 * in the browser: an `HTTPException` with an error status and no response of its own.
 */
export function isRecoverableHttpException(error: unknown): error is HTTPException {
  // Application code may use a different installed copy of Hono.
  const exception = error as HTTPException | null | undefined;
  return (
    !!exception &&
    typeof exception.getResponse === 'function' &&
    !exception.res &&
    typeof exception.status === 'number' &&
    exception.status >= 400 &&
    exception.status < 600
  );
}

/** The message error components show for a recoverable exception. */
export function httpExceptionMessage(exception: HTTPException, statusText?: string): string {
  return exception.message || (exception.status === 404 ? 'Not Found' : statusText || 'HTTP Error');
}

/**
 * The error a rejected deferred prop holds in the browser. With the status of a recoverable
 * exception, it has that exception's shape, so a page that throws it shows the same error.
 */
export function deferredPropError(message: string, status?: number): Error {
  const error = new Error(message);
  return status === undefined
    ? error
    : Object.assign(error, { status, getResponse: () => new Response(message, { status }) });
}
