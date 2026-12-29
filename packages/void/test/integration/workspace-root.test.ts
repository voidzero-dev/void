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
import { createTestApp } from '../../src/testing/app.ts';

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

const reactPage = (name: string) =>
  `import './page.css';\n\nexport default () => <h1>Page of ${name}</h1>;\n`;
const apps = [
  { name: 'react', adapter: 'React', page: 'index.tsx', source: reactPage('react') },
  { name: 'solid', adapter: 'Solid', page: 'index.tsx', source: reactPage('solid') },
  {
    name: 'svelte',
    adapter: 'Svelte',
    page: 'index.svelte',
    source: "<script>import './page.css';</script>\n\n<h1>Page of svelte</h1>\n",
  },
  {
    name: 'vue',
    adapter: 'Vue',
    page: 'index.vue',
    source:
      "<script setup>import './page.css';</script>\n\n<template><h1>Page of vue</h1></template>\n",
  },
  {
    name: 'node',
    adapter: 'React',
    page: 'index.tsx',
    source: reactPage('node'),
    target: 'node',
    playground: 'node-app',
  },
  {
    name: 'static',
    adapter: 'React',
    page: 'index.tsx',
    source: reactPage('static'),
    output: 'static',
    playground: 'react-pages',
  },
];

let workspace: string;

async function write(path: string, source: string): Promise<void> {
  const file = join(workspace, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
}

/** Changes a file of an app until the test ends. */
async function edit(path: string, change: (source: string) => string): Promise<void> {
  const source = await readFile(join(workspace, path), 'utf8');
  onTestFinished(() => write(path, source));
  await write(path, change(source));
}

/** Runs `vp` from the workspace's folder and returns its output. */
async function vp(...args: Array<string>): Promise<string> {
  const { status, stdout, stderr } = await spawnAsync(process.execPath, [VP, ...args], {
    cwd: workspace,
    encoding: 'utf8',
    env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
  });
  const output = stripVTControlCharacters(`${stdout}\n${stderr}`);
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

/** Fetches the script and the stylesheet that a built page asks for. */
async function expectPageAssets(
  name: string,
  request: (path: string) => Promise<Pick<Response, 'headers' | 'status' | 'text'>>,
): Promise<void> {
  const html = await (await request('/')).text();
  const script = /<script\b[^>]*\bsrc="([^"]+)"/.exec(html)?.[1];
  const stylesheet = /<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/.exec(html)?.[1];
  expect({ script, stylesheet }, html).toEqual({
    script: expect.stringMatching(/^\/assets\/.+\.js$/),
    stylesheet: expect.stringMatching(/^\/assets\/.+\.css$/),
  });
  const scriptResponse = await request(script!);
  expect(scriptResponse.status).toBe(200);
  expect(scriptResponse.headers.get('content-type')).toContain('javascript');
  const styles = await request(stylesheet!);
  expect(styles.status).toBe(200);
  expect(await styles.text()).toContain(`--page-of:${name}`);
}

