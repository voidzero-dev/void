import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { decodeFilePath, matchLiteralPattern, replaceNotFound } from '@void/edge';
import { dirname, join, relative, resolve } from 'pathslash';
import { isFileServingAllowed } from 'vite';
import type { Plugin } from 'vite';
import { findVoidDependentPackages } from './installed-packages.ts';
import type { RoutingPluginApi } from './plugin-routing.ts';
import { DEV_ASSET_ROUTING_EXCLUSIONS } from './plugin-worker-environment.ts';
import { PRECOMPRESSED_ASSET_DIR, precompressAssets } from './precompress-assets.ts';
import { readProjectPaths } from './project-paths.ts';
import type { AssetBinding } from './runtime/env/bindings.ts';
import type { AppFileList, AppFiles } from './runtime/routing/files.ts';
import { createNodeAssets } from './runtime/routing/node-files.ts';
import {
  FILE_IN_VITE,
  isPageResource,
  requestsMissingPage,
} from './runtime/routing/page-resource.ts';

/** Imports that require CF bindings and are not available in Node.js mode. */
const CF_ONLY_IMPORTS: Array<string> = [
  'void/db',
  'void/kv',
  'void/auth',
  'void/storage',
  'void/ai',
  'void/sandbox',
  'void/flags',
  'void/env',
];

const CF_ONLY_REGEX = new RegExp(
  `^(${CF_ONLY_IMPORTS.map((s) => s.replace('/', String.raw`\/`)).join('|')})$`,
);

/** What Vite answers itself on both dev servers. Other paths that start with `/@` are the app's. */
const VITE_PATHS = DEV_ASSET_ROUTING_EXCLUSIONS.map((rule) => rule.slice(1));

type NodeTarget = 'node' | 'bun' | 'deno';
type HonoApp = {
  fetch: (request: Request) => Promise<Response>;
  __voidIsDirectoryDenial?: (request: Request) => boolean;
  /** Whether no route or page answered a request, so its 404 isn't one that the app chose. */
  isMissingPath?: (request: Request) => boolean;
  /** Whether a path is in the build's folder, where no page answers a missing file. */
  isBuildFile?: (pathname: string) => boolean;
};

/**
 * Bridge Node.js HTTP to Web API and serve via a Hono app.
 * Used by both dev server and preview server middleware.
 */
function honoMiddleware(
  getApp: () => Promise<HonoApp | null>,
  isOnDisk?: (request: Request) => Promise<boolean>,
) {
  return async (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
    try {
      // Let Vite handle its own internal requests (HMR, modules, etc.)
      // A proxy sends the whole URL. Not `new URL(req.url, base)`, which reads `//path` as a host.
      const url = new URL(
        /^https?:\/\//i.test(req.url ?? '')
          ? (req.url ?? '')
          : `http://${req.headers.host || 'localhost'}${req.url}`,
      );
      const path = url.pathname;
      if (
        path.startsWith('/__') ||
        VITE_PATHS.some((pattern) => matchLiteralPattern(pattern, path))
      ) {
        next();
        return;
      }

      const app = await getApp();
      if (!app?.fetch) {
        next();
        return;
      }

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value) {
          headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        }
      }

      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const init: RequestInit & { duplex?: 'half' } = {
        method: req.method,
        headers,
        // oxlint-disable-next-line quality/no-chained-type-assertions -- Node fetch accepts async iterable request streams in duplex mode.
        body: hasBody ? (req as unknown as BodyInit) : undefined,
        duplex: hasBody ? 'half' : undefined,
      };
      const request = new Request(url.toString(), init);

      const response = await app.fetch(request);

      // Preserve rendered not-found pages and Pages navigation payloads. In dev, unhandled
      // requests still fall through so Vite can serve assets and dev resources.
      if (isOnDisk && response.status === 404 && !app.__voidIsDirectoryDenial?.(request)) {
        const isFile = response.statusText === FILE_IN_VITE || (await isOnDisk(request));
        const rendered =
          response.headers.get('content-type')?.includes('text/html') ||
          response.headers.has('X-VoidPages');
        if (isFile || (!rendered && app.isMissingPath?.(request))) {
          if (!isFile) {
            // Vite decides from `Accept` who gets an SPA's shell.
            const asksForPage =
              requestsMissingPage(request, false) && !app.isBuildFile?.(url.pathname);
            req.headers.accept = asksForPage ? 'text/html' : 'application/octet-stream';
            if (asksForPage) {
              res.setHeaders(replaceNotFound(response, new Response(), 200).headers);
            }
          }
          next();
          return;
        }
      }

      res.statusCode = response.status;
      response.headers.forEach((value: string, key: string) => {
        res.setHeader(key, value);
      });
      // Headers yields each Set-Cookie separately and setHeader keeps only the
      // last one, so send them all together.
      res.setHeader('set-cookie', response.headers.getSetCookie());

      if (response.body) {
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          res.write(value);
        }
        res.end();
      } else {
        res.end();
      }
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Vite plugin for non-Cloudflare deploy targets (Node.js, Bun, Deno).
 *
 * Replaces `@cloudflare/vite-plugin` in the plugin composition. Provides:
 * 1. Binding guard — compile-time errors for CF-only void/* imports
 * 2. Dev server — Vite SSR middleware to run Hono in Node.js
 * 3. Preview server — serves from the built SSR entry
 * 4. Build — dual-environment build (client + SSR) for pages apps,
 *    single SSR build for API-only apps
 */
