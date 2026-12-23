import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
  realpath,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { toSlash } from 'pathslash';
import { createServer, normalizePath } from 'vite';
import type { Plugin, ResolvedConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { bundleEntry } from '../../src/cli/wrapper.ts';
import {
  findTanStackStartPackage,
  generateClassATriggerWrapper,
  getOriginalFrameworkEntry,
  hasVinextMiddleware,
} from '../../src/plugin-framework-entry.ts';
import { frameworkTriggersDispatchPath } from '../../src/plugin-framework-triggers.ts';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const roots: Array<string> = [];
const workerEnvImports = `import { env as workerEnv } from "cloudflare:workers";
import { withFrameworkRequest } from ${JSON.stringify(fileURLToPath(import.meta.resolve('void/_env')))};
`;

// Node needs a file URL for the Windows paths emitted in generated imports.
const WINDOWS_PATH_HOOK = String.raw`import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
registerHooks({
  resolve(specifier, context, nextResolve) {
    const windowsPath = /^[A-Za-z]:[\\/]/.test(specifier);
    return nextResolve(windowsPath ? pathToFileURL(specifier).href : specifier, context);
  },
});
`;

async function createTanStackRoot(
  voidConfig?: Record<string, unknown>,
  ...startPackages: Array<string>
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-class-a-wrapper-'));
  roots.push(root);
  const names = startPackages.length > 0 ? startPackages : ['@tanstack/react-start'];
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      type: 'module',
      dependencies: Object.fromEntries(names.map((name) => [name, '^1.168.19'])),
    }),
  );
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' }, ...voidConfig }),
  );
  return root;
}

