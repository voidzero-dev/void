import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { spawn } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { collectBrowserDiagnostics } from '../../../../test/browser-helpers.ts';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
let DEV_BASE: string;

async function removeWranglerConfig(root: string) {
  await rm(join(root, 'wrangler.jsonc'), { force: true });
  await rm(join(root, 'wrangler.json'), { force: true });
}

it('builds the Nuxt Worker from the config that void init sets up', async () => {
  const playground = await createIsolatedPlayground(ROOT, 'playground/nuxt');
  const { root } = playground;
  const init = async () => {
    const cli = join(ROOT, 'packages/void/dist/cli/cli.mjs');
    await execFileAsync(process.execPath, [cli, 'init', '--deploy', 'none', '--no-install'], {
      cwd: root,
      stdio: 'pipe',
    });
    return await Promise.all(
      ['nuxt.config.ts', 'package.json'].map((file) => readFile(join(root, file), 'utf8')),
    );
  };
  try {
    // The config of a new app, which asks for Nuxt with a caret range and has no Wrangler yet.
    await writeFile(
      join(root, 'nuxt.config.ts'),
      "export default defineNuxtConfig({\n  compatibilityDate: '2025-07-15',\n})\n",
    );
    const read = async (file: string) =>
      JSON.parse(await readFile(join(root, file), 'utf8')) as Record<string, unknown>;
    const manifest = await read('package.json');
    const nuxt = String((await read('node_modules/nuxt/package.json')).version);
    const devDependencies = Object.fromEntries(
      Object.entries(manifest.devDependencies as object).filter(([name]) => name !== 'wrangler'),
    );
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ ...manifest, dependencies: { nuxt: `^${nuxt}` }, devDependencies }, null, 2),
    );
    const setup = await init();
    expect(setup[0].match(/voidPlugin\(\)/g)).toHaveLength(1);
    expect(setup[1]).toContain('"wrangler": "^');
    expect(await init()).toEqual(setup);
    await execFileAsync(process.execPath, [join(root, 'node_modules/nuxt/bin/nuxt.mjs'), 'build'], {
      cwd: root,
      stdio: 'pipe',
      env: { ...process.env, NUXT_TELEMETRY_DISABLED: '1', VOID_INSPECTOR_PORT: 'false' },
    });
    // Nitro resolves the `@schema` of the server routes only with `void/nitro`, and writes a
    // Worker only with the Cloudflare preset.
    expect((await read('.output/nitro.json')).preset).toBe('cloudflare-module');
    expect(await pathExists(join(root, '.output/server/index.mjs'))).toBe(true);
  } finally {
    await playground.cleanup();
  }
});

describe(
  'playground/nuxt dev',
  () => {
    let fixture: IsolatedPlayground;
    let child: ReturnType<typeof spawn> | undefined;
    let serverOutput = () => '';

    beforeAll(
      async () => {
        fixture = await createIsolatedPlayground(ROOT, 'playground/nuxt');
        await writeFile(
          join(fixture.root, 'server/api/flags.get.ts'),
          "import { defineFlags } from 'void/flags';\n" +
            'const flags = defineFlags({ checkout: false });\n' +
            "export default defineEventHandler(async () => ({ value: await flags.getBoolean('checkout') }));\n",
        );
        // Dev must generate the inferred binding config itself in a fresh fixture.
        await rm(join(fixture.root, '.void-wrangler.jsonc'), { force: true });
        await removeWranglerConfig(fixture.root);

        // Nuxt has no strict port option: if its port is taken, it moves to a random port
        // without saying so, and this start times out instead of retrying. It also prints no
        // URL under Vitest, so only the page body shows that the answer comes from this app.
        const server = await startServer(
          (port) => {
            child = spawnTestServer(
              'vp',
              ['run', 'dev', '--host', '127.0.0.1', '--port', String(port)],
              {
                cwd: fixture.root,
                env: {
                  ...process.env,
                  VOID_INSPECTOR_PORT: 'false',
                },
              },
            );
            return child;
          },
          30_000,
          { expectStatus: 200, expectBody: 'Nuxt + Void', printsUrl: false },
        );
        DEV_BASE = server.base;
        serverOutput = server.output;
      },
      process.platform === 'win32' ? 120_000 : 45_000,
    );

    afterAll(async () => {
      try {
        if (child) {
          await killChild(child);
        }
      } finally {
        await fixture?.cleanup();
      }
    });

    it('syncs the generated Cloudflare config with bindings from void.config.ts', async () => {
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

    it('renders home page with SSR', async () => {
      const response = await fetch(`${DEV_BASE}/`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('Nuxt + Void');
    });

    it('reads the declared Boolean fallback in Nuxt dev', async () => {
      const response = await fetch(DEV_BASE + '/api/flags');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ value: false });
    });

    it('does not serve the dev-trigger token', async () => {
      const pg = fixture.root;
      const token = (await readFile(join(pg, '.void/dev-trigger-token'), 'utf8')).trim();

      const tokenFile = await fetch(`${DEV_BASE}/_nuxt/.void/dev-trigger-token`);
      expect(tokenFile.status).toBe(404);
      expect(await tokenFile.text()).not.toContain(token);

      // Nitro's dev bundle inlines the trigger dispatch module.
      expect(await pathExists(join(pg, '.nuxt/dev/index.mjs'))).toBe(true);
      const fsPath = pg.replaceAll('\\', '/').replace(/^\/+/, '');
      const bundle = await fetch(`${DEV_BASE}/_nuxt/@fs/${fsPath}/.nuxt/dev/index.mjs`);
      expect(await bundle.text()).not.toContain(token);
    });

    it("serves void/db with the app's schema to server routes", async () => {
      const response = await fetch(`${DEV_BASE}/api/smoke`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ firstUser: { name: 'Alice' } });
    });

    it('navigates to smoke route via SPA from home page', async () => {
      const { chromium } = await import('playwright');
      const browser = await chromium.launch();
      let diagnostics = () => '';
      try {
        const page = await browser.newPage();
        diagnostics = collectBrowserDiagnostics(page);
        await page.goto(DEV_BASE);
        // SSR and network inactivity do not mean Nuxt has installed its router yet.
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
  },
  process.platform === 'win32' ? 120_000 : 60_000,
);
