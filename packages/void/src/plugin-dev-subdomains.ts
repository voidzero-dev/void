import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { Plugin } from 'vite';

/** The hostname and port. HTTP/2 sends `:authority` and no Host. */
const authorityOf = (headers: IncomingHttpHeaders): string =>
  String(headers[':authority'] ?? headers.host ?? '').toLowerCase();

/** A path that always goes to the Worker: no dev middleware answers it and no rule excludes it. */
const WORKER_PATH = '/__void/app-request';

/**
 * The subdomains, with their port, whose last page came from this app and not from an app that it
 * shows there. Outlives a restart of the dev server, which is when pages ask whether it is back.
 */
const ownPages = new Set<string>();

/**
 * With `routing.subdomains`, sends every request for a subdomain, such as `x7k2.localhost`, to the
 * Worker, as in a deploy. Without this, Vite answers its own URLs and hot reload socket first, with this
 * app's files. The rules of `run_worker_first` only know paths.
 *
 * When the Worker asks its `ASSETS` binding for a file, that request goes through the same
 * middleware, and has to reach Vite. So this only looks at requests that arrive on the HTTP server,
 * which are the browser's.
 */
export function devSubdomainsPlugin(options: {
  subdomains: boolean;
  /** False for an app that Vite answers first, except below some paths. */
  isWorkerFirst: () => boolean;
}): Plugin {
  return {
    name: 'void:dev-subdomains',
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
        middlewares.use((request, _response, next) => {
          // The dev server answers some of Void's reserved paths itself. The app gets none of them.
          if (
            fromBrowser.delete(request) &&
            options.isWorkerFirst() &&
            isSubdomain(authorityOf(request.headers)) &&
            !request.url?.startsWith('/__void/')
          ) {
            // The Cloudflare plugin compares this with its rules, then sends `originalUrl`.
            request.url = WORKER_PATH;
          }
          next();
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