async function linkVoidPackage(root: string): Promise<void> {
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(
    join(import.meta.dirname, '..', '..'),
    join(root, 'node_modules', 'void'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

function callConfigResolved(plugin: Plugin, config: Partial<ResolvedConfig>) {
  const hook = plugin.configResolved;
  const fn = typeof hook === 'function' ? hook : hook?.handler;
  if (typeof fn !== 'function') {
    throw new Error('configResolved not callable');
  }
  // A resolved Vite config always lists its plugins.
  (fn as (options: typeof config) => void)({ plugins: [], ...config });
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.unstubAllEnvs();
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

describe('Class A framework custom entry', () => {
  it.each([
    'middleware.ts',
    'src/middleware.js',
    'proxy.ts',
    'src/proxy.custom.ts',
    'Middleware.ts',
    'src/Proxy.ts',
  ])('detects vinext convention file %s without importing application code', async (file) => {
    const root = await createTanStackRoot();
    expect(hasVinextMiddleware(root)).toBe(false);
    await mkdir(join(root, file, '..'), { recursive: true });
    await writeFile(join(root, file), 'throw new Error("must not execute during config");');
    expect(hasVinextMiddleware(root)).toBe(true);
  });

  it.each(['serve', 'build'] as const)(
    'preserves a custom TanStack Worker entry and named exports during %s',
    async (command) => {
      const root = await createTanStackRoot({ cloudflare: { main: './server.mjs' } });
      await writeFile(
        join(root, 'server.mjs'),
        'export class Counter {}\n' +
          'export const marker = "custom entry";\n' +
          'export default { fetch() { return new Response(marker); }, scheduled() { return "scheduled"; } };\n',
      );
      const workers = join(root, 'workers.mjs');
      await writeFile(workers, 'export const env = {};');
      // The build wrapper imports void/_env by name, as an installed app resolves it.
      await linkVoidPackage(root);
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      const { voidPlugin } = await import('../../src/index.ts');
      const plugins = voidPlugin();
      if (command === 'build') {
        const wrapperPlugin = plugins.find(
          (plugin) => plugin.name === 'void:framework-build-wrapper',
        );
        if (!wrapperPlugin) {
          throw new Error('Expected Class A wrapper plugin.');
        }
        callConfigResolved(wrapperPlugin, {
          command,
          build: { assetsDir: 'assets' } as ResolvedConfig['build'],
        });
      }
      const server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        resolve: { alias: { 'cloudflare:workers': workers } },
        optimizeDeps: { noDiscovery: true },
        // No watcher: macOS can report server.mjs, written just before startup, as
        // changed, and the reload would give the second import a new Counter.
        server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false },
      });
      try {
        const wrapped = await server.ssrLoadModule(
          join(root, '.void/tanstack-start-trigger-wrapper.ts'),
        );
        const original = await server.ssrLoadModule(join(root, 'server.mjs'));
        // oxlint-disable-next-line typescript/no-unsafe-call -- Invoke the fixture hook with the partial shape this test provides.
        const response = await wrapped.default.fetch(new Request('https://example.test/'), {}, {});
        // oxlint-disable-next-line typescript/no-unsafe-call -- Invoke the fixture hook with the partial shape this test provides.
        expect(await response.text()).toBe('custom entry');
        expect(wrapped.Counter).toBe(original.Counter);
        expect(wrapped.marker).toBe('custom entry');
        // oxlint-disable-next-line typescript/no-unsafe-call -- Invoke the fixture hook with the partial shape this test provides.
        expect(wrapped.default.scheduled()).toBe('scheduled');
      } finally {
        await server.close();
      }
    },
  );

  it.each(['@tanstack/react-start', '@tanstack/solid-start'])(
    'keeps the default server entry of %s when no custom entry is configured',
    async (startPackage) => {
      const root = await createTanStackRoot(undefined, startPackage);
      expect(getOriginalFrameworkEntry('tanstack-start', root)).toBe(
        `${startPackage}/server-entry`,
      );
    },
  );

  it.each([
    ['@tanstack/react-start', '@tanstack/react-start/server-entry'],
    ['@tanstack/react-start', '@tanstack/react-start/server-entry.js'],
    ['@tanstack/solid-start', '@tanstack/solid-start/server-entry'],
    ['@tanstack/solid-start', '@tanstack/solid-start/server-entry.js'],
  ])(
    'keeps the default server entry of %s for a migrated main of %s',
    async (startPackage, main) => {
      const root = await createTanStackRoot(undefined, startPackage);
      expect(getOriginalFrameworkEntry('tanstack-start', root, main)).toBe(
        `${startPackage}/server-entry`,
      );
    },
  );

  it("uses Solid's SSR handler for solid-start unless main names another entry", async () => {
    const root = await createTanStackRoot();
    expect(getOriginalFrameworkEntry('solid-start', root)).toBe('virtual:solid-ssr-handler');
    await writeFile(join(root, 'worker.ts'), 'export default {};\n');
    expect(getOriginalFrameworkEntry('solid-start', root, './worker.ts')).toBe(
      toSlash(join(root, 'worker.ts')),
    );
  });

  it('takes the server entry from the loaded TanStack Start package when package.json lists both', async () => {
    const root = await createTanStackRoot(
      undefined,
      '@tanstack/react-start',
      '@tanstack/solid-start',
    );
    expect(getOriginalFrameworkEntry('tanstack-start', root)).toBe(
      '@tanstack/react-start/server-entry',
    );
    expect(
      getOriginalFrameworkEntry('tanstack-start', root, undefined, '@tanstack/solid-start'),
    ).toBe('@tanstack/solid-start/server-entry');
  });

  it.each(['@tanstack/solid-start/server-entry', '@tanstack/solid-start/server-entry.js'])(
    'keeps the server entry that a main of %s names when package.json lists both packages',
    async (main) => {
      const root = await createTanStackRoot(
        undefined,
        '@tanstack/react-start',
        '@tanstack/solid-start',
      );
      expect(getOriginalFrameworkEntry('tanstack-start', root, main)).toBe(
        '@tanstack/solid-start/server-entry',
      );
    },
  );

  it.each([
    ['tanstack-react-start:config', '@tanstack/react-start'],
    ['tanstack-solid-start:config', '@tanstack/solid-start'],
  ])('finds the TanStack Start package of the %s plugin', (name, startPackage) => {
    expect(findTanStackStartPackage([{ name: 'vite:resolve' }, { name }])).toBe(startPackage);
  });

  it('finds no TanStack Start package without its Vite plugin', () => {
    expect(findTanStackStartPackage([{ name: 'vite:resolve' }])).toBeUndefined();
  });

  it.each(['serve', 'build'] as const)(
    'wraps the entry of the loaded TanStack Start plugin during %s when package.json lists both',
    async (command) => {
      const root = await createTanStackRoot(
        undefined,
        '@tanstack/react-start',
        '@tanstack/solid-start',
      );
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      const { voidPlugin } = await import('../../src/index.ts');
      const wrapperPlugin = voidPlugin().find(
        (plugin) => plugin.name === 'void:framework-build-wrapper',
      );
      if (!wrapperPlugin) {
        throw new Error('Expected Class A wrapper plugin.');
      }
      const wrapperPath = join(root, '.void', 'tanstack-start-trigger-wrapper.ts');
      // Written from package.json alone, before the Vite config is resolved.
      expect(await readFile(wrapperPath, 'utf8')).toContain(
        'import original from "@tanstack/react-start/server-entry";',
      );

      callConfigResolved(wrapperPlugin, {
        command,
        plugins: [{ name: 'tanstack-solid-start:config' }],
        build: { assetsDir: 'assets' } as ResolvedConfig['build'],
      });

      const wrapper = await readFile(wrapperPath, 'utf8');
      expect(wrapper).toContain('import original from "@tanstack/solid-start/server-entry";');
      expect(wrapper).not.toContain('@tanstack/react-start');
    },
  );

  it.each(['@acme/worker/entry', '@acme/worker/entry.js', 'acme-worker/entry.js'])(
    'leaves the package entry %s for Vite to resolve',
    async (main) => {
      expect(getOriginalFrameworkEntry('tanstack-start', await createTanStackRoot(), main)).toBe(
        main,
      );
    },
  );

  it.each(['src/server.ts', 'src/worker.cjs', './src/server', '../shared/server.tsx'])(
    'reads the file entry %s from the app root',
    async (main) => {
      const root = await createTanStackRoot();
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src/server.ts'), 'export default {};\n');
      await writeFile(join(root, 'src/worker.cjs'), 'module.exports = {};\n');
      expect(getOriginalFrameworkEntry('tanstack-start', root, main)).toBe(
        toSlash(resolve(root, main)),
      );
    },
  );

  it.each(['', '  ', null, false, 1])('rejects an invalid custom entry %s', async (main) => {
    const root = await createTanStackRoot();
    expect(() => getOriginalFrameworkEntry('tanstack-start', root, main)).toThrow(
      'cloudflare.main must be a non-empty Worker entry path',
    );
  });

  it('rejects a custom entry that points back to the generated wrapper', async () => {
    const root = await createTanStackRoot();
    expect(() =>
      getOriginalFrameworkEntry(
        'tanstack-start',
        root,
        './.void/../.void/tanstack-start-trigger-wrapper.ts',
      ),
    ).toThrow("cloudflare.main cannot point to Void's generated framework wrapper");
  });
});

describe('Class A framework build wrapper', () => {
  it.each([
    [undefined, 'none'],
    ['404-page', '404-page'],
  ] as const)(
    'falls through framework 404s to ASSETS with routing.notFound %s',
    async (notFound, expected) => {
      const root = await createTanStackRoot(notFound ? { routing: { notFound } } : undefined);
      vi.spyOn(process, 'cwd').mockReturnValue(root);

      const { voidPlugin } = await import('../../src/index.ts');
      const plugins = voidPlugin();
      const wrapperPlugin = plugins.find(
        (plugin) => plugin.name === 'void:framework-build-wrapper',
      );
      if (!wrapperPlugin) {
        throw new Error('Expected Class A wrapper plugin.');
      }

      callConfigResolved(wrapperPlugin, {
        command: 'build',
        build: { assetsDir: 'static' } as ResolvedConfig['build'],
      });

      const code = await readFile(join(root, '.void', 'tanstack-start-trigger-wrapper.ts'), 'utf8');
      expect(code).toContain('serveWithAssets(request, env, await original.fetch');
      expect(code).toContain('import { createAssetFallback as __createAssetFallback }');
      expect(code).toContain(
        `const serveWithAssets = __createAssetFallback({"assetsDir":"static","serveSpaFallback":false,"notFound":"${expected}"});`,
      );
    },
  );
});

describe('Class A framework dev wrapper', () => {
  it('scopes imported Worker bindings and keeps cron imports lazy', async () => {
    const root = await createTanStackRoot();
    await linkVoidPackage(root);
    await mkdir(join(root, 'crons'), { recursive: true });
    await mkdir(join(root, 'helpers'), { recursive: true });
    await writeFile(join(root, 'helpers/explode.ts'), 'throw new Error("cron dependency loaded");');
    await writeFile(
      join(root, 'crons/tick.ts'),
      'import "../helpers/explode.ts"; export const cron = "* * * * *"; export default async function tick() {}',
    );
    const packageRoot = join(root, 'node_modules/@tanstack/react-start');
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ type: 'module', exports: { './server-entry': './server-entry.js' } }),
    );
    await writeFile(
      join(packageRoot, 'server-entry.js'),
      `import { getRuntimeBinding } from "void/_env";
export default { async fetch(_request, env) {
  await Promise.resolve();
  return new Response(getRuntimeBinding("MARKER") + " " + env.MARKER);
} };
`,
    );

    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const { voidPlugin } = await import('../../src/index.ts');
    voidPlugin();

    const runner = join(root, 'run.mjs');
    const workerEnv =
      'data:text/javascript,' + encodeURIComponent('export const env = { MARKER: "imported" };');
    await writeFile(
      runner,
      WINDOWS_PATH_HOOK +
        `registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === "cloudflare:workers"
      ? { url: ${JSON.stringify(workerEnv)}, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});
const { default: worker } = await import(${JSON.stringify(pathToFileURL(join(root, '.void/tanstack-start-trigger-wrapper.ts')).href)});
const response = await worker.fetch(new Request("https://example.test/"), { MARKER: "passed" }, {});
process.stdout.write(await response.text());
`,
    );
    expect(await execFileAsync(process.execPath, [runner], { cwd: root, encoding: 'utf8' })).toBe(
      'imported passed',
    );
  });
});

