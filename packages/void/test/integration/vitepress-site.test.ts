import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { toSlash } from 'pathslash';
import { describe, expect, it, onTestFinished } from 'vite-plus/test';
import { execFileAsync, spawnAsync } from '../../../../test/child-process.ts';
import {
  createPackageFixtureDir,
  killChild,
  linkFixtureDependencies,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const PACKAGE = join(import.meta.dirname, '../..');
const VITEPRESS = 'node_modules/vitepress/bin/vitepress.js';

/** A VitePress site in the project root with an API route, set up as docs/guide/app-types.md shows. */
async function siteFixture(files: Record<string, string> = {}): Promise<string> {
  const root = await createPackageFixtureDir(PACKAGE, 'vitepress-site-');
  onTestFinished(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  await mkdir(join(root, 'node_modules'));
  // The docs site installs both VitePress and Void.
  await linkFixtureDependencies(
    join(PACKAGE, '../../docs/node_modules'),
    join(root, 'node_modules'),
    [],
  );
  const site: Record<string, string> = {
    'package.json': JSON.stringify({ type: 'module' }),
    'index.md': '# Home\n',
    'about.md': '# About\n',
    'public/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
    'routes/api/hello.ts': `import { defineHandler } from 'void';

export const GET = defineHandler(() => ({ message: 'Hello from Void' }));
`,
    'void.config.ts': `import { defineConfig } from 'void/config';

export default defineConfig({
  inference: { appType: 'void', build: 'vitepress build && vite build' },
  routing: { notFound: '404-page' },
  worker: { compatibility_date: '2026-02-24' },
});
`,
    'vite.config.ts': `import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin()],
  publicDir: '.vitepress/dist',
});
`,
    ...files,
  };
  for (const [name, content] of Object.entries(site)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return root;
}

/** Starts a server in the fixture and returns its base URL. */
async function serve(root: string, command: string, args: Array<string>): Promise<string> {
  const { child, base } = await startServer(
    (port) =>
      spawnTestServer(
        command,
        [...args, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
        { cwd: root, env: { ...process.env, VOID_INSPECTOR_PORT: 'false' } },
      ),
    60_000,
  );
  onTestFinished(() => killChild(child));
  return base;
}

describe('a VitePress site with a Void backend', () => {
  it.each(['build', 'dev'])(
    'names the VitePress setting when vitepress %s loads voidPlugin()',
    async (command) => {
      const root = await siteFixture();
      const result = await spawnAsync(process.execPath, [VITEPRESS, command], {
        cwd: root,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain(
        'set `vite: { configFile: false }` in your VitePress config',
      );
    },
  );

  it('serves the site and its API with the setup from the guide', async () => {
    const root = await siteFixture({
      '.vitepress/config.ts': `import { defineConfig } from 'vitepress';

export default defineConfig({
  vite: { configFile: false },
});
`,
    });
    await execFileAsync(process.execPath, [VITEPRESS, 'build'], { cwd: root, stdio: 'pipe' });
    await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
    const base = await serve(root, 'vp', ['preview']);

    const home = await (await fetch(base)).text();
    const assets = [...home.matchAll(/(?:href|src)="(\/assets\/[^"]+\.(?:css|js))"/g)];
    const urls = assets.map(([, url]) => url);
    expect(urls).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\/assets\/app\..+\.js$/),
        expect.stringMatching(/^\/assets\/style\..+\.css$/),
      ]),
    );
    // A missing file would answer with an HTML page.
    for (const url of [...urls, '/logo.svg']) {
      const response = await fetch(base + url);
      expect(response.status, url).toBe(200);
      expect(response.headers.get('content-type'), url).toMatch(/javascript|css|svg/);
    }
    expect(await (await fetch(`${base}/about`)).text()).toContain('<h1 id="about"');
    expect(await (await fetch(`${base}/api/hello`)).json()).toEqual({ message: 'Hello from Void' });
    const missing = await fetch(`${base}/missing`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('<title>404 | VitePress</title>');
  });

  // The next three load the guide's `publicDir` into VitePress, where Void's plugins do no harm.
  it("keeps the site's files in VitePress's dev server with a Node target", async () => {
    const root = await siteFixture({
      '.vitepress/dist/about.html': 'A page from the last build',
      'void.config.ts': `import { defineConfig } from 'void/config';

export default defineConfig({ target: 'node' });
`,
    });
    const base = await serve(root, process.execPath, [VITEPRESS, 'dev']);

    for (const page of ['/', '/about.html']) {
      const html = await (await fetch(base + page)).text();
      expect(html, page).toContain('/@vite/client');
    }
    const logo = await fetch(`${base}/logo.svg`);
    expect(logo.headers.get('content-type')).toContain('svg');
    expect(await (await fetch(`${base}/api/hello`)).json()).toEqual({ message: 'Hello from Void' });
  });

  it.each([
    [
      'the build beside a framework with its own adapter',
      { 'package.json': JSON.stringify({ type: 'module', dependencies: { astro: '*' } }) },
      [expect.stringMatching(/^assets\/app\..+\.js$/)],
    ],
    [
      "a build in VitePress's MPA mode",
      { '.vitepress/config.ts': 'export default { mpa: true };' },
      [],
    ],
  ])("keeps the site's files in %s", async (_, project, scripts) => {
    const root = await siteFixture(project);
    await execFileAsync(process.execPath, [VITEPRESS, 'build'], { cwd: root, stdio: 'pipe' });

    const files = await readdir(join(root, '.vitepress/dist'), { recursive: true });
    expect(files.map(toSlash)).toEqual(
      expect.arrayContaining([
        'about.html',
        'logo.svg',
        expect.stringMatching(/^assets\/style\..+\.css$/),
        ...scripts,
      ]),
    );
  });
});
