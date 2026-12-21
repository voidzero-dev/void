import type { ChildProcess } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

async function removeWranglerConfig(root: string) {
  await rm(join(root, 'wrangler.jsonc'), { force: true });
  await rm(join(root, 'wrangler.json'), { force: true });
}

it('builds the Analog Worker from the config that void init sets up', async () => {
  const playground = await createIsolatedPlayground(ROOT, 'playground/analog');
  const { root } = playground;
  const init = async () => {
    const cli = join(ROOT, 'packages/void/dist/cli/cli.mjs');
    await execFileAsync(process.execPath, [cli, 'init', '--deploy', 'none', '--no-install'], {
      cwd: root,
      stdio: 'pipe',
    });
    return await Promise.all(
      ['vite.config.ts', 'package.json'].map((file) => readFile(join(root, file), 'utf8')),
    );
  };
  try {
    // The config of a new app, which asks for Analog with a caret range and has neither the
    // Nitro module for the bindings nor Wrangler yet.
    await writeFile(
      join(root, 'vite.config.ts'),
      "import { defineConfig } from 'vite';\nimport analog from '@analogjs/platform';\n\n" +
        'export default defineConfig(({ mode }) => ({\n  plugins: [\n    analog(),\n  ],\n}));\n',
    );
    const read = async (file: string) =>
      JSON.parse(await readFile(join(root, file), 'utf8')) as Record<string, unknown>;
    const manifest = await read('package.json');
    const analog = String((await read('node_modules/@analogjs/platform/package.json')).version);
    const devDependencies = Object.fromEntries(
      Object.entries(manifest.devDependencies as object).filter(
        ([name]) => name !== 'nitro-cloudflare-dev' && name !== 'wrangler',
      ),
    );
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify(
        {
          ...manifest,
          devDependencies: { ...devDependencies, '@analogjs/platform': `^${analog}` },
        },
        null,
        2,
      ),
    );
    const setup = await init();
    expect(setup[0].match(/voidPlugin\(\)/g)).toHaveLength(1);
    expect(setup[1]).toContain('"nitro-cloudflare-dev": "^');
    expect(setup[1]).toContain('"wrangler": "^');
    expect(await init()).toEqual(setup);
    // Analog builds for its tests under these variables, without the server.
    await execFileAsync('vp', ['build'], {
      cwd: root,
      stdio: 'pipe',
      env: { ...process.env, VITEST: undefined, NODE_ENV: undefined, VOID_INSPECTOR_PORT: 'false' },
    });
    // Nitro resolves the `@schema` of the server routes only with `void/nitro`, and writes a
    // Worker only with the Cloudflare preset.
    expect((await read('dist/analog/nitro.json')).preset).toBe('cloudflare-module');
    expect(await pathExists(join(root, 'dist/analog/server/index.mjs'))).toBe(true);
  } finally {
    await playground.cleanup();
  }
});

describe('playground/analog dev', () => {
  let fixture: IsolatedPlayground;
  let child: ChildProcess | undefined;
  let DEV_BASE: string;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, 'playground/analog');
    await writeFile(
      join(fixture.root, 'src/server/routes/api/flags.ts'),
      "import { defineFlags } from 'void/flags';\n" +
        "import { defineEventHandler } from 'h3';\n" +
        'const flags = defineFlags({ checkout: true });\n' +
        "export default defineEventHandler(async () => ({ value: await flags.getBoolean('checkout') }));\n",
    );
    // Dev must generate the inferred binding config itself in a fresh fixture.
    await rm(join(fixture.root, '.void-wrangler.jsonc'), { force: true });
    await removeWranglerConfig(fixture.root);

    // Analog skips its Nitro dev server when VITEST or NODE_ENV=test is set, so start
    // the child the way `vp dev` runs for users. Node leaves undefined variables unset.
    // Analog's first dev boot compiles the Angular app. Under a fully parallel test run that can
    // exceed the normal 30s readiness window even though subsequent requests are fast.
    const server = await startServer(
      (port) =>
        (child = spawnFixtureServer(fixture.root, 'dev', port, {
          VITEST: undefined,
          NODE_ENV: undefined,
        })),
      60_000,
    );
    DEV_BASE = server.base;
  });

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
    const wranglerConfig = parse(
      await readFile(join(fixture.root, '.void-wrangler.jsonc'), 'utf8'),
    ) as {
      d1_databases?: Array<{ binding: string }>;
      kv_namespaces?: Array<{ binding: string }>;
    };

    expect(wranglerConfig.d1_databases?.some((b) => b.binding === 'DB')).toBe(true);
    expect(wranglerConfig.kv_namespaces?.some((b) => b.binding === 'KV')).toBe(true);
    expect(await pathExists(join(fixture.root, 'wrangler.jsonc'))).toBe(false);
  });

  it("serves void/db with the app's schema to server routes", async () => {
    const response = await fetch(`${DEV_BASE}/api/smoke`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ firstUser: { name: 'Alice' } });
  });

  it('does not serve the dev-trigger token', async () => {
    const token = (await readFile(join(fixture.root, '.void/dev-trigger-token'), 'utf8')).trim();
    // Nitro's dev bundle inlines the trigger dispatch module. Analog builds it before listening.
    expect(await pathExists(join(fixture.root, 'dist/.nitro/dev/index.mjs'))).toBe(true);

    for (const path of [
      '/.void/dev-trigger-token',
      '/.void/dev-triggers.ts',
      '/dist/.nitro/dev/index.mjs',
    ]) {
      const response = await fetch(`${DEV_BASE}${path}`);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).not.toContain(token);
    }
  });

  it('reads the declared Boolean fallback in Analog dev', async () => {
    const response = await fetch(DEV_BASE + '/api/flags');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ value: true });
  });
});