describe('Class A bare void imports', () => {
  // The package entry is the whole Vite plugin; a cron needs only `defineScheduled` and friends.
  it.each([
    ['ssr', true],
    ['client', false],
  ] as const)(
    'sends bare void in the %s environment to the handler entry: %s',
    async (environment, redirected) => {
      const root = await realpath(await createTanStackRoot());
      const installed = join(root, 'node_modules/void');
      await mkdir(installed, { recursive: true });
      await writeFile(
        join(installed, 'package.json'),
        JSON.stringify({ name: 'void', type: 'module', exports: { '.': './index.mjs' } }),
      );
      await writeFile(join(installed, 'index.mjs'), 'export {};\n');
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      const { voidPlugin } = await import('../../src/index.ts');

      const server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [voidPlugin()],
        optimizeDeps: { noDiscovery: true },
        server: { middlewareMode: true, ws: false, preTransformRequests: false },
      });
      try {
        const resolved = await server.environments[environment].pluginContainer.resolveId(
          'void',
          join(root, 'crons/tick.ts'),
        );

        expect(resolved?.id).toBe(
          normalizePath(
            redirected
              ? createRequire(import.meta.url).resolve('void/handler')
              : join(installed, 'index.mjs'),
          ),
        );
      } finally {
        await server.close();
      }
    },
  );
});

