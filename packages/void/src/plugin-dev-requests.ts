import { existsSync, statSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { decodeFilePath, matchLiteralPattern, VoidHeader } from '@void/edge';
import { join } from 'pathslash';
import type { Plugin, ViteDevServer } from 'vite';
import { isPathInside, realPathThroughMissing } from './path-inside.ts';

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
  hasHeaderRule: (pathname: string) => boolean;
  /** Whether middleware has a path in its `paths` that matches, other than `/**`. */
  isNamedByMiddleware: (pathname: string) => boolean;
}>;

/** The hostname and port. HTTP/2 sends `:authority` and no Host. */
const authorityOf = (headers: IncomingHttpHeaders): string =>
  String(headers[':authority'] ?? headers.host ?? '').toLowerCase();

/** What a page loads files as, in `Sec-Fetch-Dest`. The other names are for pages and for `fetch()`. */
const FILE_KINDS = new Set(
  'script style image font audio video track worker sharedworker audioworklet'.split(' '),
);

/**
 * Whether a page loads one of Vite's files at a URL that a route matches too, as `/[...slug]` matches
 * the modules of its own page. The browser names what it loads, except for `fetch()` and on plain HTTP
 * from another computer. Vite's module graph tells then: it has what the page's code imports. It
 * lacks an image that only the HTML names, and what an open page loads after a restart.
 */
function loadsViteFile(
  { method, headers }: Pick<IncomingMessage, 'method' | 'headers'>,
  { file, pathname }: { file: string; pathname: string },
  { moduleGraph }: Pick<ViteDevServer['environments']['client'], 'moduleGraph'>,
): boolean {
  const kind = headers['sec-fetch-dest'];
  if (
    (method !== 'GET' && method !== 'HEAD') ||
    headers.accept?.includes('text/html') ||
    headers[VoidHeader.Pages.name.toLowerCase()] !== undefined
  ) {
    return false;
  }
  const isNamed = typeof kind === 'string' && FILE_KINDS.has(kind);
  if (isNamed && existsSync(file) && statSync(file).isFile()) {
    return true;
  }
  return (
    (isNamed || kind === undefined || kind === 'empty') &&
    // By its URL, a file that a plugin makes up.
    (moduleGraph.getModulesByFile(file) !== undefined || moduleGraph.urlToModuleMap.has(pathname))
  );
}

/**
 * Who a request in dev is for:
 *
 * - `app`: the app;
 * - `module`: a file that Vite serves, once the app's middleware has run;
 * - `vite`: Vite, and nothing in the app has a say.
 *
 * Middleware that leaves out the build's files skips a `module`, so only Vite answers one. No page,
 * route or public file can be reached that way.
 */
export function findDevReceiver(
  root: string,
  app: DevAppPaths,
  client: Pick<ViteDevServer['environments']['client'], 'moduleGraph'>,
  request: Pick<IncomingMessage, 'url' | 'method' | 'headers'>,
): 'app' | 'module' | 'vite' {
  const target = URL.parse(`http://${authorityOf(request.headers) || 'localhost'}${request.url}`);
  if (!target) {
    return 'app';
  }
  const { pathname } = target;
  if (isViteUrl(pathname)) {
    return 'vite';
  }
  const path = decodeFilePath(pathname);
  // Vite also opens a file through a link, or in another case on macOS and Windows.
  const file = realPathThroughMissing(join(root, path));
  const isPublicSource = app.publicDir !== null && isPathInside(app.publicDir, file);
  // Servers read these paths in different ways, or never send the files.
  const isUnclear = /%2f|%5c/i.test(pathname) || /[%\\]|\/\/|\/\./.test(path);
  if (isUnclear || isPublicSource || app.isPublicFile(pathname) || app.isRedirected(target)) {
    return 'app';
  }
  const folder = /^\/([\w~-][\w.~-]*)\//.exec(path)?.[1];
  const isSource =
    SOURCE_MODULE.test(path) &&
    folder !== undefined &&
    // Void's own endpoints are below `/__void/`.
    !folder.startsWith('_') &&
    existsSync(join(root, folder));
  if (isSource && !app.isRouted(pathname)) {
    return app.hasHeaderRule(pathname) || app.isNamedByMiddleware(pathname) ? 'module' : 'vite';
  }
  return loadsViteFile(request, { file, pathname }, client) ? 'module' : 'app';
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
      handler({ config, environments, httpServer, middlewares }) {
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
        middlewares.use((request, _response, next) => {
          // The dev server answers some of Void's reserved paths itself. The app gets none of them.
          const isBrowser = fromBrowser.delete(request);
          if (isBrowser && options.isWorkerFirst() && !request.url?.startsWith('/__void/')) {
            const receiver = findDevReceiver(
              options.root,
              options.appPaths(),
              environments.client,
              request,
            );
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
          }
          next();
        });

        /** Whether this app's own hot reload client opens the socket, and not another app's. */
        const isOwnClient = (protocol: string, authority: string, url = '/'): boolean => {
          if (protocol === 'vite-hmr') {
            // Vite puts a token of this server in the client that it serves.
            const { searchParams } = new URL(url, 'http://localhost');
            if (searchParams.get('token') === config.webSocketToken) {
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
