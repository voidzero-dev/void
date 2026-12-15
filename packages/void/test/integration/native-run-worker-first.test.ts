import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBuilder, createLogger, preview } from 'vite';
import type { InlineConfig } from 'vite';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { isAssetBypassRule } from '../../src/asset-worker-bypass.ts';
import { voidPlugin } from '../../src/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const roots: Array<string> = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createApp(runWorkerFirst: boolean | Array<string>, route = 'routes/hello.ts'): string {
  const root = createPackageFixtureDir(packageRoot, 'void-native-run-worker-first-');
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(
    join(root, 'void.config.ts'),
    `export default ${JSON.stringify({
      worker: { compatibility_date: '2026-02-24' },
      cloudflare: { assets: { run_worker_first: runWorkerFirst } },
    })};`,
  );
  mkdirSync(join(root, route, '..'), { recursive: true });
  writeFileSync(join(root, route), "export const GET = (c) => c.text('hello');\n");
  // A client entry gives the build hashed files, which the native bypass serves without the Worker.
  writeFileSync(join(root, 'index.html'), '<script type="module" src="/main.ts"></script>');
  writeFileSync(join(root, 'main.ts'), "document.title = 'app';\n");
  mkdirSync(join(root, 'public'));
  writeFileSync(join(root, 'public/logo.svg'), '<svg></svg>');
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  // Other test files start Workers at the same time; leave the default inspector port to them.
  vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
  return root;
}

it.each([
  // `false` sends no extra path to the Worker, so hashed files still skip it.
  [false, 'bypass', []],
  // Rules that send paths to the Worker turn the bypass off, so the rules stay as combined.
  // `/*` matches the same paths as Void's `/**`, which Cloudflare rejects as redundant.
  [['/*'], ['/**'], []],
  // `!/hello` would send Void's route to the asset layer, which has no file for it.
  [['/hello*', '!/hello'], ['/**', '/hello*'], ['!/hello']],
])(
  'combines authored run_worker_first %j with Void rules in a native build',
  async (authored, combined, dropped) => {
    const root = createApp(authored);
    const logger = createLogger('silent');
    const warn = vi.spyOn(logger, 'warn');
    const config = (): InlineConfig => ({
      root,
      configFile: false,
      customLogger: logger,
      plugins: [voidPlugin()],
    });
    // `null` picks the builder as `vp build` does.
    await (await createBuilder(config(), null)).buildApp();
    const wrangler = JSON.parse(readFileSync(join(root, 'dist/ssr/wrangler.json'), 'utf8')) as {
      assets: { run_worker_first: unknown };
    };
    if (combined === 'bypass') {
      expect(isAssetBypassRule(wrangler.assets.run_worker_first, 'assets')).toBe(true);
    } else {
      expect(wrangler.assets.run_worker_first).toEqual(combined);
    }
    const notes = warn.mock.calls
      .map(([message]) => message)
      .filter((message) => message.includes('run_worker_first'));
    expect(notes).toEqual(
      dropped.length
        ? [
            `Skipping cloudflare.assets.run_worker_first ${dropped.join(', ')}, which could match a path Void sends to the Worker. Those requests run the Worker first.`,
          ]
        : [],
    );
    const server = await preview({ ...config(), preview: { host: '127.0.0.1', port: 0 } });
    try {
      const base = server.resolvedUrls!.local[0];
      const hello = await fetch(new URL('/hello', base));
      expect(hello.status).toBe(200);
      expect(await hello.text()).toBe('hello');
      expect(await (await fetch(new URL('/logo.svg', base))).text()).toBe('<svg></svg>');
    } finally {
      await server.close();
    }
  },
);

// Beside API-only routes, Void adds four rules: `/api`, `/api/*`, `/__void` and `/__void/*`.
it.each([96, 97])(
  'checks the 100-rule limit after adding Void rules to %i authored paths in a native build',
  async (count) => {
    const paths = Array.from({ length: count }, (_, index) => `/catalog-${index}`);
    const root = createApp(paths, 'routes/api/hello.ts');
    const build = async () =>
      (
        await createBuilder(
          { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] },
          null,
        )
      ).buildApp();
    if (count === 96) {
      await build();
      const wrangler = JSON.parse(readFileSync(join(root, 'dist/ssr/wrangler.json'), 'utf8')) as {
        assets: { run_worker_first: Array<string> };
      };
      expect(wrangler.assets.run_worker_first).toHaveLength(100);
    } else {
      await expect(build()).rejects.toThrow(
        'cloudflare.assets.run_worker_first in void.config.ts lists 97 rules, and Void adds 4 for its own routes, 101 in total. Cloudflare allows at most 100. Remove 1 of your rules',
      );
    }
  },
);
