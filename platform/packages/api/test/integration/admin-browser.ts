import { readFile } from 'node:fs/promises';
import type { BrowserContext, Page } from 'playwright';
import { app } from '../../src/index.ts';
import type { TestEnv } from './helpers.ts';

/** What the admin route saw, for assertions after the browser has moved on. */
export type AdminBrowserRoute = Readonly<{
  /** Each document redirect the API answered, as `<status> <location>`, in order. */
  redirects: Array<string>;
}>;

let assets: Promise<Readonly<{ client: Buffer; css: Buffer }>> | undefined;

function adminAssets() {
  const directory = new URL('../../dist/admin-assets/admin/', import.meta.url);
  assets ??= Promise.all([
    readFile(new URL('client.js', directory)),
    readFile(new URL('style.css', directory)),
  ]).then(([client, css]) => ({ client, css }));
  return assets;
}

/**
 * Serves the built admin dashboard to a Playwright page or context from `app.fetch`,
 * without a network server, and aborts every other origin. `env` may be a function
 * for a test that changes bindings between requests.
 *
 * Chromium follows a fulfilled redirect without routing the next request, so a form
 * post's redirect would go to a server that does not exist and land on an error page
 * a moment later. A document redirect therefore ends here: the route records it in
 * `redirects` and serves a 200 page at the URL that redirected. Wait for that URL to
 * know the submission finished. Redirects of `fetch` requests pass through for the
 * client to handle.
 *
 * `onResponse` sees each API response before the browser does; clone it to read the body.
 */
export async function routeAdminToApp(
  target: BrowserContext | Page,
  env: TestEnv | (() => TestEnv),
  options: Readonly<{
    origin?: string;
    onResponse?: (url: URL, response: Response) => Promise<void> | void;
  }> = {},
): Promise<AdminBrowserRoute> {
  const origin = options.origin ?? 'http://localhost';
  const redirects: Array<string> = [];
  await target.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      return route.abort();
    }
    if (url.pathname === '/admin/client.js' || url.pathname === '/admin/style.css') {
      const { client, css } = await adminAssets();
      const script = url.pathname.endsWith('.js');
      return route.fulfill({
        contentType: script ? 'text/javascript' : 'text/css',
        body: script ? client : css,
      });
    }
    const method = request.method();
    const response = await app.fetch(
      new Request(request.url(), {
        method,
        headers: await request.allHeaders(),
        ...(method === 'GET' || method === 'HEAD' ? {} : { body: request.postData() ?? '' }),
      }),
      typeof env === 'function' ? env() : env,
    );
    await options.onResponse?.(url, response);
    const headers = Object.fromEntries(response.headers);
    if (request.isNavigationRequest() && response.status >= 300 && response.status < 400) {
      redirects.push(`${response.status} ${headers.location}`);
      delete headers.location;
      return route.fulfill({ status: 200, headers, body: '<h1>Local redirect handoff</h1>' });
    }
    await route.fulfill({
      status: response.status,
      headers,
      body: (Buffer as BufferConstructor).from(await response.arrayBuffer()),
    });
  });
  return { redirects };
}
