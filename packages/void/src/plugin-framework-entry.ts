import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join, resolve } from 'pathslash';
import type { Plugin } from 'vite';
import { findEnvFile } from './codegen/env-types.ts';
import { writeFileIfChanged } from './codegen/write-if-changed.ts';
import type { DatabaseDialect, NotFoundHandling } from './config.ts';
import { isViteBuildOrPreview } from './plugin-dev-config.ts';
import {
  frameworkTriggersDispatchPath,
  writeFrameworkTriggersDispatch,
} from './plugin-framework-triggers.ts';
import { detectFrameworkPackage, getFrameworkPackages } from './plugin-inference.ts';
import type { Framework } from './plugin-inference.ts';
import { compileAssetFallbackHelper } from './router/compile.ts';
import { readPackageJson } from './shared/package-json.ts';

/**
 * Resolve the server entry module for a Class A framework. We always wrap
 * the framework's own entry with a tiny shim that intercepts
 * `/__void/{scheduled,queue}` in dev so cron and queue handlers run with
 * the worker's full CF bindings. `vite build` gets a dispatch-free shim
 * (see `generateClassATriggerWrapper`). Production deploys go through
 * `cli/wrapper.ts` instead.
 */
export function getFrameworkEntry(
  framework: Framework,
  root: string,
  devTriggerToken: string,
  dialect: DatabaseDialect,
  notFound?: NotFoundHandling,
  configuredMain?: unknown,
  startPackage?: string,
): string {
  const isBuild = isViteBuildOrPreview();
  // In dev, eagerly write the dispatch file so the wrapper's dynamic
  // import resolves on the very first request (the plugin's
  // `configResolved` hook also rewrites it, but we can't rely on that
  // having run before the first request hits the worker). The build
  // wrapper does not reference it, so it is not written there.
  if (!isBuild) {
    writeFrameworkTriggersDispatch(root, devTriggerToken);
  }
  return generateClassATriggerWrapper(
    root,
    framework,
    getOriginalFrameworkEntry(framework, root, configuredMain, startPackage),
    isBuild,
    dialect,
    undefined,
    notFound,
  );
}

/**
 * The TanStack Start package whose Vite plugin the app loads. Each package's plugin registers
 * `tanstack-<ui>-start:config`, such as `tanstack-solid-start:config`.
 */
export function findTanStackStartPackage(
  plugins: ReadonlyArray<{ name: string }>,
): string | undefined {
  return getFrameworkPackages('tanstack-start').find((pkgName) => {
    const pluginName = `${pkgName.slice(1).replace('/', '-')}:config`;
    return plugins.some((plugin) => plugin.name === pluginName);
  });
}

/**
 * The server entry that a TanStack Start package exports, or `undefined` when `main` is the
 * app's own entry. `main` can name a package entry itself, with `.js` after a migration.
 * Without `main`, the entry is that of `startPackage`, the package of the loaded Vite plugin:
 * package.json can also list a package that the app no longer uses.
 */
function getTanStackServerEntry(
  root: string,
  configuredMain: unknown,
  startPackage?: string,
): string | undefined {
  if (configuredMain !== undefined) {
    return getFrameworkPackages('tanstack-start')
      .map((pkgName) => `${pkgName}/server-entry`)
      .find((entry) => configuredMain === entry || configuredMain === `${entry}.js`);
  }
  return `${startPackage ?? detectFrameworkPackage(root) ?? '@tanstack/react-start'}/server-entry`;
}

/** Whether `plugins`, as written in the Vite config, hold Solid's SSR start mode. */
export function hasSolidSsrStartMode(plugins: ReadonlyArray<unknown> | undefined): boolean {
  return (plugins ?? []).some((plugin) =>
    Array.isArray(plugin)
      ? hasSolidSsrStartMode(plugin)
      : // Only `solid({ ssr: true })` adds it, and start mode is what Void runs.
        (plugin as { name?: unknown } | null)?.name === 'solid:client-build-first',
  );
}

/** Include proxy.ts and custom page extensions; vinext selects the actual convention file. */
export function hasVinextMiddleware(root: string): boolean {
  // Convention lookup also succeeds with different casing on macOS and Windows.
  return [root, join(root, 'src')].some(
    (dir) =>
      statSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
      readdirSync(dir).some((file) => /^(?:middleware|proxy)\./i.test(file)),
  );
}

/**
 * Whether `main` names a file in the app rather than a package. A migrated TanStack config keeps
 * `main: "@tanstack/react-start/server-entry"`, and a package subpath may end in `.js`, so a
 * bare name counts as a file only when it exists in the app.
 */
