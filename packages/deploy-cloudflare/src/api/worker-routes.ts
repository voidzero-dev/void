import { apiPath } from './client.ts';
import { CloudflareApiError } from './errors.ts';

/**
 * Checks that a token may create and delete Workers routes in a zone, which needs Workers Routes:
 * Edit. Reading the routes only proves Read. So this deletes a route whose random ID doesn't
 * exist: Cloudflare returns 404 with an error code when the token may delete routes, and 403 when it
 * may not.
 *
 * `deleteRoute` sends the DELETE request, so the CLI and the platform API can use their own client.
 * Throws its error for any other response, because that doesn't show that the token may delete routes.
 */
export async function assertWorkerRoutesWritable(
  deleteRoute: (path: string) => Promise<object | null | undefined>,
  zoneId: string,
): Promise<void> {
  const missingRoute = crypto.randomUUID().replaceAll('-', '');
  try {
    await deleteRoute(apiPath`/zones/${zoneId}/workers/routes/${missingRoute}`);
  } catch (error) {
    if (error instanceof CloudflareApiError && error.status === 404 && error.codes.length > 0) {
      return;
    }
    throw error;
  }
}
