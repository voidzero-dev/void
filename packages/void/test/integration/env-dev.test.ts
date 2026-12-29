import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { readBuildOutput } from '@cloudflare/build-output-utils';
import { createBuilder, createServer, preview } from 'vite';
import type { InlineConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { voidPlugin } from '../../src/index.ts';

// Node loads the built package, and the app's env.ts with it. An `import()` goes through Vitest.
const requireBuiltVoid = () =>
  createRequire(import.meta.url)('../../dist/index.mjs') as typeof import('../../src/index.ts');

const roots: Array<string> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

async function createApp(dotenv?: string): Promise<string> {
  vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
  const packageRoot = join(import.meta.dirname, '../..');
  const root = await createPackageFixtureDir(packageRoot, 'void-env-dev-');
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(
    join(root, 'void.config.ts'),
    `import { defineConfig } from 'void/config';
export default defineConfig({ worker: { compatibility_date: '2026-11-01' } });`,
  );
  await writeFile(
    join(root, 'env.ts'),
    `import { defineEnv, string } from 'void/env';
export default defineEnv({
  LINK_SECRET: string(),
  PUBLIC_URL: string().default('https://default.example.com'),
});`,
  );
  if (dotenv !== undefined) {
    await writeFile(join(root, '.env'), `LINK_SECRET=${dotenv}\n`);
  }
  await mkdir(join(root, 'routes'));
  await writeFile(
    join(root, 'routes/index.ts'),
    `import { env } from 'void/env';
export const GET = () => ({ secret: env.LINK_SECRET, url: env.PUBLIC_URL });`,
  );
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  return root;
}

function config(root: string): InlineConfig {
  return { root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] };
}

describe('required server env values', () => {
  it.each([
    ['dotenv', 'local-secret', undefined, 'local-secret'],
    ['shell overriding dotenv', 'local-secret', 'shell-secret', 'shell-secret'],
    ['shell only', undefined, 'shell-secret', 'shell-secret'],
  ])('serves the %s value in development', async (_source, dotenv, shell, expected) => {
    vi.stubEnv('LINK_SECRET', shell);
    const root = await createApp(dotenv);
    const server = await createServer({
      ...config(root),
      server: { host: '127.0.0.1', port: 0 },
    });
    try {
      await server.listen();
      const response = await fetch(server.resolvedUrls!.local[0]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        secret: expected,
        url: 'https://default.example.com',
      });
    } finally {
      await server.close();
    }
  });

  // With `configFile: false` a restarted server keeps its plugins, as in Astro.
  it.each([
    ['without `root`', false, 'env.ts'],
    ['with `root`', true, 'env.ts'],
    ['without `root`, declared in another file', false, 'schema.ts'],
  ])(
    'follows env.ts as it comes and goes in development, %s',
    async (_name, setRoot, declaredIn) => {
      const root = await createApp();
      const file = (path: string) => join(root, path);
      const declare = async (title: string, folder = '') => {
        await writeFile(
          file(folder + declaredIn),
          `import { defineEnv, string } from 'void/env';
export default defineEnv({ LINK_SECRET: string(), VITE_TITLE: string().default('${title}') });`,
        );
        if (declaredIn !== 'env.ts') {
          await writeFile(file(`${folder}env.ts`), `export { default } from './${declaredIn}';`);
        }
      };
      await declare('first');
      vi.stubEnv('LINK_SECRET', 'shell-secret');
      await writeFile(
        file('routes/index.ts'),
        `export const GET = (c) => ({ secret: c.env.LINK_SECRET, title: import.meta.env.VITE_TITLE });`,
      );
      const server = await createServer({
        ...config(root),
        plugins: [requireBuiltVoid().voidPlugin(setRoot ? { root } : {})],
        server: { host: '127.0.0.1', port: 0 },
      });
      const types = () => pathExists(file('.void/env.d.ts'));
      // Void restarts the server once env.ts appears or is gone. Until then there is no JSON.
      const expectServed = (expected: object) =>
        expect
          .poll(
            async () => {
              const response = await fetch(server.resolvedUrls!.local[0]).catch(() => undefined);
              return response?.ok
                ? { ...(await response.json<object>()), types: await types() }
                : response?.text();
            },
            { timeout: 20_000 },
          )
          .toEqual(expected);
      const withTitle = (title: string) => ({ secret: 'shell-secret', title, types: true });
      try {
        await server.listen();
        await expectServed(withTitle('first'));

        await rm(file('env.ts'));
        await expectServed({ types: false });

        await declare('again');
        await expectServed(withTitle('again'));

        await mkdir(file('src'));
        await declare('moved', 'src/');
        await rm(file('env.ts'));
        await expectServed(withTitle('moved'));

        await writeFile(file('src/env.ts'), '');
        await server.restart();
        // Only a new process drops the schema: Node doesn't always run a file again in the same one.
        await expectServed(withTitle('moved'));
      } finally {
        await server.close();
      }
    },
  );

  it('uses a schema from a file that env.ts imports in every environment of a build', async () => {
    const root = await createApp();
    await rename(join(root, 'env.ts'), join(root, 'schema.ts'));
    await writeFile(join(root, 'env.ts'), "export { default } from './schema.ts';");
    await writeFile(
      join(root, 'schema.ts'),
      `import { defineEnv, string } from 'void/env';
export default defineEnv({ VITE_TITLE: string().default('From the schema') });`,
    );
    await writeFile(
      join(root, 'routes/index.ts'),
      'export const GET = () => import.meta.env.VITE_TITLE;',
    );
    const plugins = [requireBuiltVoid().voidPlugin()];
    await (await createBuilder({ ...config(root), plugins }, null)).buildApp();
    const files = await readdir(join(root, 'dist/ssr'), { recursive: true });
    const scripts = files.filter((file) => file.endsWith('.js'));
    const code = await Promise.all(
      scripts.map((file) => readFile(join(root, 'dist/ssr', file), 'utf8')),
    );
    expect(code.join('\n')).toContain('From the schema');
  });

  it('keeps production secrets opaque and supplies local values only to preview', async () => {
    vi.stubEnv('LINK_SECRET', undefined);
    const root = await createApp('local-secret');
    // A development-mode build is still a build; Vite's mode must not allow secret overrides.
    await (await createBuilder({ ...config(root), mode: 'development' }, null)).buildApp();
    const output = await readBuildOutput(root);
    const worker = output.workers.default;
    expect(worker.config.env?.LINK_SECRET).toEqual({ type: 'secret' });
    const paths = [worker.configPath, join(root, 'dist/ssr/wrangler.json')];
    const builtConfigs = await Promise.all(paths.map((path) => readFile(path, 'utf8')));
    for (const text of builtConfigs) {
      expect(text).not.toContain('local-secret');
    }
    const server = await preview({
      ...config(root),
      preview: { host: '127.0.0.1', port: 0 },
    });
    try {
      const response = await fetch(server.resolvedUrls!.local[0]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        secret: 'local-secret',
        url: 'https://default.example.com',
      });
      expect(await Promise.all(paths.map((path) => readFile(path, 'utf8')))).toEqual(builtConfigs);
    } finally {
      await server.close();
    }
  });
});
