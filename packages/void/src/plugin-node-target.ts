import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mime from 'mime';
import { dirname, isAbsolute, join, relative, resolve } from 'pathslash';
import { isFileServingAllowed } from 'vite';
import type { Plugin } from 'vite';
import { findVoidDependentPackages } from './installed-packages.ts';
import { readProjectPaths } from './project-paths.ts';

/** Imports that require CF bindings and are not available in Node.js mode. */
export const CF_ONLY_IMPORTS: Array<string> = [
  'void/db',
  'void/kv',
  'void/auth',
  'void/storage',
  'void/ai',
  'void/sandbox',
  'void/env',
];

const CF_ONLY_REGEX = new RegExp(
  `^(${CF_ONLY_IMPORTS.map((s) => s.replace('/', String.raw`\/`)).join('|')})$`,
);

type NodeTarget = 'node' | 'bun' | 'deno';

/**
 * Bridge Node.js HTTP to Web API and serve via a Hono app.
 * Used by both dev server and preview server middleware.
 */
function honoMiddleware(
  getApp: () => Promise<{ fetch: (req: Request) => Promise<Response> } | null>,
  isViteFile?: (request: Request) => Promise<boolean>,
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

      // Preserve rendered not-found pages and Pages navigation payloads. Unhandled
      // requests still fall through so Vite can serve assets and dev resources.
      if (
        response.status === 404 &&
        ((await isViteFile?.(request)) ||
          (!response.headers.get('content-type')?.includes('text/html') &&
            !response.headers.has('X-VoidPages')))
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
  options: { trailingSlash?: boolean } = {},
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
      return {
        code: code.replaceAll(
          'import.meta.voidClientDirectory',
          `new URL(${JSON.stringify(`${clientPath}/`)}, import.meta.url)`,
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
        noExternal: [
          'void',
          /^@void\//,
          // Keep the renderer bundled even when npm hoists these to the app root.
          'takumi-js',
          '@takumi-rs/wasm',
          '@takumi-rs/helpers',
          ...findVoidDependentPackages(root),
        ],
      };
      if (command !== 'build') {
        return { ssr };
      }

      const voidDir = join(root, '.void');
      const ssrBuildOptions = {
        outDir: 'dist/ssr',
        emitAssets: true,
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
      await builder.build(builder.environments.ssr);
      if (builder.environments.client) {
        await builder.build(builder.environments.client);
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
              default: {
                fetch(request: Request, env: { ASSETS: typeof assets }): Promise<Response>;
              };
            };
            return { fetch: (request: Request) => mod.default.fetch(request, { ASSETS: assets }) };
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
        ),
      );
    },

    configurePreviewServer(server) {
      // Import the built app module (not index.js which starts a server).
      const entryPath = join(process.cwd(), 'dist', 'ssr', 'app.js');
      let appPromise: Promise<{ fetch: (req: Request) => Promise<Response> } | null> | null = null;

      server.middlewares.use(
        honoMiddleware(() => {
          if (!appPromise) {
            const entryUrl = pathToFileURL(entryPath).href;
            appPromise = import(/* @vite-ignore */ entryUrl).then(
              (m: { default: { fetch: (req: Request) => Promise<Response> } }) => m.default,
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

  // Keep Takumi's renderer portable: bundle its WASM bindings, not its native addon or the
  // package-relative filesystem loader. Resolve only Void's copy; an app can use its own Takumi.
  const backendId = '\0void:image-wasm-backend';
  let wasmReference: string | undefined;
  const imageRendererPlugin: Plugin = {
    name: 'void:node-target-image-renderer',
    enforce: 'pre',
    resolveId: {
      filter: { id: /^(?:#backend|takumi-js(?:\/.*)?)$/ },
      async handler(id, importer) {
        const takumiDir = dirname(fileURLToPath(import.meta.resolve('takumi-js')));
        if (id !== '#backend') {
          const resolved = await this.resolve(id, importer, { skipSelf: true });
          if (id === 'takumi-js/wasm' && resolved?.id.startsWith(`${takumiDir}/`)) {
            return backendId;
          }
          // noExternal lets this hook see hoisted Takumi too, but only Void's version should
          // be bundled. Leave an app's different version and its native dependencies intact.
          if (
            this.environment.config.command === 'build' &&
            resolved &&
            !resolved.id.startsWith(`${takumiDir}/`)
          ) {
            return { id, external: true };
          }
          return resolved;
        }
        if (importer && dirname(importer) === takumiDir) {
          return backendId;
        }
      },
    },
    load: {
      filter: { id: /^\0void:image-wasm-backend$/ },
      async handler() {
        const { default: wasmUrl } = await import('takumi-js/wasm-url');
        const bindings = fileURLToPath(import.meta.resolve('takumi-js/wasm/no-init'));
        this.addWatchFile(fileURLToPath(wasmUrl));
        let source = `new URL(${JSON.stringify(wasmUrl.href)})`;
        if (this.environment.config.command === 'build') {
          wasmReference = this.emitFile({
            type: 'asset',
            name: 'takumi.wasm',
            source: await readFile(wasmUrl),
          });
          source = `import.meta.ROLLUP_FILE_URL_${wasmReference}`;
        }
        return `import { readFile } from 'node:fs/promises';
import { init, Renderer, setGlyphCacheMaxBytes } from ${JSON.stringify(bindings)};
export { init, Renderer, setGlyphCacheMaxBytes };
export default async function initialize() {
  await init({ module_or_path: await readFile(${source}) });
}
export async function loadBackend() {
  await initialize();
  return { Renderer, setGlyphCacheMaxBytes };
}`;
      },
    },
    resolveFileUrl({ referenceId, relativePath }) {
      if (referenceId === wasmReference) {
        return `new URL(${JSON.stringify(relativePath)}, import.meta.url)`;
      }
    },
  };

  return [guardPlugin, cloudflareModulesPlugin, imageRendererPlugin];
}
