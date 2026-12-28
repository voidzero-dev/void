import { apiPath } from './client.ts';
import { isDefinitiveCloudflareRefusal } from './errors.ts';

/**
 * Checks that a token may create and delete Workers routes in a zone, which needs Workers Routes:
 * Edit. Reading the routes only proves Read. So this deletes a route whose random ID doesn't
 * exist: Cloudflare returns 404 when the token may delete routes, and 403 when it may not.
 *
 * `deleteRoute` sends the DELETE request, so the CLI and the platform API can use their own client.
 * Throws its error when the permission is missing, or when Cloudflare didn't process the request.
 */
export async function assertWorkerRoutesWritable(
  deleteRoute: (path: string) => Promise<object | null | undefined>,
  zoneId: string,
): Promise<void> {
  const missingRoute = crypto.randomUUID().replaceAll('-', '');
  try {
    await deleteRoute(apiPath`/zones/${zoneId}/workers/routes/${missingRoute}`);
  } catch (error) {
    if (!isDefinitiveCloudflareRefusal(error) || error.status === 401 || error.status === 403) {
      throw error;
    }
  }
}
