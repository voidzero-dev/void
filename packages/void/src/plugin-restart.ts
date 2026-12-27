import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import type { TLSSocket } from 'node:tls';
import { isDeepStrictEqual } from 'node:util';
import { relative } from 'pathslash';
import { normalizePath } from 'vite';
import type { Plugin } from 'vite';
import { Buffer } from './cli/node-buffer.ts';
import { findEnvFileForPaths } from './codegen/env-types.ts';
import {
  forgetLoadedVoidConfigs,
  hasVoidConfig,
  loadedVoidConfigFiles,
  loadVoidConfig,
  readInput,
  readVoidConfigFiles,
  readVoidConfigInputs,
} from './config-loader.ts';
import { PAGE_FALLBACK_ATTRIBUTE } from './pages/page-fallback/index.ts';
import { safeJsonStringify } from './pages/protocol.ts';
import { isPathInside } from './path-inside.ts';
import { readProjectPaths } from './project-paths.ts';
import { onProjectChange } from './project/index.ts';
import { readModuleExports } from './shared/module-exports.ts';

/** What `env.ts` can export its schema as. */
const ENV_SCHEMA_EXPORTS = new Set(['default', 'env']);

const BINDING_HINT_VIRTUAL = 'virtual:void/binding-hint';
const BINDING_HINT_RESOLVED = '\0' + BINDING_HINT_VIRTUAL;
const FILE_CHANGE_EVENT = 'void:file-change';

