import { existsSync, statSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { decodeFilePath, matchLiteralPattern, VoidHeader } from '@void/edge';
import { extname, join } from 'pathslash';
import type { Plugin, ViteDevServer } from 'vite';
import { isPathInside, realPathThroughMissing } from './path-inside.ts';
import { findViteModule } from './plugin-dev-config.ts';
import { isPageResource } from './runtime/routing/page-resource.ts';

/** URLs that only Vite answers. The Cloudflare plugin takes them as `run_worker_first` rules. */
const VITE_URLS: ReadonlyArray<string> = [
  '/@vite/*',
  '/@id/*',
  '/@fs/*',
  '/@react-refresh',
  '/@solid-refresh',
  '/@svelte/*',
  '/node_modules/*',
  '/__uno.css',
];
export const isViteUrl = (pathname: string): boolean =>
  VITE_URLS.some((pattern) => matchLiteralPattern(pattern, pathname));

// Extensions of the source modules the browser imports in dev. `.js`, `.css`, `.json` and `.md` are
// left out: an app can answer those as real URLs.
const SOURCE_EXTENSIONS = ['ts', 'tsx', 'jsx', 'vue', 'svelte'];
const SOURCE_MODULE = new RegExp(String.raw`\.(?:${SOURCE_EXTENSIONS.join('|')})$`);

/** `run_worker_first` in dev. `devRequestsPlugin` sends the app's own URLs of this kind to the Worker. */
export const DEV_WORKER_RULES: ReadonlyArray<string> = [
  ...VITE_URLS.map((url) => `!${url}`),
  ...SOURCE_EXTENSIONS.map((extension) => `!/*.${extension}`),
  '/**',
];

/** Whether `DEV_WORKER_RULES` keep a URL from the Worker. */
function isExcludedUrl(url = '/'): boolean {
  const path = url.replace(/[?#].*$/s, '');
  return isViteUrl(path) || SOURCE_MODULE.test(path);
}

/** What the app has at a path, from the files that are there now. */
export type DevAppPaths = Readonly<{
  /** The real path of Vite's `publicDir`. */
  publicDir: string | null;
  /** Whether a public file answers, or redirects to its own URL. */
  isPublicFile: (pathname: string) => boolean;
  /** Whether a redirect or a rewrite that comes before files applies. A rule can name a hostname. */
  isRedirected: (url: URL) => boolean;
  /** Whether a route, a page or a fallback matches. */
  isRouted: (pathname: string) => boolean;
  /** Whether a route that answers GET matches. A page can answer the GET of any other. */
  isRoute: (pathname: string) => boolean;
  hasHeaderRule: (pathname: string) => boolean;
  /** Whether middleware has a path in its `paths` that matches, other than `/**`. */
  isNamedByMiddleware: (pathname: string) => boolean;
}>;

/** The hostname and port. HTTP/2 sends `:authority` and no Host. */
const authorityOf = (headers: IncomingHttpHeaders): string =>
  String(headers[':authority'] ?? headers.host ?? '').toLowerCase();

/** Where a browser says what it loads on plain HTTP too. A request that doesn't is from another program. */
const LOCAL_HOST = /^(?:(?:.+\.)?localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * Whether Vite answers a URL that a route or a page matches too, as `/[...slug]` matches the modules of
 * its own page:
 *
 * 1. An `import` of a file on disk is Vite's.
 * 2. Otherwise a route answers what it matches.
 * 3. A page only answers a request for a page. Any other file is Vite's, also one that a plugin makes up.
 *
 * Nothing here may depend on what Vite has loaded before, or the same request gets different answers.
 */
async function isForVite(
  { method = 'GET', headers }: Pick<IncomingMessage, 'method' | 'headers'>,
  target: URL,
  file: string,
  app: DevAppPaths,
  server: ViteDevServer,
): Promise<boolean> {
  const kind = headers['sec-fetch-dest'];
  const isFile = existsSync(file) && statSync(file).isFile();
  const isImport =
    /work(?:er|let)$/.test(String(kind)) ||
    (kind === 'script' && headers['sec-fetch-mode'] === 'cors');
  if (isFile && isImport) {
    return true;
  }
  const asked = new Headers();
  if (!LOCAL_HOST.test(target.hostname)) {
    // There may be no `Referer` either: `secureHeaders()` turns it off.
    asked.set('sec-fetch-dest', 'empty');
  }
  for (const name of ['accept', 'referer', 'sec-fetch-dest', VoidHeader.Pages.name.toLowerCase()]) {
    const value = headers[name];
    if (typeof value === 'string') {
      asked.set(name, value);
    }
  }
  if (!isPageResource(new Request(target, { method, headers: asked }))) {
    return false;
  }
  if (app.isRoute(target.pathname)) {
    // On plain HTTP the browser doesn't say what it loads. Such a file is one that pages import.
    return isFile && kind === undefined && SOURCE_MODULE.test(file);
  }
  if (isFile) {
    return true;
  }
  const id = await findViteModule(server, target.pathname + target.search);
  // For `/releases/1.2` Vite also finds `releases/1.2.json`. A file on disk whose extension differs from
  // the URL's isn't at that URL.
  const found = id?.replace(/\?.*$/s, '');
  return found !== undefined && (extname(found) === extname(file) || !existsSync(found));
}

/**
 * Who a request in dev is for:
 *
 * - `app`: the app;
 * - `module`: a file that Vite serves, once the app's middleware has run;
 * - `vite`: Vite, and nothing in the app has a say.
 *
 * Middleware that leaves out the build's files skips a `module`, so only Vite answers one. A URL that
 * can lead to a public file is never one, because Vite would send that file.
 */
export async function findDevReceiver(
  root: string,
  app: DevAppPaths,
  server: ViteDevServer,
  request: Pick<IncomingMessage, 'url' | 'method' | 'headers'>,
): Promise<'app' | 'module' | 'vite'> {
  const authority = authorityOf(request.headers) || 'localhost';
  const target = URL.parse(`http://${authority}${request.url}`);
  // In `Host: localhost/src/main.ts?` a program can send the path of another file.
  if (!target || /[/?#\\@]/.test(authority)) {
    return 'app';
  }
  const { pathname } = target;
  if (isViteUrl(pathname)) {
    return 'vite';
  }
  const path = decodeFilePath(pathname);
  // Vite also opens a file through a link, or in another case on macOS and Windows.
  const file = realPathThroughMissing(join(root, path));
  // Servers read these paths in different ways, or never send the files. The parsed URL has no `..`.
  const sent = (request.url ?? '/').replace(/[?#].*$/s, '');
  const isUnclear = /%2f|%5c/i.test(sent) || /[%\\]|\/\/|\/\./.test(decodeFilePath(sent));
  const isPublic =
    app.isPublicFile(pathname) ||
    (app.publicDir !== null &&
      // Vite also sends one in another case on macOS and Windows, or that `.assetsignore` leaves out.
      (isPathInside(app.publicDir, file) || existsSync(join(app.publicDir, path))));
  if (isUnclear || isPublic || app.isRedirected(target)) {
    return 'app';
  }
  const folder = /^\/([\w~-][\w.~-]*)\//.exec(path)?.[1];
  const isSource =
    SOURCE_MODULE.test(path) && folder !== undefined && existsSync(join(root, folder));
  if (isSource && !app.isRouted(pathname)) {
    return app.hasHeaderRule(pathname) || app.isNamedByMiddleware(pathname) ? 'module' : 'vite';
  }
  return (await isForVite(request, target, file, app, server)) ? 'module' : 'app';
}

/** A path that always goes to the Worker: no dev middleware answers it and no rule excludes it. */
const WORKER_PATH = '/__void/app-request';

/**
 * The subdomains, with their port, whose last page came from this app and not from an app that it
 * shows there. Outlives a restart of the dev server, which is when pages ask whether it is back.
 */
const ownPages = new Set<string>();

/**
 * Sends each request in dev to the app's Worker or to Vite, and tells the Worker which ones are for
 * Vite's modules. The rules of `run_worker_first` can't: a folder such as `src/` can hold modules
 * whose URLs look like those of the app's routes and public files.
 *
 * With `routing.subdomains`, the Worker gets every request for a subdomain, such as `x7k2.localhost`,
 * as in a deploy. Without this, Vite answers requests for its own URLs and hot reload socket first,
 * with this app's files.
 *
 * When the Worker asks its `ASSETS` binding for a file, that request goes through the same
 * middleware, and has to reach Vite. So this only looks at requests that arrive on the HTTP server,
 * which are the browser's.
 */
export function devRequestsPlugin(options: {
  root: string;
  subdomains: boolean;
  /** False for an app that Vite answers first, except below some paths. */
  isWorkerFirst: () => boolean;
  /** Tells the Worker that a header comes from this dev server. */
  token: string | undefined;
  appPaths: () => DevAppPaths;
}): Plugin {
  return {
    name: 'void:dev-requests',
    apply: 'serve',
    configureServer: {
      // Ahead of the Cloudflare plugin's middleware and of any that answers a path itself.
      order: 'pre',
      handler(server) {
        const { config, httpServer, middlewares } = server;
        const { host } = config.server;
        const appHosts = new Set(['localhost', ...(typeof host === 'string' ? [host] : [])]);
        const isSubdomain = (authority: string): boolean => {
          if (!options.subdomains) {
            return false;
          }
          const name = authority.replace(/:\d+$/, '');
          return !appHosts.has(name) && appHosts.has(name.slice(name.indexOf('.') + 1));
        };

        const fromBrowser = new WeakSet<IncomingMessage>();
        httpServer?.prependListener('request', (request: IncomingMessage) => {
          fromBrowser.add(request);
        });
        const send = async (request: IncomingMessage): Promise<void> => {
          const receiver = await findDevReceiver(options.root, options.appPaths(), server, request);
          const isExcluded = isExcludedUrl(request.url);
          const goesToWorker =
            isSubdomain(authorityOf(request.headers)) || (receiver !== 'vite' && isExcluded);
          // Not for Vite: a proxy in the Vite config sends all headers to another server.
          if (receiver !== 'app' && (goesToWorker || !isExcluded)) {
            request.headers[VoidHeader.DevModuleAuth.name.toLowerCase()] = options.token;
          }
          if (goesToWorker) {
            // The Cloudflare plugin compares this with its rules, then sends `originalUrl`.
            request.url = WORKER_PATH;
          }
        };
        middlewares.use((request, _response, next) => {
          // The dev server answers some of Void's reserved paths itself. The app gets none of them.
          const isBrowser = fromBrowser.delete(request);
          if (isBrowser && options.isWorkerFirst() && !request.url?.startsWith('/__void/')) {
            send(request).then(() => next(), next);
          } else {
            next();
          }
        });

        /** Whether this app's own hot reload client opens the socket, and not another app's. */
        const isOwnClient = (protocol: string, authority: string, url = '/'): boolean => {
          if (protocol === 'vite-hmr') {
            // Vite puts a token of this server in the client that it serves.
            const token = URL.parse(url, 'http://localhost')?.searchParams.get('token');
            if (token === config.webSocketToken) {
              ownPages.add(authority);
            } else {
              ownPages.delete(authority);
            }
          }
          // A page that lost its server asks with `vite-ping`, which has no token.
          return ownPages.has(authority);
        };
        httpServer?.prependListener('upgrade', ({ headers, url }: IncomingMessage) => {
          const protocol = headers['sec-websocket-protocol'];
          const authority = authorityOf(headers);
          if (
            protocol?.startsWith('vite') &&
            isSubdomain(authority) &&
            !isOwnClient(protocol, authority, url)
          ) {
            // Vite answers these sockets, and the Cloudflare plugin leaves them to it. Both compare
            // the protocol while this event runs, so a leading space hides it from them. The Worker
            // gets the protocol as the browser sent it.
            headers['sec-websocket-protocol'] = ` ${protocol}`;
            process.nextTick(() => {
              headers['sec-websocket-protocol'] = protocol;
            });
          }
        });
      },
    },
  };
}