export function nodeTargetPlugin(
  target: NodeTarget,
  options: {
    trailingSlash?: boolean;
    /** Write compressed client asset variants in the server output. */
    precompress: boolean;
  },
): Array<Plugin> {
  const unavailable = (id: string, root: string, importer: string | undefined) => {
    // The import can come from an installed package, so name the file.
    const source = importer ? ` Imported by ${relative(root, importer)}.` : '';
    return new Error(
      `target: '${id}' is not available with target '${target}'. ` +
        `CF bindings require target: "cloudflare".${source}`,
    );
  };

  const guardPlugin: Plugin = {
    name: 'void:node-target',
    enforce: 'pre',

    resolveId: {
      filter: { id: CF_ONLY_REGEX },
      handler(id, importer) {
        throw unavailable(id, this.environment.config.root, importer);
      },
    },

    renderChunk(code, chunk) {
      if (!code.includes('import.meta.voidClientDirectory')) {
        return null;
      }
      // app.js may re-export a shared module under assets/. Compute from the
      // actual emitted chunk rather than the source entry or process cwd.
      const clientPath = relative(dirname(chunk.fileName), '../client');
      const precompressedPath = relative(dirname(chunk.fileName), PRECOMPRESSED_ASSET_DIR);
      return {
        code: code
          .replaceAll(
            'import.meta.voidClientDirectory',
            `new URL(${JSON.stringify(`${clientPath}/`)}, import.meta.url)`,
          )
          .replaceAll(
            'import.meta.voidPrecompressedDirectory',
            `new URL(${JSON.stringify(`${precompressedPath}/`)}, import.meta.url)`,
          ),
        map: null,
      };
    },

    config(_, { command }) {
      const root = process.cwd();
      // Vite's SSR graph leaves a bare import that resolves into node_modules to Node before
      // any plugin sees it. An installed void would then skip the guard above, and in a build
      // the app's `void/handler` would load beside the copy that the generated routes bundle,
      // so its ValidationError is not the class the routes check. Inline void, its adapters
      // and installed packages that import void in the dev server, Vitest and the build alike,
      // as with a workspace link.
      const ssr = {
        noExternal: ['void', /^@void\//, ...findVoidDependentPackages(root)],
      };
      if (command !== 'build') {
        return { ssr };
      }

      const voidDir = join(root, '.void');
      const ssrBuildOptions = {
        outDir: 'dist/ssr',
        rollupOptions: {
          input: {
            app: join(voidDir, 'app.ts'),
            index: join(voidDir, 'index.ts'),
          },
          external: [/^node:/, '@hono/node-server', '@hono/node-server/serve-static'],
        },
      };

      // Pages apps need dual builds: client (React hydration) + SSR (server entry).
      // API-only apps need a single SSR build.
      if (existsSync(readProjectPaths(root).pagesDir)) {
        return {
          ssr,
          build: { outDir: 'dist/client' },
          environments: {
            ssr: { build: ssrBuildOptions },
          },
          // Opt into Vite's multi-environment builder (without this,
          // Vite uses the legacy single-environment builder).
          builder: {},
        };
      }

      return {
        ssr,
        build: {
          ssr: true,
          ...ssrBuildOptions,
        },
      };
    },

    // Orchestrate the builds. Vite runs this hook with either builder. API-only apps use
    // the legacy single-environment builder, which creates only the `ssr` environment.
    async buildApp(builder) {
      // SSR must build first so that dist/ssr/app.js exists when the
      // prerender plugin runs in the client environment's closeBundle hook.
      const ssr = builder.environments.ssr;
      await builder.build(ssr);
      const client = builder.environments.client;
      if (client) {
        await builder.build(client);
        const clientDir = resolve(client.config.root, client.config.build.outDir);
        const serverDir = resolve(ssr.config.root, ssr.config.build.outDir);
        (
          client.config.plugins.find(({ name }) => name === 'void:routing') as
            | Plugin<RoutingPluginApi>
            | undefined
        )?.api?.finalizeFileList(clientDir, [serverDir]);
        if (options.precompress && process.env.VOID_DEPLOY_BUILD !== '1') {
          await precompressAssets(
            join(clientDir, 'assets'),
            join(serverDir, PRECOMPRESSED_ASSET_DIR),
          );
        }
      }
    },

    configureServer(server) {
      const isOnDisk = async (request: Request) => {
        try {
          const file = resolve(
            server.config.root,
            '.' + decodeURIComponent(new URL(request.url).pathname),
          );
          return isFileServingAllowed(server.config, file) && (await stat(file)).isFile();
        } catch {
          return false;
        }
      };
      const { publicDir } = server.config;
      const publicUrl = publicDir ? pathToFileURL(`${publicDir}/`) : null;
      // The app asks this binding for files, as it asks `dist/client` in production.
      const assetsFor = (publicFiles: AssetBinding): AssetBinding => ({
        async fetch(request) {
          const { pathname, search, searchParams } = new URL(request.url);
          const inVite = new Response(null, { status: 404, statusText: FILE_IN_VITE });
          if (!isPageResource(request)) {
            return publicFiles.fetch(request);
          }
          // Vite adds `?import` to a file that a module imports, and answers with a module.
          if (searchParams.get('import') === '') {
            return inVite;
          }
          const file = await publicFiles.fetch(request);
          if (file.status !== 404) {
            return file;
          }
          // A plugin can make up a file that isn't on disk. As Vite does, ask without the timestamp
          // of a hot update.
          const id =
            decodeFilePath(pathname) + search.replace(/\bt=\d{13}&?/, '').replace(/[?&]$/, '');
          const { pluginContainer } = server.environments.client;
          return (await isOnDisk(request)) || (await pluginContainer.resolveId(id)) ? inVite : file;
        },
      });
      // Middleware runs BEFORE Vite's built-in middleware so API routes
      // and SSR pages are handled before Vite's SPA fallback sends a 404.
      // The honoMiddleware helper skips /@, /__, and /node_modules/ paths
      // so Vite's HMR and module serving still work normally.
      server.middlewares.use(
        honoMiddleware(async () => {
          const mod = (await server.ssrLoadModule('virtual:void-routes')) as {
            __voidFileList: AppFileList;
            __voidFiles: AppFiles;
            __voidServeNode(request: Request, env: { ASSETS: AssetBinding }): Promise<Response>;
            __voidIsDirectoryDenial?: HonoApp['__voidIsDirectoryDenial'];
            __voidIsMissingPath: HonoApp['isMissingPath'];
          };
          const assets = assetsFor(createNodeAssets(publicUrl, mod.__voidFileList));
          return {
            // Nothing stands in front of the dev server, so it enters the runtime as the built
            // Node server and Workers do (record 0103).
            fetch: (request: Request) => mod.__voidServeNode(request, { ASSETS: assets }),
            __voidIsDirectoryDenial: mod.__voidIsDirectoryDenial,
            isMissingPath: mod.__voidIsMissingPath,
            isBuildFile: mod.__voidFiles.isBuildFile,
          };
        }, isOnDisk),
      );
    },

    configurePreviewServer(server) {
      // Import the built app module (not index.js which starts a server).
      const entryPath = join(process.cwd(), 'dist', 'ssr', 'app.js');
      let appPromise: Promise<HonoApp | null> | null = null;

      server.middlewares.use(
        honoMiddleware(() => {
          if (!appPromise) {
            const entryUrl = pathToFileURL(entryPath).href;
            appPromise = import(/* @vite-ignore */ entryUrl).then(
              (m: {
                default: HonoApp;
                __voidIsDirectoryDenial?: HonoApp['__voidIsDirectoryDenial'];
              }) => ({
                fetch: (request) => m.default.fetch(request),
                __voidIsDirectoryDenial: m.__voidIsDirectoryDenial,
              }),
              () => null,
            );
          }
          return appPromise;
        }),
      );
    },
  };

  // The build bundles void, whose runtime loads `cloudflare:` modules with import() only when it
  // runs in workerd. Keep those external. Node cannot load a static one, so fail the build.
  const cloudflareModulesPlugin: Plugin = {
    name: 'void:node-target-cloudflare-modules',
    apply: 'build',
    enforce: 'pre',
    resolveId: {
      filter: { id: /^cloudflare:/ },
      handler(id, importer, options) {
        if (options.kind === 'dynamic-import') {
          return { id, external: true };
        }
        throw unavailable(id, this.environment.config.root, importer);
      },
    },
  };

  return [guardPlugin, cloudflareModulesPlugin];
}