describe('Class A framework request scope', () => {
  /** The dev wrapper, written when the plugin is created, and the build wrapper. */
  async function generateWrappers(root: string): Promise<{ dev: string; build: string }> {
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const { voidPlugin } = await import('../../src/index.ts');
    const wrapperPlugin = voidPlugin().find(
      (plugin) => plugin.name === 'void:framework-build-wrapper',
    );
    if (!wrapperPlugin) {
      throw new Error('Expected Class A wrapper plugin.');
    }
    const wrapperPath = join(root, '.void', 'tanstack-start-trigger-wrapper.ts');
    const dev = await readFile(wrapperPath, 'utf8');
    callConfigResolved(wrapperPlugin, {
      command: 'build',
      build: { assetsDir: 'assets' } as ResolvedConfig['build'],
    });
    const build = await readFile(wrapperPath, 'utf8');
    // The asset fallback helper that ends the build wrapper is covered above.
    return { dev, build: build.slice(0, build.indexOf('import { createAssetFallback')) };
  }

  it.each([
    ['without a database', undefined],
    ['with D1', 'export {};\n'],
  ])(
    'runs each request of an app %s in the request scope, with the imported bindings in dev',
    async (_name, schema) => {
      const root = await createTanStackRoot();
      if (schema) {
        await mkdir(join(root, 'db'));
        await writeFile(join(root, 'db/schema.ts'), schema);
      }

      const { dev, build } = await generateWrappers(root);

      expect(dev).toBe(`// @ts-nocheck — Auto-generated by Void in dev. Do NOT edit.
import original from "@tanstack/react-start/server-entry";
export * from "@tanstack/react-start/server-entry";
${workerEnvImports}
export default {
  ...original,
  fetch(request, env, ctx) {
    return withFrameworkRequest(workerEnv, async () => {
      if (request.method === "POST") {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/__void/scheduled" || pathname === "/__void/queue") {
          const { handleDevTrigger } = await import(${JSON.stringify(frameworkTriggersDispatchPath(root))});
          const response = await handleDevTrigger(request, env, ctx);
          if (response) return response;
        }
      }
      return original.fetch(request, env, ctx);
    }, ctx);
  },
};
`);
      expect(build).toBe(`// @ts-nocheck — Auto-generated by Void for vite build. Do NOT edit.
import original from "@tanstack/react-start/server-entry";
export * from "@tanstack/react-start/server-entry";
import { withFrameworkRequest } from "void/_env";

export default {
  ...original,
  fetch(request, env, ctx) {
    return withFrameworkRequest(env, async () => {
      return serveWithAssets(request, env, await original.fetch(request, env, ctx), (page) =>
        original.fetch(page, env, ctx),
      );
    }, ctx);
  },
};
`);
    },
  );

  it.each(['pg', 'mysql'])(
    'runs the framework fetch in the request scope with %s',
    async (database) => {
      const root = await createTanStackRoot({ database });

      const { dev, build } = await generateWrappers(root);

      expect(dev).toBe(`// @ts-nocheck — Auto-generated by Void in dev. Do NOT edit.
import original from "@tanstack/react-start/server-entry";
export * from "@tanstack/react-start/server-entry";
import { withFrameworkRequest } from "void/_env";

export default {
  ...original,
  fetch(request, env, ctx) {
    return withFrameworkRequest(env, async () => {
      if (request.method === "POST") {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/__void/scheduled" || pathname === "/__void/queue") {
          const { handleDevTrigger } = await import(${JSON.stringify(frameworkTriggersDispatchPath(root))});
          const response = await handleDevTrigger(request, env, ctx);
          if (response) return response;
        }
      }
      return original.fetch(request, env, ctx);
    }, ctx);
  },
};
`);
      expect(build).toBe(`// @ts-nocheck — Auto-generated by Void for vite build. Do NOT edit.
import original from "@tanstack/react-start/server-entry";
export * from "@tanstack/react-start/server-entry";
import { withFrameworkRequest } from "void/_env";

export default {
  ...original,
  fetch(request, env, ctx) {
    return withFrameworkRequest(env, async () => {
      return serveWithAssets(request, env, await original.fetch(request, env, ctx), (page) =>
        original.fetch(page, env, ctx),
      );
    }, ctx);
  },
};
`);
    },
  );

  it.each(['react-router', 'vinext-app', 'vinext-pages'] as const)(
    'runs each request of a %s D1 app in the request scope, with the imported bindings in dev',
    async (framework) => {
      const root = await createTanStackRoot();
      const wrapper = async (isBuild: boolean) =>
        await readFile(
          generateClassATriggerWrapper(root, framework, 'entry', isBuild, 'sqlite'),
          'utf8',
        );
      const dev = await wrapper(false);
      expect(dev).toContain(workerEnvImports);
      expect(dev).toContain('    return withFrameworkRequest(workerEnv, async () => {\n');
      const build = await wrapper(true);
      expect(build).not.toContain('workerEnv');
      expect(build).toContain('    return withFrameworkRequest(env, async () => {\n');
    },
  );

  it.each([
    ['pg', '@tanstack/react-start'],
    ['mysql', '@tanstack/react-start'],
    ['pg', '@tanstack/solid-start'],
    ['mysql', '@tanstack/solid-start'],
  ])(
    'runs each dev request inside its own Void request scope with %s and %s',
    async (database, startPackage) => {
      const root = await createTanStackRoot({ database }, startPackage);
      const packageRoot = join(root, 'node_modules', startPackage);
      await mkdir(packageRoot, { recursive: true });
      await writeFile(
        join(packageRoot, 'package.json'),
        JSON.stringify({ type: 'module', exports: { './server-entry': './server-entry.js' } }),
      );
      // void/db keeps its PostgreSQL/MySQL client in this request resource.
      await writeFile(
        join(packageRoot, 'server-entry.js'),
        'import { getRuntimeRequestResource } from "void/_env";\n' +
          'const key = {};\n' +
          'let created = 0;\n' +
          'export default { async fetch() {\n' +
          '  const first = getRuntimeRequestResource(key, () => ++created);\n' +
          '  await new Promise((resolve) => setTimeout(resolve, 0));\n' +
          '  const second = getRuntimeRequestResource(key, () => ++created);\n' +
          '  return Response.json([first, second]);\n' +
          '} };\n',
      );
      await linkVoidPackage(root);

      vi.spyOn(process, 'cwd').mockReturnValue(root);
      const { voidPlugin } = await import('../../src/index.ts');
      voidPlugin();

      const runner = join(root, 'run.mjs');
      await writeFile(
        runner,
        `import worker from ${JSON.stringify(pathToFileURL(join(root, '.void/tanstack-start-trigger-wrapper.ts')).href)};\n` +
          'const env = {};\n' +
          'const responses = await Promise.all([1, 2].map(() => worker.fetch(new Request("https://example.test/"), env, {})));\n' +
          'process.stdout.write(JSON.stringify(await Promise.all(responses.map((response) => response.json()))));\n',
      );
      expect(
        JSON.parse(
          await execFileAsync(process.execPath, [runner], { cwd: root, encoding: 'utf8' }),
        ),
      ).toEqual([
        [1, 1],
        [2, 2],
      ]);
    },
  );
});