const RESTARTING_HTML_HEAD = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Restarting</title>
  <style>
    body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#1a1a2e;color:#e0def4;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
    .tag{color:#c4a7e7;font-weight:700}
    @keyframes d{0%,80%{opacity:0}40%{opacity:1}}
    .dots span{opacity:0;animation:d 1.4s infinite}
    .dots span:nth-child(2){animation-delay:.2s}
    .dots span:nth-child(3){animation-delay:.4s}
  </style>
</head>
<body>
  <div><span class="tag">[void]</span> Restarting dev server<span class="dots"><span>.</span><span>.</span><span>.</span></span></div>
  <script>
    var target=`;

const RESTARTING_HTML_MIDDLE = `;
    var token=`;

const RESTARTING_HTML_TAIL = `;
    fetch("/__void/restart",{method:"POST",headers:{"x-void-restart":token}}).catch(function(){});
    setTimeout(function p(){
      fetch("/__void/ping").then(function(r){
        if(r.ok)location.href=target;
        else setTimeout(p,150);
      }).catch(function(){setTimeout(p,150)});
    },300);
  </script>
</body>
</html>`;

// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Returns `value` when it is a path on the dev server's own origin, else `/`.
 * The restarting page navigates to it, so a scheme (`javascript:`) or a
 * protocol-relative form (`//host`, `/\host`) must never get through.
 */
export function sanitizeReturnPath(value: string | null | undefined): string {
  if (!value || value[0] !== '/' || value[1] === '/' || value[1] === '\\') {
    return '/';
  }
  if (CONTROL_CHARS.test(value)) {
    return '/';
  }
  const base = 'http://void.invalid';
  try {
    if (new URL(value, base).origin !== base) {
      return '/';
    }
  } catch {
    return '/';
  }
  return value;
}

/** Header the restarting page sends the per-server restart token in. */
const RESTART_TOKEN_HEADER = 'x-void-restart';

/**
 * `token` is the `t` query value the toast navigated with. The page sends it
 * back with its POST; `/__void/restart` checks it, not this page.
 */
export function renderRestartingPage(
  returnPath: string | null | undefined,
  token: string | null | undefined,
): string {
  return (
    RESTARTING_HTML_HEAD +
    safeJsonStringify(sanitizeReturnPath(returnPath)) +
    RESTARTING_HTML_MIDDLE +
    safeJsonStringify(token ?? '') +
    RESTARTING_HTML_TAIL
  );
}

/** Whether `presented` is this server's restart token, compared in constant time. */
export function isRestartTokenValid(
  presented: string | Array<string> | undefined,
  expected: string,
): boolean {
  if (typeof presented !== 'string' || expected.length === 0) {
    return false;
  }
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/**
 * Whether a browser sent `req` from the dev server's own origin. Any page the
 * developer visits can POST to localhost, so cross-site callers are refused.
 * `Sec-Fetch-Site` is set by the browser and cannot be forged by a page;
 * `Origin` is the fallback for browsers that do not send it. Clients that send
 * neither (curl, scripts) are not browsers acting for another site.
 */
function isSameOriginRequest(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined) {
    return site === 'same-origin';
  }
  const origin = req.headers.origin;
  if (origin === undefined) {
    return true;
  }
  const host = req.headers.host;
  if (!host) {
    return false;
  }
  const scheme = (req.socket as TLSSocket | undefined)?.encrypted ? 'https' : 'http';
  return origin === `${scheme}://${host}`;
}

/** Whether a browser navigated here from the dev origin itself or from the address bar. */
function isSameOriginNavigation(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'same-origin' || site === 'none';
}

/**
 * The toast is the only in-app way to reach `/__void/restarting`, so it is
 * the only place that knows the restart token. Vite's default CORS middleware
 * lets only localhost origins read this module, the same exposure as the HMR
 * token in `/@vite/client`. Void apps turn that middleware off by default.
 */
const clientModule = (token: string): string => `if (import.meta.hot) {
  const token = ${JSON.stringify(token)};
  // The Pages fallback screen replaced the framework root, so updates have nothing to
  // patch. Reload on the next saved file to render the page again. Vite sends nothing when a
  // module that never loaded is fixed, so Void also forwards every module change.
  const reloadTerminalError = () => {
    if (document.querySelector("[${PAGE_FALLBACK_ATTRIBUTE}]")) location.reload();
  };
  import.meta.hot.on("vite:beforeUpdate", reloadTerminalError);
  import.meta.hot.on("${FILE_CHANGE_EVENT}", reloadTerminalError);
  import.meta.hot.on("void:new-binding", (d) => {
    if (document.getElementById("void-binding-hint")) return;
    const e = document.createElement("div");
    e.id = "void-binding-hint";
    e.style.cssText = "position:fixed;top:16px;right:16px;z-index:99999;padding:12px 16px;background:rgba(26,26,46,0.95);color:#e0def4;font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;border-radius:8px;border:1px solid rgba(255,255,255,0.08);box-shadow:0 8px 32px rgba(0,0,0,0.4);backdrop-filter:blur(8px);cursor:pointer;max-width:300px;transform:translateX(calc(100% + 16px));transition:transform .3s ease";
    e.innerHTML = "<strong style=\\"color:#c4a7e7\\">[void]</strong> " + d.message + " Click to restart.";
    e.onclick = () => { location.href = "/__void/restarting?return=" + encodeURIComponent(location.pathname + location.search) + "&t=" + encodeURIComponent(token); };
    document.body.appendChild(e);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      e.style.transform = "translateX(0)";
    }));
  });
}`;

/**
 * Restart the dev server when the Void config or a local file it imports has new content, or when
 * `env.ts` is created or deleted. Vite's own `configFileDependencies` would restart on every
 * write, including the compatibility date Void adds to the config as the server starts.
 */
export function configRestartPlugin(root: string): Plugin {
  let loaded = new Map<string, string | undefined>();
  return {
    name: 'void:config-restart',
    apply: 'serve',
    config() {
      // Not at creation: Astro keeps this plugin when its dev server restarts.
      loadVoidConfig(root);
      loaded = loadedVoidConfigFiles(root);
    },
    configureServer(server) {
      const paths = readProjectPaths(root);
      const envFiles = new Set(paths.envFileCandidates.map((file) => normalizePath(file)));
      const startedEnvFile = findEnvFileForPaths(root, paths);
      let started: Map<string, string | undefined> | undefined;
      let restartFailed = false;
      const { watcher } = server;
      // Adding files under the Vite root can stop Vite from seeing new files next to them.
      const watchExternal = (files: Map<string, string | undefined>) => {
        watcher.add([...files.keys()].filter((file) => !isPathInside(server.config.root, file)));
      };
      watchExternal(loaded);
      const restart = async (path: string) => {
        server.config.logger.info(`${relative(root, path)} changed, restarting server...`, {
          clear: true,
          timestamp: true,
        });
        await server.restart();
        // A failed restart leaves this watcher alive. The broken config may import new files.
        if (watcher.listenerCount('unlink') > 0) {
          restartFailed = true;
          started = readVoidConfigInputs(root).files;
          watchExternal(started);
        }
      };
      onProjectChange(server, async ({ path, event }) => {
        if (envFiles.has(path)) {
          const envFile = findEnvFileForPaths(root, paths);
          // An editor can create the file empty.
          const ready =
            !envFile ||
            readModuleExports(envFile).exports.some(({ name }) => ENV_SCHEMA_EXPORTS.has(name));
          if (ready && (restartFailed || envFile !== startedEnvFile)) {
            await restart(path);
            return;
          }
        }
        // Vite restarts itself for a file that vite.config.ts imports too, unless HMR is off.
        const watchedByVite =
          server.config.server.hmr !== false && server.config.configFileDependencies.includes(path);
        // A missing import can only resolve once the file appears.
        if (restartFailed && event === 'add') {
          started = readVoidConfigInputs(root).files;
        }
        if (!started?.has(path) || watchedByVite) {
          return;
        }
        if (!hasVoidConfig(root)) {
          // An editor can delete the config before it writes the new one, which has its own event.
          await delay(300);
          // A closed server's watcher has no listeners.
          if (hasVoidConfig(root) || watcher.listenerCount('unlink') === 0) {
            return;
          }
        }
        const current = new Map([...started.keys()].map((file) => [file, readInput(file)]));
        if (!restartFailed && isDeepStrictEqual(current, started)) {
          return;
        }
        started = current;
        await restart(path);
      });
      return () => {
        // Void can have added the compatibility date to the config since it was loaded.
        started = new Map([...loaded, ...readVoidConfigFiles(root)]);
      };
    },
  };
}

/**
 * Vite plugin that provides controlled dev-server restart via the browser.
 *
 * Serves three endpoints:
 * - `/__void/restarting` — standalone loading page (no Vite HMR client);
 *                          same-origin navigation only
 * - `/__void/restart`    — same-origin POST carrying this server's restart
 *                          token triggers `server.restart()` after a short delay
 * - `/__void/ping`       — health check; returns 503 on the old server instance
 *                          (after restart is triggered) and 200 on the new one
 *
 * Also injects a virtual module (`virtual:void/binding-hint`) that listens for
 * `void:new-binding` HMR events and shows a toast with a click-to-restart action,
 * and reloads a Pages terminal error screen when a module changes.
 */
export function restartPlugin(): Plugin {
  // Browsers omit Fetch Metadata for plain-HTTP non-localhost origins
  // (`void dev --host` on a LAN IP), so the navigation check alone lets any
  // page open `/__void/restarting`, whose POST then carries our own Origin.
  // The token proves the navigation came from the toast. Each server instance
  // (including the one `server.restart()` creates) gets a fresh one.
  let restartToken = '';
  return {
    name: 'void:restart',
    apply: 'serve',

    resolveId: {
      filter: { id: /^virtual:void\/binding-hint$/ },
      handler() {
        return BINDING_HINT_RESOLVED;
      },
    },

    load: {
      // Vite virtual module null-byte prefix
      filter: { id: /^\0virtual:void\/binding-hint$/ },
      handler() {
        return clientModule(restartToken);
      },
    },

    // Runs after Vite invalidates the changed file, so a reload gets the new code. Only
    // module files count: other writes (a local database, say) must not reload a failing page.
    hotUpdate({ modules }) {
      if (this.environment.name === 'client' && modules.length > 0) {
        this.environment.hot.send({ type: 'custom', event: FILE_CHANGE_EVENT });
      }
    },

    configureServer(server) {
      // Vite sets up the new server, loading the config, before it closes the old one, so the
      // loaded config is dropped as the restart starts. Every restart goes through this method,
      // including the one Vite runs when an env file changes.
      const restart = server.restart.bind(server);
      server.restart = (forceOptimize) => {
        forgetLoadedVoidConfigs();
        return restart(forceOptimize);
      };
      const close = server.close.bind(server);
      server.close = () => {
        forgetLoadedVoidConfigs();
        return close();
      };

      let restartPending = false;
      // This instance checks its own token; `load` serves the latest one.
      const token = randomBytes(16).toString('base64url');
      restartToken = token;

      server.middlewares.use('/__void/ping', (_req, res) => {
        res.writeHead(restartPending ? 503 : 200);
        res.end();
      });

      server.middlewares.use('/__void/restart', (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end();
          return;
        }
        if (
          !isSameOriginRequest(req) ||
          !isRestartTokenValid(req.headers[RESTART_TOKEN_HEADER], token)
        ) {
          res.writeHead(403);
          res.end();
          return;
        }
        restartPending = true;
        res.writeHead(200);
        res.end();
        setTimeout(() => server.restart(), 50);
      });

      server.middlewares.use('/__void/restarting', (req, res) => {
        if (!isSameOriginNavigation(req)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('Restart the dev server from its own page.');
          return;
        }
        let returnPath: string | null = null;
        let presented: string | null = null;
        try {
          const params = new URL(req.url ?? '/', 'http://void.invalid').searchParams;
          returnPath = params.get('return');
          presented = params.get('t');
        } catch {
          // A request url that does not parse returns to `/` without restarting.
        }
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(renderRestartingPage(returnPath, presented));
      });
    },
  };
}
