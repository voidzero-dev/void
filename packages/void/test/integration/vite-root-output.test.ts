import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import {
  killChild,
  linkFixtureDependencies,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { prepareDeployArtifact } from '../../src/deploy.ts';
import { createTestApp } from '../../src/testing/app.ts';

const REPO = join(import.meta.dirname, '..', '..', '..', '..');
const VP = join(REPO, 'node_modules', 'vite-plus', 'bin', 'vp');

type OutputCase = {
  name: string;
  target?: 'node';
  output?: 'static';
  /** More of the Vite config, whose root is the `client` folder of the app. */
  config?: string;
  /** Where the Worker or server goes, from the app's folder. */
  server: string;
  /** Where the browser files go, from the app's folder. */
  client: string;
};

const cases: Array<OutputCase> = [
  { name: 'cloudflare', server: 'client/dist/ssr', client: 'client/dist/client' },
  {
    name: 'cloudflare-static',
    output: 'static',
    server: 'client/dist/ssr',
    client: 'client/dist/client',
  },
  {
    name: 'cloudflare-out-dir',
    config: "build: { outDir: '../out' }",
    // `build.outDir` moves only the browser files of a Cloudflare build.
    server: 'client/dist/ssr',
    client: 'out/client',
  },
  {
    name: 'cloudflare-worker-out-dir',
    config: "environments: { void_worker: { build: { outDir: '../server' } } }",
    server: 'server',
    client: 'client/dist/client',
  },
  { name: 'node', target: 'node', server: 'client/dist/ssr', client: 'client/dist/client' },
  {
    name: 'node-static',
    target: 'node',
    output: 'static',
    server: 'client/dist/ssr',
    client: 'client/dist/client',
  },
  // The server finds the browser files beside its own folder, so a Node.js build has a fixed layout.
  {
    name: 'node-out-dir',
    target: 'node',
    output: 'static',
    config: "build: { outDir: '../out' }",
    server: 'client/dist/ssr',
    client: 'client/dist/client',
  },
  {
    name: 'node-ssr-out-dir',
    target: 'node',
    config: "environments: { ssr: { build: { outDir: '../server' } } }",
    server: 'client/dist/ssr',
    client: 'client/dist/client',
  },
];

let workspace: string;

async function write(path: string, source: string): Promise<void> {
  const file = join(workspace, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
}

async function writeVersion(name: string, version: string): Promise<void> {
  await write(
    `${name}/routes/api/version.ts`,
    `export const GET = () => new Response('${version}');\n`,
  );
  await write(`${name}/pages/index.tsx`, `export default () => <h1>Page ${version}</h1>;\n`);
}

const env = { ...process.env, VOID_INSPECTOR_PORT: 'false' };

/** Builds from the folder above the app. */
async function build(name: string, config = 'vite.config.ts'): Promise<void> {
  const { status, stdout, stderr } = await spawnAsync(
    process.execPath,
    [VP, 'build', '--config', `${name}/${config}`],
    { cwd: workspace, encoding: 'utf8', env },
  );
  expect(status, `${stdout}\n${stderr}`).toBe(0);
}

async function previewed(name: string): Promise<{ page: string; route: string }> {
  const { child, base } = await startServer(
    (port) =>
      spawnTestServer(
        process.execPath,
        [
          VP,
          'preview',
          '--config',
          `${name}/vite.config.ts`,
          '--host',
          '127.0.0.1',
          '--port',
          `${port}`,
          '--strictPort',
        ],
        { cwd: workspace, env },
      ),
    60_000,
  );
  try {
    const text = async (path: string) => (await fetch(`${base}${path}`)).text();
    return { page: await text('/'), route: await text('/api/version') };
  } finally {
    await killChild(child);
  }
}

const viteConfig = (config: string) =>
  [
    "import { join } from 'node:path';",
    "import { voidReact } from '@void/react/plugin';",
    "import { voidPlugin } from 'void';",
    '',
    'export default {',
    ...(config ? [`  ${config},`] : []),
    '  plugins: [voidReact(), voidPlugin({ root: import.meta.dirname })],',
    '};',
    '',
  ].join('\n');

beforeAll(async () => {
  const parent = join(REPO, 'playground-local', '.test-fixtures');
  await mkdir(parent, { recursive: true });
  workspace = await mkdtemp(join(parent, 'test-vite-root-'));
  await write('package.json', JSON.stringify({ private: true, type: 'module' }));
  await Promise.all(
    cases.map(async ({ name, target, output, config }) => {
      await write(`${name}/package.json`, JSON.stringify({ name, private: true, type: 'module' }));
      await write(`${name}/same-root.config.ts`, viteConfig(''));
      await write(
        `${name}/vite.config.ts`,
        viteConfig(`root: join(import.meta.dirname, 'client')${config ? `, ${config}` : ''}`),
      );
      await write(
        `${name}/void.config.ts`,
        `export default ${JSON.stringify({ target, output, worker: { compatibility_date: '2026-02-24' } })};\n`,
      );
      await write(`${name}/client/public/robots.txt`, `Files of ${name}\n`);
      const dependencies = join(workspace, name, 'node_modules');
      await mkdir(dependencies);
      await linkFixtureDependencies(
        join(REPO, 'playground', target ? 'node-app' : 'react-pages', 'node_modules'),
        dependencies,
        [],
      );
    }),
  );
});

afterAll(async () => {
  await rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

describe("a build with Vite's root in a folder of the app", () => {
  it.each(cases)('serves what the last $name build made', async (testCase) => {
    const { name, output, target } = testCase;
    const app = join(workspace, name);
    // An older build with Vite's root in the app's folder leaves files where nothing may read them.
    await writeVersion(name, 'older');
    await build(name, 'same-root.config.ts');

    for (const version of ['first', 'second']) {
      await writeVersion(name, version);
      await build(name);
      if (output) {
        const page = await readFile(join(app, testCase.client, 'index.html'), 'utf8');
        expect(page).toContain(`Page ${version}`);
      }
      const { page, route } = await previewed(name);
      expect(route).toBe(version);
      expect(page).toContain(`Page ${version}`);
    }
    expect(await pathExists(join(app, testCase.server, target ? 'app.js' : 'wrangler.json'))).toBe(
      true,
    );
    expect(await pathExists(join(app, testCase.client, 'robots.txt'))).toBe(true);
    if (target) {
      return;
    }

    // A test and a managed deploy read the output without the Vite config.
    const testApp = await createTestApp({ root: app });
    try {
      expect(await (await testApp.fetch('/api/version')).text()).toBe('second');
    } finally {
      await testApp.dispose();
    }
    if (!output) {
      const { assets } = await prepareDeployArtifact(app);
      expect(assets).toHaveProperty(['/robots.txt']);
    }
  });
});