describe('Class A framework env schema', () => {
  const ENV_TS = `import { defineEnv, number, string } from 'void/env';

// An async validator, like zod's async refine.
const upper = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: async (value) =>
      typeof value === 'string'
        ? { value: value.toUpperCase() }
        : { issues: [{ message: 'TOKEN must be a string' }] },
  },
};

export default defineEnv({
  STRIPE_KEY: string(),
  SCHEMA_DEFAULT: number().default(48213),
  TOKEN: upper,
});
`;

  /** A TanStack app with env.ts, and its wrappers for dev and build. */
  async function createApp(voidConfig?: Record<string, unknown>) {
    const root = await createTanStackRoot(voidConfig);
    await writeFile(join(root, 'env.ts'), ENV_TS);
    await linkVoidPackage(root);
    const packageRoot = join(root, 'node_modules/@tanstack/react-start');
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ type: 'module', exports: { './server-entry': './server-entry.js' } }),
    );
    // Each path names the env key that the request reads.
    await writeFile(
      join(packageRoot, 'server-entry.js'),
      'import { env } from "void/env";\n' +
        'export default { async fetch(request) {\n' +
        '  const key = new URL(request.url).pathname.slice(1);\n' +
        '  if (!key) return new Response("ok");\n' +
        '  try { return Response.json({ [key]: env[key] }); }\n' +
        '  catch (error) { return new Response(error.message, { status: 500 }); }\n' +
        '} };\n',
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const { voidPlugin } = await import('../../src/index.ts');
    const wrapperPlugin = voidPlugin().find(
      (plugin) => plugin.name === 'void:framework-build-wrapper',
    )!;
    const wrapperPath = join(root, '.void', 'tanstack-start-trigger-wrapper.ts');
    const dev = await readFile(wrapperPath, 'utf8');
    callConfigResolved(wrapperPlugin, {
      command: 'build',
      build: { assetsDir: 'assets' } as ResolvedConfig['build'],
    });
    return { root, wrapperPath, dev, build: await readFile(wrapperPath, 'utf8') };
  }

  const MISSING_VALUES: Array<{ path: string; expected: unknown }> = [
    { path: '/', expected: '200 ok' },
    { path: '/SCHEMA_DEFAULT', expected: '200 {"SCHEMA_DEFAULT":48213}' },
    { path: '/STRIPE_KEY', expected: expect.stringMatching(/^500 Invalid env "STRIPE_KEY"/) },
    { path: '/TOKEN', expected: '500 Invalid env "TOKEN": TOKEN must be a string' },
  ];
  const VALID_ENV = { STRIPE_KEY: 'sk_test', TOKEN: 'sk_token' };
  const VALID_VALUES = [
    { path: '/STRIPE_KEY', expected: '200 {"STRIPE_KEY":"sk_test"}' },
    { path: '/TOKEN', expected: '200 {"TOKEN":"SK_TOKEN"}' },
    { path: '/TOKEN', expected: '200 {"TOKEN":"SK_TOKEN"}' },
  ];

  /** Answer each request in a Node process, with a new env object for each, as dev can. */
  async function fetchInNode(
    root: string,
    wrapper: string,
    requests: Array<{ path: string; env?: Record<string, string> }>,
  ): Promise<Array<string>> {
    const path = join(root, '.void', 'run-wrapper.ts');
    await writeFile(path, wrapper);
    const runner = join(root, 'run.mjs');
    await writeFile(
      runner,
      WINDOWS_PATH_HOOK +
        `const { default: worker } = await import(${JSON.stringify(pathToFileURL(path).href)});\n` +
        'const results = [];\n' +
        `for (const { path, env } of ${JSON.stringify(requests)}) {\n` +
        '  const response = await worker.fetch(new Request("https://example.test" + path), { ...env }, {});\n' +
        '  results.push(response.status + " " + (await response.text()));\n' +
        '}\n' +
        'process.stdout.write(JSON.stringify(results));\n',
    );
    return JSON.parse(
      await execFileAsync(process.execPath, [runner], { cwd: root, encoding: 'utf8' }),
    ) as Array<string>;
  }

  /** Bundle a wrapper for workerd and answer each request there, with `bindings` as its env. */
  async function fetchInWorkerd(
    root: string,
    wrapperPath: string,
    bindings: Record<string, string>,
    paths: Array<string>,
  ): Promise<Array<string>> {
    const { outputDir, entryFilename } = await bundleEntry(root, wrapperPath);
    const modules = (await readdir(outputDir))
      .filter((file) => /\.m?js$/.test(file))
      .sort((a, b) => Number(b === entryFilename) - Number(a === entryFilename))
      .map((file) => ({ type: 'ESModule' as const, path: join(outputDir, file) }));
    // A D1 framework Worker has `nodejs_als`, and no `nodejs_compat`.
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        modulesRoot: outputDir,
        modules,
        compatibilityDate: '2026-02-24',
        compatibilityFlags: ['nodejs_als'],
        bindings,
      }),
    );
    try {
      const results: Array<string> = [];
      for (const path of paths) {
        const response = await miniflare.dispatchFetch(`https://example.test${path}`);
        results.push(`${response.status} ${await response.text()}`);
      }
      return results;
    } finally {
      await miniflare.dispose();
    }
  }

  it('imports env.ts ahead of the framework entry and prepares the env on every request', async () => {
    const { root, dev, build } = await createApp();
    const imports = `import ${JSON.stringify(toSlash(join(root, 'env.ts')))};
import { _prepareEnv } from "void/env";
import original from "@tanstack/react-start/server-entry";
export * from "@tanstack/react-start/server-entry";
`;
    expect(dev).toBe(`// @ts-nocheck — Auto-generated by Void in dev. Do NOT edit.
${imports}${workerEnvImports}
export default {
  ...original,
  fetch(request, env, ctx) {
    return withFrameworkRequest(workerEnv, async () => {
      await _prepareEnv(env);
      if (request.method === "POST") {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/__void/scheduled" || pathname === "/__void/queue") {
          const { handleDevTrigger } = await import(${JSON.stringify(frameworkTriggersDispatchPath(root))});
          const response = await handleDevTrigger(request, env, ctx);
          if (response) return response;
        }
      }
      return original.fetch(request, env, ctx);
    }, ctx);
  },
};
`);
    expect(build).toContain(`// @ts-nocheck — Auto-generated by Void for vite build. Do NOT edit.
${imports}import { withFrameworkRequest } from "void/_env";

export default {
  ...original,
  fetch(request, env, ctx) {
    return withFrameworkRequest(env, async () => {
      await _prepareEnv(env);
      return serveWithAssets(request, env, await original.fetch(request, env, ctx), (page) =>
        original.fetch(page, env, ctx),
      );
    }, ctx);
  },
};
`);
  });

  // Reads in Node need a request scope, which the wrapper opens.
  it.each(['dev', 'build'] as const)(
    'serves env.ts values in the PostgreSQL %s wrapper and fails only the requests that read an invalid one',
    async (mode) => {
      const app = await createApp({ database: 'pg' });
      const requests = [
        ...MISSING_VALUES,
        ...VALID_VALUES.map((request) => ({ ...request, env: VALID_ENV })),
      ];
      expect(await fetchInNode(app.root, app[mode], requests)).toEqual(
        requests.map(({ expected }): unknown => expected),
      );
    },
  );

  it('serves env.ts values to a D1 app built for workerd', async () => {
    const app = await createApp();
    expect(
      await fetchInWorkerd(
        app.root,
        app.wrapperPath,
        {},
        MISSING_VALUES.map(({ path }) => path),
      ),
    ).toEqual(MISSING_VALUES.map(({ expected }) => expected));
    expect(
      await fetchInWorkerd(
        app.root,
        app.wrapperPath,
        VALID_ENV,
        VALID_VALUES.map(({ path }) => path),
      ),
    ).toEqual(VALID_VALUES.map(({ expected }) => expected));
  });
});

