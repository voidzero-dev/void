import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import mime from 'mime';
import { dirname, isAbsolute, join, relative, resolve } from 'pathslash';
import { isFileServingAllowed } from 'vite';
import type { Plugin } from 'vite';
import { findVoidDependentPackages } from './installed-packages.ts';
import { PRECOMPRESSED_ASSET_DIR, precompressAssets } from './precompress-assets.ts';
import { readProjectPaths } from './project-paths.ts';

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

type NodeTarget = 'node' | 'bun' | 'deno';
type HonoApp = {
  fetch: (request: Request) => Promise<Response>;
  __voidIsDirectoryDenial?: (request: Request) => boolean;
  /** Missing in an app that an older Void built. */
  __voidIsAnsweredNotFound?: (request: Request) => boolean;
};

/**
 * Bridge Node.js HTTP to Web API and serve via a Hono app.
 * Used by both dev server and preview server middleware.
 */
function honoMiddleware(
  getApp: () => Promise<HonoApp | null>,
  isViteFile?: (request: Request) => Promise<boolean>,
  isPublicFile?: (request: Request) => Promise<boolean>,
) {
  return async (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
    try {
      // Let Vite handle its own internal requests (HMR, modules, etc.)
      if (
        !req.url ||
        req.url.startsWith('/@') ||
        req.url.startsWith('/__') ||
        req.url.startsWith('/node_modules/')
      ) {
        next();
        return;
      }

      const app = await getApp();
      if (!app?.fetch) {
        next();
        return;
      }

      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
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

      // Preserve rendered not-found pages, Pages navigation payloads and an app's own 404.
      // Unhandled requests still fall through so Vite can serve assets and dev resources, and so
      // do its files where a catch-all route answers 404.
      if (
        response.status === 404 &&
        !app.__voidIsDirectoryDenial?.(request) &&
        ((await isViteFile?.(request)) ||
          (!response.headers.get('content-type')?.includes('text/html') &&
            !response.headers.has('X-VoidPages') &&
            (!app.__voidIsAnsweredNotFound?.(request) || (await isPublicFile?.(request)))))
      ) {
        next();
        return;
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
        if (options.precompress && process.env.VOID_DEPLOY_BUILD !== '1') {
          await precompressAssets(
            resolve(client.config.root, client.config.build.outDir, 'assets'),
            resolve(ssr.config.root, ssr.config.build.outDir, PRECOMPRESSED_ASSET_DIR),
          );
        }
      }
    },

    configureServer(server) {
      // The Pages fallback needs the same public-file lookup as production before
      // deciding whether a URL belongs to a dynamic page.
      const assets = {
        async fetch(request: Request): Promise<Response> {
          try {
            const root = server.config.publicDir;
            if (!root) {
              return new Response(null, { status: 404 });
            }
            const pathname = new URL(request.url).pathname;
            let file = resolve(root, '.' + decodeURIComponent(pathname));
            const rel = relative(root, file);
            if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
              return new Response(null, { status: 404 });
            }
            let entry = await stat(file);
            if (pathname.endsWith('/') && !entry.isDirectory()) {
              return new Response(null, { status: 404 });
            }
            if (entry.isDirectory()) {
              file = join(file, 'index.html');
              entry = await stat(file);
            }
            if (!entry.isFile() || !isFileServingAllowed(server.config, file)) {
              return new Response(null, { status: 404 });
            }
            return new Response(
              request.method === 'HEAD' ? null : new Uint8Array(await readFile(file)),
              {
                headers: { 'Content-Type': mime.getType(file) ?? 'application/octet-stream' },
              },
            );
          } catch {
            return new Response(null, { status: 404 });
          }
        },
      };
      // Middleware runs BEFORE Vite's built-in middleware so API routes
      // and SSR pages are handled before Vite's SPA fallback sends a 404.
      // The honoMiddleware helper skips /@, /__, and /node_modules/ paths
      // so Vite's HMR and module serving still work normally.
      server.middlewares.use(
        honoMiddleware(
          async () => {
            const mod = (await server.ssrLoadModule('virtual:void-routes')) as {
              __voidServeNode(request: Request, env: { ASSETS: typeof assets }): Promise<Response>;
              __voidIsDirectoryDenial?: HonoApp['__voidIsDirectoryDenial'];
              __voidIsAnsweredNotFound?: HonoApp['__voidIsAnsweredNotFound'];
            };
            return {
              // Nothing stands in front of the dev server, so it enters the runtime as the built
              // Node server and Workers do (record 0103).
              fetch: (request: Request) => mod.__voidServeNode(request, { ASSETS: assets }),
              __voidIsDirectoryDenial: mod.__voidIsDirectoryDenial,
              __voidIsAnsweredNotFound: mod.__voidIsAnsweredNotFound,
            };
          },
          async (request) => {
            try {
              const pathname = decodeURIComponent(new URL(request.url).pathname);
              const file = resolve(server.config.root, '.' + pathname);
              return isFileServingAllowed(server.config, file) && (await stat(file)).isFile();
            } catch {
              return false;
            }
          },
          async (request) =>
            (request.method === 'GET' || request.method === 'HEAD') &&
            (await assets.fetch(request)).ok,
        ),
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
                __voidIsAnsweredNotFound?: HonoApp['__voidIsAnsweredNotFound'];
              }) => ({
                fetch: (request) => m.default.fetch(request),
                __voidIsDirectoryDenial: m.__voidIsDirectoryDenial,
                __voidIsAnsweredNotFound: m.__voidIsAnsweredNotFound,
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