beforeAll(async () => {
  const parent = join(REPO, 'playground-local', '.test-fixtures');
  await mkdir(parent, { recursive: true });
  workspace = await mkdtemp(join(parent, 'test-workspace-root-'));
  await write('package.json', JSON.stringify({ private: true, type: 'module' }));
  await write('vite.config.ts', "export default { test: { projects: ['apps/*'] } };\n");
  await Promise.all(
    apps.map(async ({ name, adapter, page, source, target, output, playground }) => {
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
        `export default ${JSON.stringify({ target, output, worker: { compatibility_date: '2026-02-24' } })};\n`,
      );
      await write(`${app}/.env`, `APP_NAME=${name} from .env\n`);
      // Node.js apps have no `void/env` and no `@schema`.
      if (target !== 'node') {
        // A build renders the pages of a static app without the values in `.env`.
        await write(
          `${app}/env.ts`,
          output ? ENV_SCHEMA.replace('string()', "string().default('built')") : ENV_SCHEMA,
        );
      }
      await write(
        `${app}/routes/api/name.ts`,
        target === 'node'
          ? `export const GET = () => new Response('${name}');\n`
          : "import { env } from 'void/env';\n\nexport const GET = () => new Response(env.APP_NAME);\n",
      );
      await write(`${app}/pages/${page}`, source);
      await write(`${app}/pages/page.css`, `h1 { --page-of: ${name}; }\n`);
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
        { app: 'vue', root: '../vue' },
      ].map(({ app, root }) =>
        edit(`apps/${app}/vite.config.ts`, (source) =>
          source.replace('defineConfig({', `defineConfig({ root: '${root}',`),
        ),
      ),
    );
    const output = await vp('test', 'run', '--project', 'react', '--project', 'vue');
    expect(output).toMatch(/Tests\s+2 passed/);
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
        for (const [file, change] of Object.entries(files)) {
          await edit(`apps/${app}/${file}`, change);
        }
      }),
    );
    const output = await vp('test', 'run', '--project', 'react', '--project', 'vue');
    expect(output).toMatch(/Tests\s+2 passed/);
  });

  it('gives two apps the defaults of a file that both use as their env.ts', async () => {
    await write(
      'apps/react/shared/env.ts',
      ENV_SCHEMA.replace('string() }', "string(), VITE_APP: string().default('shared') }"),
    );
    onTestFinished(() => rm(join(workspace, 'apps/react/shared'), { recursive: true }));
    for (const [app, shared] of [
      ['react', './shared/env.ts'],
      ['vue', '../react/shared/env.ts'],
    ]) {
      await edit(`apps/${app}/env.ts`, () => `export { default } from '${shared}';\n`);
      await edit(
        `apps/${app}/src/app.test.ts`,
        () =>
          "import { expect, it } from 'vite-plus/test';\n\nit('has its default', () => expect(import.meta.env.VITE_APP).toBe('shared'));\n",
      );
    }
    const output = await vp('test', 'run', '--project', 'react', '--project', 'vue');
    expect(output).toMatch(/Tests\s+2 passed/);
  });

  it("uses an app's edited env.ts in watch mode", async () => {
    await edit('apps/react/env.ts', (source) =>
      source.replace('string() }', "string(), VITE_APP: string().default('first') }"),
    );
    const test = (value: string) =>
      `import { expect, it } from 'vite-plus/test';\n\nit('has its default', () => expect(import.meta.env.VITE_APP).toBe('${value}'));\n`;
    await edit('apps/react/src/app.test.ts', () => test('first'));
    const child = spawnTestServer(process.execPath, [VP, 'test', 'watch', '--project', 'react'], {
      cwd: workspace,
      env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
    });
    onTestFinished(() => killChild(child));
    let output = '';
    const read = (chunk: unknown) => (output += stripVTControlCharacters(String(chunk)));
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    const finished = /Tests\s+1 (?:passed|failed)[\s\S]*Waiting for file changes/;
    await expect.poll(() => output, { timeout: 30_000 }).toMatch(finished);
    expect(output).toMatch(/Tests\s+1 passed/);

    output = '';
    await edit('apps/react/env.ts', (source) => source.replace("'first'", "'edited'"));
    await expect.poll(() => output, { timeout: 20_000 }).toContain('env.ts changed');
    await edit('apps/react/src/app.test.ts', () => test('edited'));
    await expect.poll(() => output, { timeout: 20_000 }).toMatch(finished);
    expect(output).toMatch(/Tests\s+1 passed/);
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
    const base = await serve('preview', name);
    await expectApp(base, name);
    await expectPageAssets(name, (path) => fetch(new URL(path, base)));
    if (name === 'react') {
      const testApp = await createTestApp({
        root: join(workspace, 'apps', name),
        vars: { APP_NAME: name },
      });
      onTestFinished(() => testApp.dispose());
      await expectPageAssets(name, (path) => testApp.fetch(path));
    }
    await expectNoStrayFiles();
  });
});
