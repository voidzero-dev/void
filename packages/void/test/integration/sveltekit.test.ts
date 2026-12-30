import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getWorkerBundleDir, readBuildOutput } from '@cloudflare/build-output-utils';
import type { spawn } from 'cross-spawn';
import { spawnSync } from 'cross-spawn';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { collectBrowserDiagnostics } from '../../../../test/browser-helpers.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { prepareCfFrameworkBuildOutput } from '../../src/cli/cf-build-output.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const PLAYGROUND = 'playground/sveltekit';
// Kit 2 uses the JavaScript TypeScript compiler. Its Windows CI subprocess hit the
// 20s deadline; give it the same 3× allowance as integration server startup.
const TYPECHECK_TIMEOUT = process.platform === 'win32' ? 60_000 : 20_000;
describe.each([2, 3])('SvelteKit %i compatibility', (major) => {
  let child: ReturnType<typeof spawn>;
  let fixture: IsolatedPlayground;
  let DEV_BASE: string;
  let serverOutput = () => '';

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    const pg = fixture.root;
    if (major === 2) {
      const dependencies = await createIsolatedPlayground(ROOT, 'test/fixtures/sveltekit-v2');
      try {
        await rm(join(pg, 'node_modules'), { recursive: true, force: true });
        await rename(join(dependencies.root, 'node_modules'), join(pg, 'node_modules'));
        await writeFile(
          join(pg, 'tsconfig.json'),
          JSON.stringify({
            extends: './.svelte-kit/tsconfig.json',
            compilerOptions: { types: ['void/env'], skipLibCheck: true },
          }),
        );
        const pkg = JSON.parse(await readFile(join(pg, 'package.json'), 'utf8'));
        pkg.dependencies['@sveltejs/kit'] = '2.62.0';
        pkg.dependencies['@sveltejs/adapter-cloudflare'] = '7.2.10';
        await writeFile(join(pg, 'package.json'), JSON.stringify(pkg));
        const viteConfig = await readFile(join(pg, 'vite.config.ts'), 'utf8');
        await writeFile(
          join(pg, 'vite.config.ts'),
          `import { withVoidTSConfig } from 'void/sveltekit';\n` +
            viteConfig.replace(
              'sveltekit({',
              'sveltekit({ typescript: { config: withVoidTSConfig() },',
            ),
        );
      } finally {
        await dependencies.cleanup();
      }
    }
    await rm(join(pg, 'wrangler.jsonc'), { force: true });
    await mkdir(join(pg, 'src/routes/flags'));
    await writeFile(
      join(pg, 'src/routes/flags/+server.ts'),
      "import { defineFlags } from 'void/flags';\n" +
        'const flags = defineFlags({ checkout: false });\n' +
        "export const GET = async () => Response.json(await flags.getBoolean('checkout'));\n",
    );
    await writeFile(
      join(pg, 'src/void-bindings.typecheck.ts'),
      `import { db } from 'void/db';
import { users } from '@schema';
export function checkSchema() {
  db.select({ name: users.name }).from(users);
  // @ts-expect-error The generated schema has no missing column.
  users.missing;
  // @ts-expect-error Generated database types preserve column value types.
  db.insert(users).values({ name: 123, email: 'test@example.com' });
}
`,
    );

    const prepare = spawnSync(
      process.execPath,
      [join(ROOT, 'packages/void/dist/cli/cli.mjs'), 'prepare'],
      {
        cwd: pg,
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    expect(prepare.status, prepare.stdout + prepare.stderr).toBe(0);

    // Kit 3 checks Vite environment identity; use the fixture's Vite+ instance
    // even when the smart runner puts the workspace's binaries first on PATH.
    const server = await startServer(
      (port) => {
        child = spawnTestServer(
          process.execPath,
          [
            join(pg, 'node_modules/vite-plus/bin/vp'),
            'dev',
            '--host',
            '127.0.0.1',
            '--port',
            String(port),
            '--strictPort',
          ],
          {
            cwd: pg,
            env: {
              ...process.env,
              VOID_INSPECTOR_PORT: 'false',
            },
          },
        );
        return child;
      },
      30_000,
      { expectStatus: 200, expectBody: 'SvelteKit + Void' },
    );
    DEV_BASE = server.base;
    serverOutput = server.output;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it('syncs the generated Cloudflare config with inferred bindings', async () => {
    const wranglerConfig = JSON.parse(
      await readFile(join(fixture.root, '.void-wrangler.jsonc'), 'utf8'),
    ) as {
      d1_databases?: Array<{ binding: string }>;
      kv_namespaces?: Array<{ binding: string }>;
    };

    expect(wranglerConfig.d1_databases?.some((b) => b.binding === 'DB')).toBe(true);
    expect(wranglerConfig.kv_namespaces?.some((b) => b.binding === 'KV')).toBe(true);
    expect(await pathExists(join(fixture.root, 'wrangler.jsonc'))).toBe(false);
  });

  it('reads the declared Boolean fallback in Kit dev', async () => {
    const response = await fetch(DEV_BASE + '/flags');
    expect(response.status).toBe(200);
    expect(await response.json()).toBe(false);
  });

  it('typechecks generated database and schema imports', () => {
    const started = performance.now();
    const result = spawnSync(
      process.execPath,
      [join(fixture.root, 'node_modules/tsrs/bin/tsrs'), '--noEmit'],
      { cwd: fixture.root, encoding: 'utf8', timeout: TYPECHECK_TIMEOUT },
    );
    const diagnostics = [
      `TypeScript finished after ${Math.round(performance.now() - started)}ms (status=${result.status}, signal=${result.signal}).`,
      result.error?.stack,
      result.stdout,
      result.stderr,
    ]
      .filter(Boolean)
      .join('\n');
    expect(result.error, diagnostics).toBeFalsy();
    expect(result.status, diagnostics).toBe(0);
  });

  it('renders home page with SSR', async () => {
    const response = await fetch(`${DEV_BASE}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('SvelteKit + Void');
  });

  it('navigates to smoke route via SPA from home page', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    let diagnostics = () => '';
    try {
      const page = await browser.newPage();
      diagnostics = collectBrowserDiagnostics(page);
      await page.goto(DEV_BASE);
      // Wait for client mounting before clicking the server-rendered link.
      await page.waitForSelector('h1[data-hydrated="true"]');

      // Mark the document to detect full page reloads
      await page.evaluate(() => {
        (window as Window & { __spa_marker?: boolean }).__spa_marker = true;
      });

      await page.click('a[href="/smoke"]');
      await page.waitForURL('**/smoke');
      await page.waitForSelector('[data-testid="d1-user"]');

      // Assert SPA navigation (no full reload)
      const spaMarker = await page.evaluate(
        () => (window as Window & { __spa_marker?: boolean }).__spa_marker,
      );
      expect(spaMarker).toBe(true);

      const d1User = await page.textContent('[data-testid="d1-user"]');
      const kvValue = await page.textContent('[data-testid="kv-value"]');
      expect(d1User).toBe('Alice');
      expect(kvValue).toBe('ok');
    } catch (error) {
      throw new Error(`${diagnostics()}\nDev server:\n${serverOutput()}`, { cause: error });
    } finally {
      await browser.close();
    }
  });

  it('dispatches authenticated cron jobs with D1 and KV bindings', async () => {
    const token = (await readFile(join(fixture.root, '.void/dev-trigger-token'), 'utf8')).trim();
    const request = (authorized: boolean) =>
      fetch(`${DEV_BASE}/__void/scheduled`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authorized ? { 'x-void-dev-trigger': token } : {}),
        },
        body: JSON.stringify({ cron: '0 * * * *', scheduledTime: Date.now() }),
      });
    expect((await request(false)).status).toBe(401);
    const response = await request(true);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  // build:all covers the Kit 3 playground; build the shared app with Kit 2 here.
  it.runIf(major === 2)('builds a deployable Cloudflare Worker', async () => {
    await killChild(child);
    const result = spawnSync(
      process.execPath,
      [join(fixture.root, 'node_modules/vite-plus/bin/vp'), 'build'],
      {
        cwd: fixture.root,
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(await pathExists(join(fixture.root, '.svelte-kit/cloudflare/_worker.js'))).toBe(true);
  });

  // Kit 3's adapter passes no platform, so its production Worker has no `ctx` to give Void.
  it.runIf(major === 3)(
    "hands waitUntil() to each request's own waitUntil in the production Worker",
    async () => {
      await killChild(child);
      const root = fixture.root;
      await mkdir(join(root, 'src/routes/background'));
      await writeFile(
        join(root, 'src/routes/background/+server.ts'),
        "import { waitUntil } from 'void/handler';\n" +
          'export const GET = () => {\n' +
          '  waitUntil(\n' +
          '    new Promise((resolve) => setTimeout(resolve, 20)).then(() => {\n' +
          "      (globalThis as { voidBackground?: string }).voidBackground = 'done';\n" +
          '    }),\n' +
          '  );\n' +
          "  return new Response('sent');\n" +
          '};\n',
      );
      await mkdir(join(root, 'src/routes/background-result'));
      await writeFile(
        join(root, 'src/routes/background-result/+server.ts'),
        'export const GET = () =>\n' +
          "  new Response((globalThis as { voidBackground?: string }).voidBackground ?? 'pending');\n",
      );
      const result = spawnSync(
        process.execPath,
        [join(root, 'node_modules/vite-plus/bin/vp'), 'build'],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 120_000,
          env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
        },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);

      // Package the adapter's output as a native Cloudflare deploy does.
      await writeFile(
        join(root, 'wrangler.json'),
        JSON.stringify({
          name: 'playground-sveltekit',
          main: '.svelte-kit/cloudflare/_worker.js',
          compatibility_date: '2026-02-24',
          compatibility_flags: ['nodejs_als'],
          assets: { directory: '.svelte-kit/cloudflare' },
        }),
      );
      const prepared = await prepareCfFrameworkBuildOutput({
        projectRoot: root,
        configPath: join(root, 'wrangler.json'),
        accountId: 'account-id',
      });
      if (!prepared) {
        throw new Error('Expected native build output.');
      }
      try {
        const directory = getWorkerBundleDir(prepared.directory);
        const { mainModule } = (await readBuildOutput(prepared.directory)).workers.default.config
          .manifest!;
        const miniflare = new Miniflare(
          convertV4MiniflareOptions({
            modulesRoot: directory,
            modules: (await readdir(directory, { recursive: true, encoding: 'utf8' }))
              .filter((file) => /\.m?js$/.test(file))
              .sort((a, b) => Number(b === mainModule) - Number(a === mainModule))
              .map((file) => ({ type: 'ESModule' as const, path: join(directory, file) })),
            compatibilityDate: '2026-02-24',
            compatibilityFlags: ['nodejs_als'],
            d1Databases: ['DB'],
            kvNamespaces: ['KV'],
          }),
        );
        try {
          const response = await miniflare.dispatchFetch('http://localhost/background');
          const body = await response.text();
          expect({ status: response.status, body }).toEqual({ status: 200, body: 'sent' });
          await expect
            .poll(async () =>
              (await miniflare.dispatchFetch('http://localhost/background-result')).text(),
            )
            .toBe('done');
        } finally {
          await miniflare.dispose();
        }
      } finally {
        await prepared.dispose();
      }
    },
  );
});