function isFileEntry(root: string, main: string): boolean {
  if (main.startsWith('.') || isAbsolute(main)) {
    return true;
  }
  return statSync(resolve(root, main), { throwIfNoEntry: false })?.isFile() === true;
}

function resolveCustomWorkerEntry(framework: Framework, root: string, main: unknown): string {
  if (typeof main !== 'string' || main.trim() === '') {
    throw new Error('config: cloudflare.main must be a non-empty Worker entry path.');
  }
  if (!isFileEntry(root, main)) {
    return main;
  }
  const original = resolve(root, main);
  if (original === resolve(root, '.void', `${framework}-trigger-wrapper.ts`)) {
    throw new Error("config: cloudflare.main cannot point to Void's generated framework wrapper.");
  }
  return original;
}

/**
 * The framework's own server entry, before our trigger wrapper. `startPackage` is the result
 * of `findTanStackStartPackage()`, once the Vite config is resolved.
 */
export function getOriginalFrameworkEntry(
  framework: Framework,
  root: string,
  configuredMain?: unknown,
  startPackage?: string,
): string {
  switch (framework) {
    case 'tanstack-start':
      return (
        getTanStackServerEntry(root, configuredMain, startPackage) ??
        resolveCustomWorkerEntry(framework, root, configuredMain)
      );
    case 'react-router':
      return configuredMain === undefined
        ? generateReactRouterEntry(root)
        : resolveCustomWorkerEntry(framework, root, configuredMain);
    case 'vinext-app':
      return 'vinext/server/app-router-entry';
    case 'vinext-pages':
      return 'vinext/server/pages-router-entry';
    case 'solid-start':
      return configuredMain === undefined
        ? 'virtual:solid-ssr-handler'
        : resolveCustomWorkerEntry(framework, root, configuredMain);
  }
}

/**
 * Generate `<root>/.void/<framework>-trigger-wrapper.ts`. This file becomes
 * `workerConfig.main` so the dev miniflare/workerd evaluates *our* fetch
 * first, dispatches `/__void/{scheduled,queue}` if it matches, and otherwise
 * delegates to the framework's original entry.
 *
 * Both shapes run each request as one request (`withFrameworkRequest`), so request-scoped state
 * works and void/db keeps one PostgreSQL or MySQL client per request. D1 reads stay on the
 * primary. In D1 dev, the scope gets the imported Worker bindings.
 *
 * We emit two shapes of the wrapper depending on the Vite command:
 *
 * - Serve: dispatch is dynamically imported and gets a chance to handle
 *   `/__void/{scheduled,queue}` before falling through to the framework.
 * - Build: dispatch is omitted entirely. The wrapper just delegates fetch.
 *
 * We can't simply gate the dynamic import on `import.meta.env.DEV` and
 * trust DCE: rolldown emits chunks for dynamic imports during chunk
 * splitting, *before* constant folding removes the dead branch, so the
 * dispatch file (and its transitive user-cron/queue imports + dev token)
 * would still ship in the production bundle.
 *
 * With an `env.ts`, both shapes import it ahead of the framework entry and await `_prepareEnv`
 * on every request, so `env` from `void/env` serves the schema's values. A key that does not
 * validate fails only the requests that read it.
 */
