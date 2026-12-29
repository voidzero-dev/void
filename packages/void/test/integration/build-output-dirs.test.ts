import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { toSlash } from 'pathslash';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import {
  killChild,
  linkFixtureDependencies,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { readBuildOutputDirs } from '../../src/cli/build-output-dir.ts';
import { runDeploy } from '../../src/cli/deploy.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { prepareDeployArtifact } from '../../src/deploy.ts';
import { createTestApp } from '../../src/testing/app.ts';
import { captureOutput } from '../helpers/cli-command.ts';
import { startFakePlatform, successScenario } from '../helpers/fake-platform.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

const REPO = join(import.meta.dirname, '..', '..', '..', '..');
const VP = join(REPO, 'node_modules', 'vite-plus', 'bin', 'vp');

type OutputCase = {
  name: string;
  target?: 'node';
  output?: 'static';
  /** What moves the output in the Vite config. */
  config: string;
  /** Where the Worker or server goes, from the app's folder. */
  server: string;
  /** Where the browser files go, from the app's folder. */
  client: string;
};

const cases: Array<OutputCase> = [
  {
    name: 'cloudflare',
    config: "build: { outDir: 'out' }",
    // `build.outDir` moves only the browser files of a Cloudflare build.
    server: 'dist/ssr',
    client: 'out/client',
  },
  {
    name: 'cloudflare-static',
    output: 'static',
    config: "build: { outDir: 'out' }",
    server: 'dist/ssr',
    client: 'out/client',
  },
  {
    // Around the folder where a build puts its files without the option.
    name: 'cloudflare-nested',
    output: 'static',
    config: "build: { outDir: 'dist/client' }",
    server: 'dist/ssr',
    client: 'dist/client/client',
  },
  {
    name: 'cloudflare-worker',
    config: "environments: { void_worker: { build: { outDir: 'server' } } }",
    server: 'server',
    client: 'dist/client',
  },
  // The server finds the browser files beside its own folder, so a Node.js build has a fixed layout.
  {
    name: 'node-static',
    target: 'node',
    output: 'static',
    config: "build: { outDir: 'out' }",
    server: 'dist/ssr',
    client: 'dist/client',
  },
  {
    name: 'node-server',
    target: 'node',
    config: "environments: { ssr: { build: { outDir: 'server' } } }",
    server: 'dist/ssr',
    client: 'dist/client',
  },
  {
    name: 'node-client',
    target: 'node',
    config: "environments: { client: { build: { outDir: 'dist' } } }",
    server: 'dist/ssr',
    client: 'dist/client',
  },
];

let workspace: string;

async function write(path: string, source: string): Promise<void> {
  const file = join(workspace, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
}

async function writeVersion(name: string, version: string, { pages = true } = {}): Promise<void> {
  await write(
    `${name}/routes/api/version.ts`,
    `export const GET = () => new Response('${version}');\n`,
  );
  if (pages) {
    await write(`${name}/pages/index.tsx`, `export default () => <h1>Page ${version}</h1>;\n`);
  }
}

const env = { ...process.env, VOID_INSPECTOR_PORT: 'false' };

const runBuild = (name: string, config: string) =>
  spawnAsync(process.execPath, [VP, 'build', '--config', config], {
    cwd: join(workspace, name),
    encoding: 'utf8',
    env,
  });

async function build(name: string, config = 'vite.config.ts'): Promise<void> {
  const { status, stdout, stderr } = await runBuild(name, config);
  expect(status, `${stdout}\n${stderr}`).toBe(0);
}

async function previewed(name: string): Promise<{ page: string; route: string }> {
  const { child, base } = await startServer(
    (port) =>
      spawnTestServer(
        process.execPath,
        [VP, 'preview', '--host', '127.0.0.1', '--port', `${port}`, '--strictPort'],
        { cwd: join(workspace, name), env },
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

const viteConfig = (config: string, plugins = 'voidReact(), voidPlugin()') =>
  [
    "import { voidReact } from '@void/react/plugin';",
    "import { voidPlugin } from 'void';",
    '',
    'export default {',
    ...(config ? [`  ${config},`] : []),
    `  plugins: [${plugins}],`,
    '};',
    '',
  ].join('\n');

async function linkDependencies(name: string, playground: string): Promise<void> {
  const dependencies = join(workspace, name, 'node_modules');
  await mkdir(dependencies);
  await linkFixtureDependencies(
    join(REPO, 'playground', playground, 'node_modules'),
    dependencies,
    [],
  );
}

beforeAll(async () => {
  const parent = join(REPO, 'playground-local', '.test-fixtures');
  await mkdir(parent, { recursive: true });
  workspace = await mkdtemp(join(parent, 'test-build-output-'));
  await Promise.all(
    cases.map(async ({ name, target, output, config }) => {
      await write(`${name}/package.json`, JSON.stringify({ name, private: true, type: 'module' }));
      await write(`${name}/default.config.ts`, viteConfig(''));
      await write(`${name}/vite.config.ts`, viteConfig(config));
      await write(
        `${name}/void.config.ts`,
        `export default ${JSON.stringify({ target, output, worker: { compatibility_date: '2026-02-24' } })};\n`,
      );
      await write(`${name}/public/robots.txt`, `Files of ${name}\n`);
      await linkDependencies(name, target ? 'node-app' : 'react-pages');
    }),
  );
});

afterAll(async () => {
  await rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

describe('a build whose Vite config moves the output', () => {
  it.each(cases)('serves what the last $name build made', async (testCase) => {
    const { name, output, target } = testCase;
    const app = join(workspace, name);
    // An older build in the default folders, which nothing may read.
    await writeVersion(name, 'older');
    await build(name, 'default.config.ts');

    await writeVersion(name, 'newer');
    await build(name);
    if (output) {
      const page = await readFile(join(app, testCase.client, 'index.html'), 'utf8');
      expect(page).toContain('Page newer');
    }
    const { page, route } = await previewed(name);
    expect(route).toBe('newer');
    expect(page).toContain('Page newer');
    expect(await pathExists(join(app, testCase.server, target ? 'app.js' : 'wrangler.json'))).toBe(
      true,
    );
    expect(await pathExists(join(app, testCase.client, 'robots.txt'))).toBe(true);
    expect(readBuildOutputDirs(app)).toEqual({
      serverDir: `${toSlash(app)}/${testCase.server}`,
      clientDir: `${toSlash(app)}/${testCase.client}`,
    });
    if (target) {
      return;
    }

    const testApp = await createTestApp({ root: app });
    try {
      expect(await (await testApp.fetch('/api/version')).text()).toBe('newer');
    } finally {
      await testApp.dispose();
    }
    // A deploy reads the output without the Vite config.
    if (!output) {
      const { assets, artifact } = await prepareDeployArtifact(app);
      const { file } = Object.values(
        JSON.parse(
          await readFile(join(app, testCase.client, '.vite', 'manifest.json'), 'utf8'),
        ) as Record<string, { file: string }>,
      )[0];
      expect(assets).toHaveProperty([`/${file}`]);
      const worker = Object.values(artifact.workerFiles ?? {})
        .map((content) => Buffer.from(content, 'base64').toString())
        .join('\n');
      expect(worker).toContain('Page newer');
      expect(worker).not.toContain('Page older');

      const [server, client] = [testCase.server, testCase.client].map((dir) => join(app, dir));
      for (const dir of [server, client]) {
        await rename(dir, `${dir}-gone`);
        await expect(prepareDeployArtifact(app)).rejects.toThrow(
          'they are gone. Build the app again',
        );
        await rename(`${dir}-gone`, dir);
      }
      if (testCase.server === 'dist/ssr') {
        // As a CI artifact has it, which leaves out hidden folders.
        for (const hidden of ['.void', '.wrangler']) {
          await rm(join(app, hidden), { recursive: true, force: true });
        }
        expect((await prepareDeployArtifact(app)).assets).toHaveProperty([`/${file}`]);
      }
    }
  });

  it("stops before a build puts the server's code in the client folder", async () => {
    await writeVersion('cloudflare', 'overlap');
    await build('cloudflare', 'default.config.ts');
    await write(
      'cloudflare/overlap.config.ts',
      viteConfig("environments: { client: { build: { outDir: 'dist' } } }"),
    );
    const { status, stdout, stderr } = await runBuild('cloudflare', 'overlap.config.ts');
    expect(stripVTControlCharacters(stdout + stderr)).toContain(
      'The Vite config puts the browser files in dist/ and the server code in dist/ssr/',
    );
    expect(status).not.toBe(0);
    expect(await pathExists(join(workspace, 'cloudflare/dist/ssr'))).toBe(true);
  });

  // An older Void leaves the same files, so this is also what its builds do.
  it.each(['cloudflare', 'cloudflare-worker'])(
    'deploys only the last build after the config of the %s app moves the output back',
    async (name) => {
      const app = join(workspace, name);
      await writeVersion(name, 'moved-out');
      await write(`${name}/public/removed.txt`, 'removed');
      await build(name);
      expect((await prepareDeployArtifact(app)).assets).toHaveProperty(['/removed.txt']);

      // Only an API is left, so the build has no browser files that could be newer.
      await rm(join(app, 'public'), { recursive: true });
      await rm(join(app, 'pages'), { recursive: true });
      await writeVersion(name, 'api-only', { pages: false });
      await build(name, 'default.config.ts');
      const { assets, artifact } = await prepareDeployArtifact(app);
      expect(assets).not.toHaveProperty(['/removed.txt']);
      const worker = Object.values(artifact.workerFiles ?? {})
        .map((content) => Buffer.from(content, 'base64').toString())
        .join('\n');
      expect([worker.includes('api-only'), worker.includes('moved-out')]).toEqual([true, false]);

      // The folder for its browser files is empty, which isn't the same as gone.
      await build(name);
      expect((await prepareDeployArtifact(app)).assets).not.toHaveProperty(['/removed.txt']);
    },
  );

  it('deploys the SPA that it just built', async () => {
    const app = join(workspace, 'spa');
    await write(
      'spa/package.json',
      JSON.stringify({
        name: 'spa',
        private: true,
        type: 'module',
        scripts: { build: `node ${JSON.stringify(VP)} build` },
        devDependencies: { vite: '*', void: '*' },
      }),
    );
    await write('spa/index.html', '<script type="module" src="/main.ts"></script>\n');
    await write('spa/main.ts', "document.body.textContent = 'SPA';\n");
    await write(
      'spa/void.config.ts',
      "export default { worker: { compatibility_date: '2026-02-24' } };\n",
    );
    await write('spa/default.config.ts', viteConfig('', 'voidPlugin()'));
    await write('spa/vite.config.ts', viteConfig("build: { outDir: 'out' }", 'voidPlugin()'));
    await linkDependencies('spa', 'react-pages');
    await write('spa/public/older.txt', 'older');
    await build('spa', 'default.config.ts');
    await rm(join(app, 'public', 'older.txt'));
    await write('spa/public/newer.txt', 'newer');

    const platform = await startFakePlatform({ scenario: successScenario(), timeScale: 0.01 });
    onTestFinished(() => platform.close());
    vi.stubEnv('VOID_TOKEN', 'fake-token');
    vi.stubEnv('VOID_API_URL', platform.url);
    const output = captureOutput();
    onTestFinished(() => {
      output.restore();
      vi.unstubAllEnvs();
    });
    savePlatformConnection({
      accountId: null,
      apiUrl: platform.url,
      applicationDomain: 'void.test',
      displayName: 'Fake platform',
      installationId: null,
      kind: 'connected',
      proxyUrl: platform.url,
    });
    await write(
      'spa/.void/project.json',
      JSON.stringify({
        projectId: platform.projectId,
        slug: platform.projectSlug,
        platformUrl: platform.url,
      }),
    );

    await runDeploy(app);

    expect(stripVTControlCharacters(output.output())).toContain('Successfully deployed');
    const deployed = JSON.stringify(platform.deployRequests.at(-1));
    expect(deployed).toContain('/newer.txt');
    expect(deployed).not.toContain('/older.txt');
  });
});
