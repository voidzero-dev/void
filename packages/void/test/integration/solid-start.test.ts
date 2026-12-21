import type { ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync, spawnAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { FRAMEWORK_PRESETS } from '../../src/cli/preset.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const PLAYGROUND = 'playground/solid-start';
const VOID_CLI = join(import.meta.dirname, '..', '..', 'dist/cli/cli.mjs');

async function renderedSmoke(base: string): Promise<Record<string, string>> {
  const response = await fetch(`${base}/`);
  expect(response.status).toBe(200);
  const html = await response.text();
  return Object.fromEntries(
    [...html.matchAll(/data-testid="([a-z0-9-]+)">([^<]*)</g)].map(([, id, value]) => [id, value]),
  );
}

describe('playground/solid-start dev', () => {
  let fixture: IsolatedPlayground;
  let child: ChildProcess;
  let base: string;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    const server = await startServer(
      (port) => {
        child = spawnFixtureServer(fixture.root, 'dev', port);
        return child;
      },
      20_000,
      { expectBody: 'Solid start mode + Void' },
    );
    base = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it('renders on workerd with D1 and KV from a server function', async () => {
    expect(await renderedSmoke(base)).toEqual({
      'd1-user': 'Alice',
      'kv-value': 'ok',
      runtime: 'Cloudflare-Workers',
      'schema-default': '48213',
    });
  });
});

describe('playground/solid-start build', () => {
  const preset = FRAMEWORK_PRESETS['solid-start'];
  let fixture: IsolatedPlayground;
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe' });
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it('writes the Worker and assets where the solid-start deploy preset reads them', async () => {
    const config = JSON.parse(
      await readFile(join(fixture.root, preset.workerDir, 'wrangler.json'), 'utf8'),
    ) as {
      main: string;
      compatibility_flags: Array<string>;
      d1_databases: Array<{ binding: string }>;
      kv_namespaces: Array<{ binding: string }>;
    };
    expect(config.main).toBe(preset.workerMain);
    expect(await pathExists(join(fixture.root, preset.workerDir, preset.workerMain))).toBe(true);
    expect(await pathExists(join(fixture.root, preset.assetsDir, 'assets'))).toBe(true);
    expect(config.compatibility_flags).toContain('nodejs_compat');
    expect(config.d1_databases.map((db) => db.binding)).toEqual(['DB']);
    expect(config.kv_namespaces.map((kv) => kv.binding)).toEqual(['KV']);
  });

  it('serves the built Worker in preview after void db migrate', async () => {
    const migrate = await spawnAsync(process.execPath, [VOID_CLI, 'db', 'migrate'], {
      cwd: fixture.root,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, NO_COLOR: '1' },
    });
    expect(migrate.stdout + migrate.stderr).toContain('Applied 1 migration');
    expect(migrate.status).toBe(0);
    const server = await startServer(
      (port) => {
        child = spawnFixtureServer(fixture.root, 'preview', port);
        return child;
      },
      20_000,
      { expectBody: 'Solid start mode + Void' },
    );
    expect(await renderedSmoke(server.base)).toEqual({
      'd1-user': 'Alice',
      'kv-value': 'ok',
      runtime: 'Cloudflare-Workers',
      'schema-default': '48213',
    });
  });
});

describe.each([
  ['client start mode', 'solid({ start: true })'],
  ['client start mode in a Promise', 'Promise.resolve(solid({ start: true }))'],
  ['SSR without start mode', 'solid({ ssr: true })'],
])('playground/solid-start in %s', (_, plugin) => {
  let fixture: IsolatedPlayground;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(ROOT, PLAYGROUND);
    const viteConfig = join(fixture.root, 'vite.config.ts');
    await writeFile(
      viteConfig,
      (await readFile(viteConfig, 'utf8')).replace(/solid\(\{[^)]*\}\)/, plugin),
    );
  });

  afterAll(async () => {
    await fixture?.cleanup();
  });

  it('names inference.framework when the build fails', async () => {
    const build = await spawnAsync('vp', ['build'], { cwd: fixture.root, encoding: 'utf8' });
    expect(build.status).not.toBe(0);
    expect(build.stdout + build.stderr).toContain(
      'inference.framework "solid-start" needs solid({ start: true, ssr: true })',
    );
  });

  it.runIf(plugin.includes('start: true'))(
    'names inference.framework when dev starts',
    async () => {
      const dev = await spawnAsync('vp', ['dev'], {
        cwd: fixture.root,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(dev.status).not.toBe(0);
      expect(dev.stdout + dev.stderr).toContain(
        'inference.framework "solid-start" needs solid({ start: true, ssr: true })',
      );
    },
  );
});
