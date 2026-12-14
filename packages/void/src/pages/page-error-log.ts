import { logger } from '../runtime/log/index.ts';
import { requestPageErrorId } from './page-error.ts';
import type { PageError } from './types.ts';

/** One structured line per server failure, carrying the id the error page shows. */
export function logPageError(
  request: Request,
  status: number,
  error: unknown,
  message = 'page request failed',
): void {
  logger.error(message, {
    id: requestPageErrorId(request),
    origin: 'server' satisfies PageError['origin'],
    status,
    path: new URL(request.url).pathname,
    error,
  });
}
