import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import {
  killChild,
  linkFixtureDependencies,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';

const REPO = join(import.meta.dirname, '..', '..', '..', '..');
const VP = join(REPO, 'node_modules', 'vite-plus', 'bin', 'vp');

const ENV_SCHEMA =
  "import { defineEnv, string } from 'void/env';\n\nexport default defineEnv({ APP_NAME: string() });\n";

const DATABASE_SCHEMA = `import { sqliteTable, text } from 'void/schema-d1';

export const notes = sqliteTable('notes', { app: text() });
`;

const DATABASE_TEST = `import { basename, join } from 'node:path';
import { notes } from '@schema';
import { expect, it } from 'vite-plus/test';
import { db } from 'void/db';
import { createTestEnv } from 'void/testing';

it('reads the database of its app', async () => {
  const root = join(import.meta.dirname, '..');
  const t = await createTestEnv({ root });
  expect(await t.run(() => db.select().from(notes))).toEqual([{ app: basename(root) }]);
  await t.dispose();
});
`;

const NODE_TEST = `import { expect, it } from 'vite-plus/test';
import { defineHandler } from 'void/handler';

it('loads void', () => expect(defineHandler).toBeTypeOf('function'));
`;

const reactPage = (name: string) => `export default () => <h1>Page of ${name}</h1>;\n`;
const apps = [
  { name: 'react', adapter: 'React', page: 'index.tsx', source: reactPage('react') },
  { name: 'solid', adapter: 'Solid', page: 'index.tsx', source: reactPage('solid') },
  {
    name: 'svelte',
    adapter: 'Svelte',
    page: 'index.svelte',
    source: '<h1>Page of svelte</h1>\n',
  },
  {
    name: 'vue',
    adapter: 'Vue',
    page: 'index.vue',
    source: '<template><h1>Page of vue</h1></template>\n',
  },
  {
    name: 'node',
    adapter: 'React',
    page: 'index.tsx',
    source: reactPage('node'),
    target: 'node',
    playground: 'node-app',
  },
];

let workspace: string;

async function write(path: string, source: string): Promise<void> {
  const file = join(workspace, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
}

/** Runs `vp` from the workspace's folder and returns its output. */
async function vp(...args: Array<string>): Promise<string> {
  const { status, stdout, stderr } = await spawnAsync(process.execPath, [VP, ...args], {
    cwd: workspace,
    encoding: 'utf8',
    env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
  });
  const output = `${stdout}\n${stderr}`;
  expect(status, output).toBe(0);
  return output;
}

/** The base URL of a server that `vp` starts from the workspace's folder. */
async function serve(
  command: 'dev' | 'preview',
  app: string,
  ...options: Array<string>
): Promise<string> {
  const { child, base } = await startServer(
    (port) =>
      spawnTestServer(
        process.execPath,
        [
          VP,
          command,
          `apps/${app}`,
          ...options,
          '--host',
          '127.0.0.1',
          '--port',
          `${port}`,
          '--strictPort',
        ],
        { cwd: workspace, env: { ...process.env, VOID_INSPECTOR_PORT: 'false' } },
      ),
    60_000,
  );
  onTestFinished(() => killChild(child));
  return base;
}

async function expectApp(base: string, name: string): Promise<void> {
  const page = await fetch(base);
  expect(await page.text()).toContain(`Page of ${name}`);
  const api = await fetch(`${base}/api/name`);
  expect(await api.text()).toBe(name === 'node' ? 'node' : `${name} from .env`);
}

beforeAll(async () => {
  const parent = join(REPO, 'playground-local', '.test-fixtures');
  await mkdir(parent, { recursive: true });
  workspace = await mkdtemp(join(parent, 'test-workspace-root-'));
  await write('package.json', JSON.stringify({ private: true, type: 'module' }));
  await write('vite.config.ts', "export default { test: { projects: ['apps/*'] } };\n");
  await Promise.all(
    apps.map(async ({ name, adapter, page, source, target, playground }) => {
      const app = `apps/${name}`;
      await write(`${app}/package.json`, JSON.stringify({ name, private: true, type: 'module' }));
      await write(
        `${app}/vite.config.ts`,
        [
          `import { void${adapter} } from '@void/${adapter.toLowerCase()}/plugin';`,
          "import { voidPlugin } from 'void';",
          "import { defineConfig } from 'vite-plus';",
          '',
          'export default defineConfig({',
          `  plugins: [void${adapter}(), voidPlugin({ root: import.meta.dirname })],`,
          '});',
          '',
        ].join('\n'),
      );
      await write(
        `${app}/void.config.ts`,
        `export default ${JSON.stringify({ target, worker: { compatibility_date: '2026-02-24' } })};\n`,
      );
      await write(`${app}/.env`, `APP_NAME=${name} from .env\n`);
      // Node.js apps have no `void/env` and no `@schema`.
      if (target !== 'node') {
        await write(`${app}/env.ts`, ENV_SCHEMA);
      }
      await write(
        `${app}/routes/api/name.ts`,
        target === 'node'
          ? `export const GET = () => new Response('${name}');\n`
          : "import { env } from 'void/env';\n\nexport const GET = () => new Response(env.APP_NAME);\n",
      );
      await write(`${app}/pages/${page}`, source);
      await write(`${app}/src/app.test.ts`, target === 'node' ? NODE_TEST : DATABASE_TEST);
      await write(`${app}/db/schema.ts`, DATABASE_SCHEMA);
      await write(
        `${app}/db/migrations/0001_notes.sql`,
        `CREATE TABLE notes (app TEXT);\nINSERT INTO notes VALUES ('${name}');\n`,
      );
      const dependencies = join(workspace, app, 'node_modules');
      await mkdir(dependencies);
      await linkFixtureDependencies(
        join(REPO, 'playground', playground ?? `${name}-pages`, 'node_modules'),
        dependencies,
        [],
      );
    }),
  );
});

afterAll(async () => {
  await rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

/** Fails when a command wrote to the workspace's folder instead of the app's. */
async function expectNoStrayFiles(): Promise<void> {
  const entries = await readdir(workspace);
  // Vitest keeps the results of its last run in `node_modules/.vite`.
  expect(entries.filter((entry) => entry !== 'node_modules').sort()).toEqual([
    'apps',
    'package.json',
    'vite.config.ts',
  ]);
}

describe('several apps in a workspace, started from its folder', () => {
  it('runs the tests of every app in one Vitest run', async () => {
    const output = await vp('test', 'run');
    for (const { name } of apps) {
      expect(await pathExists(join(workspace, 'apps', name, '.void')), output).toBe(true);
    }
    await expectNoStrayFiles();
  });

  it('runs the tests of apps with a relative `root` in their Vite config', async () => {
    await Promise.all(
      [
        { app: 'react', root: '.' },
        { app: 'vue', root: './src' },
      ].map(async ({ app, root }) => {
        const file = `apps/${app}/vite.config.ts`;
        const source = await readFile(join(workspace, file), 'utf8');
        onTestFinished(() => write(file, source));
        await write(file, source.replace('defineConfig({', `defineConfig({ root: '${root}',`));
      }),
    );
    const output = await vp('test', 'run', '--project', 'react', '--project', 'vue');
    expect(stripVTControlCharacters(output)).toMatch(/Tests\s+2 passed/);
    await expectNoStrayFiles();
  });

  // Vitest starts the projects at the same time. Here, each waits until the other's env.ts has loaded.
  it('gives each app the defaults of its own env.ts', async () => {
    const names = ['react', 'vue'];
    await Promise.all(
      names.map(async (app) => {
        const files = {
          'vite.config.ts': (source: string) =>
            source
              .replace(
                'export default defineConfig({',
                [
                  'const loaded = (globalThis.loadedEnvFiles ??= []);',
                  'const waitForEveryApp = {',
                  "  name: 'wait-for-every-app',",
                  '  async config() {',
                  `    loaded.push('${app}');`,
                  `    while (loaded.length < ${names.length}) {`,
                  '      await new Promise((resolve) => setTimeout(resolve, 5));',
                  '    }',
                  '  },',
                  '};',
                  '',
                  'export default defineConfig({',
                ].join('\n'),
              )
              .replace('import.meta.dirname })]', 'import.meta.dirname }), waitForEveryApp]'),
          'env.ts': (source: string) =>
            source.replace('string() }', `string(), VITE_APP: string().default('${app}') }`),
          'src/app.test.ts': () =>
            `import { expect, it } from 'vite-plus/test';\n\nit('has its default', () => expect(import.meta.env.VITE_APP).toBe('${app}'));\n`,
        };
        for (const [file, edit] of Object.entries(files)) {
          const path = `apps/${app}/${file}`;
          const source = await readFile(join(workspace, path), 'utf8');
          onTestFinished(() => write(path, source));
          await write(path, edit(source));
        }
      }),
    );
    const output = await vp('test', 'run', '--project', 'react', '--project', 'vue');
    expect(stripVTControlCharacters(output)).toMatch(/Tests\s+2 passed/);
  });

  it.each(apps)('starts the dev server of the $name app', async ({ name }) => {
    await expectApp(await serve('dev', name), name);
    await expectNoStrayFiles();
  });

  it('serves edited and new pages when `root` is a link to the app', async () => {
    const link = join(workspace, 'link');
    await symlink(join(workspace, 'apps', 'react'), link, 'junction');
    onTestFinished(() => rm(link));
    await write(
      'apps/react/linked.config.ts',
      [
        "import { join } from 'node:path';",
        "import { voidReact } from '@void/react/plugin';",
        "import { voidPlugin } from 'void';",
        '',
        "export default { plugins: [voidPlugin({ root: join(import.meta.dirname, '../../link') }), voidReact()] };",
        '',
      ].join('\n'),
    );
    const base = await serve('dev', 'react', '--config', 'apps/react/linked.config.ts');
    await expectApp(base, 'react');
    onTestFinished(() => write('apps/react/pages/index.tsx', reactPage('react')));
    await write('apps/react/pages/index.tsx', reactPage('edited'));
    await write('apps/react/pages/added.tsx', reactPage('added'));
    const text = async (path: string) => (await fetch(`${base}${path}`)).text();
    await expect.poll(() => text('/added'), { timeout: 20_000 }).toContain('Page of added');
    await expect.poll(() => text('/'), { timeout: 20_000 }).toContain('Page of edited');
  });

  it("builds an app from its Vite config's path", async () => {
    await vp('build', '--config', 'apps/react/vite.config.ts');
    await expectNoStrayFiles();
  });

  it.each(apps)('builds and previews the $name app', async ({ name }) => {
    await vp('build', `apps/${name}`);
    await expectNoStrayFiles();
    await expectApp(await serve('preview', name), name);
    await expectNoStrayFiles();
  });
});