describe('Class A routing.notFound self-host warning', () => {
  /** Run a Class A `build` twice and return every line the plugin logged. */
  async function buildTwiceWithNotFound(): Promise<Array<string>> {
    const root = await createTanStackRoot({ routing: { notFound: '404-page' } });
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { voidPlugin } = await import('../../src/index.ts');
    const wrapperPlugin = voidPlugin().find(
      (plugin) => plugin.name === 'void:framework-build-wrapper',
    );
    if (!wrapperPlugin) {
      throw new Error('Expected Class A wrapper plugin.');
    }
    const resolved = {
      command: 'build',
      build: { assetsDir: 'static' } as ResolvedConfig['build'],
    } as Partial<ResolvedConfig>;
    // Twice on purpose: at most one warning per build, however many times the
    // hook runs (the Cloudflare plugin resolves config per environment).
    callConfigResolved(wrapperPlugin, resolved);
    callConfigResolved(wrapperPlugin, resolved);

    return logSpy.mock.calls.map((args) => args.join(' '));
  }

  function notFoundWarnings(lines: Array<string>): Array<string> {
    return lines.filter((line) => line.includes('"routing.notFound" in void.config.ts'));
  }

  it('warns once that a self-hosted build generates no policy for routing.notFound', async () => {
    const warnings = notFoundWarnings(await buildTwiceWithNotFound());

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('tanstack-start');
    expect(warnings[0]).toContain('direct Cloudflare deployment');
    expect(warnings[0]).toContain('void deploy');
    for (const field of ['binding', 'directory', 'not_found_handling', 'run_worker_first']) {
      expect(warnings[0]).toContain(field);
    }
  });

  it('stays quiet when a managed `void deploy` drives the build', async () => {
    vi.stubEnv('VOID_DEPLOY_BUILD', '1');
    expect(notFoundWarnings(await buildTwiceWithNotFound())).toEqual([]);
  });

  it('says nothing when routing.notFound is unset', async () => {
    const root = await createTanStackRoot();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { voidPlugin } = await import('../../src/index.ts');
    const wrapperPlugin = voidPlugin().find(
      (plugin) => plugin.name === 'void:framework-build-wrapper',
    );
    if (!wrapperPlugin) {
      throw new Error('Expected Class A wrapper plugin.');
    }
    callConfigResolved(wrapperPlugin, {
      command: 'build',
      build: { assetsDir: 'static' } as ResolvedConfig['build'],
    });

    expect(notFoundWarnings(logSpy.mock.calls.map((args) => args.join(' ')))).toEqual([]);
  });
});
