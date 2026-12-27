import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { Plugin } from 'vite';

/** A path that no dev middleware answers and no rule keeps from the Worker. */
const WORKER_PATH = '/__void/subdomain';

/**
 * With `routing.subdomains`, sends every request for a name one level below the app's own to the
 * Worker in dev, as a deploy does. Vite's own URLs, source modules and WebSockets with Vite's
 * protocol are otherwise answered before the Worker, with this app's files.
 *
 * What the Worker then asks its `ASSETS` binding for comes back through the same middleware, with
 * the same host. Only requests that arrive on the HTTP server are the browser's.
 */
export function devSubdomainsPlugin(): Plugin {
  return {
    name: 'void:dev-subdomains',
    apply: 'serve',
    configureServer: {
      // Ahead of the Cloudflare plugin's middleware and of any that answers a path itself.
      order: 'pre',
      handler({ config, httpServer, middlewares }) {
        const { host } = config.server;
        const ownNames = new Set(['localhost', ...(typeof host === 'string' ? [host] : [])]);
        const isBelowApp = (headers: IncomingHttpHeaders): boolean => {
          // HTTP/2 sends `:authority` and no Host.
          const authority = headers[':authority'] ?? headers.host ?? '';
          const name = String(authority).replace(/:\d+$/, '').toLowerCase();
          return !ownNames.has(name) && ownNames.has(name.slice(name.indexOf('.') + 1));
        };

        const fromBrowser = new WeakSet<IncomingMessage>();
        httpServer?.prependListener('request', (request: IncomingMessage) => {
          if (isBelowApp(request.headers)) {
            fromBrowser.add(request);
          }
        });
        middlewares.use((request, _response, next) => {
          if (fromBrowser.delete(request)) {
            // The Cloudflare plugin compares this with its rules, then sends `originalUrl`.
            request.url = WORKER_PATH;
          }
          next();
        });

        httpServer?.prependListener('upgrade', ({ headers }: IncomingMessage) => {
          const protocol = headers['sec-websocket-protocol'];
          if (protocol?.startsWith('vite') && isBelowApp(headers)) {
            // Vite takes these sockets and the Cloudflare plugin leaves them to it. Both look at the
            // text as this event runs. A space in front, which means nothing in a header, hides it
            // from them, and the Worker still gets the protocol as the browser sent it.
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