export function generateClassATriggerWrapper(
  root: string,
  framework: Framework,
  original: string,
  isBuild: boolean,
  dialect: DatabaseDialect,
  assetsDir = 'assets',
  /**
   * Resolved `assetConfig.not_found_handling`. A Class A app deploys through
   * `runFullDeploy`, which honors `routing.notFound`, so this wrapper's
   * `serveWithAssets` has to honor it too or the asset binding's 404 page is
   * fetched and then thrown away.
   */
  notFound?: NotFoundHandling,
): string {
  const outDir = join(root, '.void');
  mkdirSync(outDir, { recursive: true });
  const wrapperPath = join(outDir, `${framework}-trigger-wrapper.ts`);
  // vinext resolves public assets after middleware itself. Retrying its 404s
  // through ASSETS would expose files deliberately hidden by middleware.
  const assetFallback = framework !== 'vinext-app' && framework !== 'vinext-pages';
  const envFile = findEnvFile(root);
  // Ahead of the dev trigger dispatch too: the cron and queue jobs it runs read the same values.
  const prepareEnv = envFile ? `    await _prepareEnv(env);\n` : '';
  const fetchBody =
    prepareEnv +
    (isBuild
      ? assetFallback
        ? `    return serveWithAssets(request, env, await original.fetch(request, env, ctx));`
        : `    return original.fetch(request, env, ctx);`
      : `    if (request.method === "POST") {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/__void/scheduled" || pathname === "/__void/queue") {
        const { handleDevTrigger } = await import(${JSON.stringify(frameworkTriggersDispatchPath(root))});
        const response = await handleDevTrigger(request, env, ctx);
        if (response) return response;
      }
    }
    return original.fetch(request, env, ctx);`);
  // env.ts first, so its schema is registered before the framework's modules evaluate. A
  // Worker whose own modules have not loaded env.ts has no schema, whatever the Vite plugin
  // loaded in its process. `void/env` by package name, so the wrapper shares the copy that the
  // app's own imports load.
  const envImports = envFile
    ? `import ${JSON.stringify(envFile)};\nimport { _prepareEnv } from "void/env";\n`
    : '';
  // Each request runs as one request, so request-scoped state works and void/db keeps one
  // PostgreSQL or MySQL client per request. D1 reads stay on the primary. In D1 dev, the Vite
  // module runner can resolve the runtime's dynamic Workers import after fetch starts, so the
  // wrapper passes the Workers env itself, through Void's own copy of the env module.
  const d1Dev = dialect === 'sqlite' && !isBuild;
  const envModule = d1Dev
    ? JSON.stringify(fileURLToPath(import.meta.resolve('#self/_env')))
    : '"void/_env"';
  const scopeImports =
    (d1Dev ? 'import { env as workerEnv } from "cloudflare:workers";\n' : '') +
    `import { withFrameworkRequest } from ${envModule};\n`;
  const fetchMethod = `  fetch(request, env, ctx) {
    return withFrameworkRequest(${d1Dev ? 'workerEnv' : 'env'}, async () => {
${fetchBody.replaceAll(/^/gm, '  ')}
    }, ctx);
  },`;
  const body = `// @ts-nocheck — Auto-generated by Void ${isBuild ? 'for vite build' : 'in dev'}. Do NOT edit.
${envImports}import original from ${JSON.stringify(original)};
export * from ${JSON.stringify(original)};
${scopeImports}
export default {
  ...original,
${fetchMethod}
};
${isBuild && assetFallback ? `${compileAssetFallbackHelper(assetsDir, false, notFound)}\n` : ''}`;
  writeFileIfChanged(wrapperPath, body);
  return wrapperPath;
}

const REACT_ROUTER_NODE_DEFAULT = /\/dist\/config\/defaults\/entry\.server\.node\.tsx$/;

const reactRouterEdgeEntry = `import { createElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import { ServerRouter } from "react-router";
import { isbot } from "isbot";

export const streamTimeout = 5_000;

export default async function handleRequest(request, status, headers, context) {
  if (request.method === "HEAD") {
    return new Response(null, { status, headers });
  }

  let shellRendered = false;
  const body = await renderToReadableStream(
    createElement(ServerRouter, { context, url: request.url }),
    {
      // React outlines finished boundaries once the flushed HTML passes this size and reveals
      // them with $RC after a paint plus ~300ms. Keep them inline so only boundaries that are
      // still pending when the shell flushes stream later.
      progressiveChunkSize: Number.POSITIVE_INFINITY,
      signal: AbortSignal.timeout(streamTimeout + 1000),
      onError(error) {
        status = 500;
        if (shellRendered) console.error(error);
      },
    },
  );
  shellRendered = true;

  if (context.isSpaMode || isbot(request.headers.get("user-agent"))) {
    await body.allReady;
  }
  headers.set("Content-Type", "text/html");
  return new Response(body, { status, headers });
}
`;

export function reactRouterEdgeEntryPlugin(): Plugin {
  return {
    name: 'void:react-router-edge-entry',
    enforce: 'pre',
    load: {
      filter: { id: REACT_ROUTER_NODE_DEFAULT },
      handler(id) {
        if (!this.environment.config.resolve.conditions.includes('workerd')) {
          return;
        }
        // React Router selects this module after checking its configured app directory.
        const packageRoot = id.replace(REACT_ROUTER_NODE_DEFAULT, '');
        if (readPackageJson(packageRoot)?.name === '@react-router/dev') {
          return reactRouterEdgeEntry;
        }
      },
    },
  };
}

/** Generate a worker entry for React Router v7 projects. */
function generateReactRouterEntry(root: string): string {
  const outDir = join(root, '.void');
  mkdirSync(outDir, { recursive: true });
  const entryPath = join(outDir, 'react-router-entry.ts');
  writeFileIfChanged(
    entryPath,
    `// Auto-generated by Void — React Router v7 worker entry
import { createRequestHandler } from "react-router";

const requestHandler = createRequestHandler(
  // @ts-expect-error virtual module resolved by @react-router/dev at build time
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

export default {
  async fetch(request: Request): Promise<Response> {
    return requestHandler(request);
  },
};
`,
  );
  return entryPath;
}
