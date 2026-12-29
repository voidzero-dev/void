import { apiPath } from './client.ts';
import type { CloudflareApiQuery } from './client.ts';
import type { CloudflareEnvelope } from './envelope.ts';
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

/**
 * Every Workers route of a zone. Cloudflare's documentation has no pages for this list, so the first
 * request doesn't ask for one. If the response says that there are more pages, this reads them too:
 * a missing route would look like one that somebody deleted.
 *
 * `readPage` sends the GET request, so the CLI and the platform API can use their own client.
 */
export async function listZoneWorkerRoutes<Route>(
  readPage: (
    path: string,
    query: CloudflareApiQuery,
  ) => Promise<CloudflareEnvelope<ReadonlyArray<Route>>>,
  zoneId: string,
): Promise<Array<Route>> {
  const path = apiPath`/zones/${zoneId}/workers/routes`;
  const routes: Array<Route> = [];
  let query: CloudflareApiQuery | undefined = {};
  for (let page = 1; query; page += 1) {
    const { result, result_info: info }: CloudflareEnvelope<ReadonlyArray<Route>> = await readPage(
      path,
      query,
    );
    routes.push(...result);
    if (info?.cursor) {
      query = { cursor: info.cursor };
    } else {
      query = page < (info?.total_pages ?? 1) ? { page: page + 1 } : undefined;
    }
  }
  return routes;
}
