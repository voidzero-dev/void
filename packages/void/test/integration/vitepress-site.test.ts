import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createPackageFixtureDir,
  killChild,
  linkFixtureDependencies,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const PACKAGE = join(import.meta.dirname, '../..');

/** "Adding a backend to a static site" in docs/guide/app-types.md, for a site in the project root. */
const FILES = {
  'package.json': JSON.stringify({ type: 'module' }),
  'index.md': '# Home\n',
  'about.md': '# About\n',
  'public/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
  '.vitepress/config.ts': `import { defineConfig } from 'vitepress';

export default defineConfig({
  vite: { configFile: false },
});
`,
  'routes/api/hello.ts': `import { defineHandler } from 'void';

export const GET = defineHandler(() => ({ message: 'Hello from Void' }));
`,
  'void.config.ts': `import { defineConfig } from 'void/config';

export default defineConfig({
  inference: {
    appType: 'void',
    build: 'vitepress build && vite build',
  },
});
`,
  'vite.config.ts': `import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin()],
  publicDir: '.vitepress/dist',
});
`,
};

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
};

it('serves a VitePress site in the project root together with its API', async () => {
  const root = await createPackageFixtureDir(PACKAGE, 'vitepress-site-');
  onTestFinished(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  for (const [name, content] of Object.entries(FILES)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  // The docs site installs both VitePress and Void.
  const installed = join(PACKAGE, '../../docs/node_modules');
  await mkdir(join(root, 'node_modules'));
  await linkFixtureDependencies(installed, join(root, 'node_modules'), []);

  const vitepress = join(root, 'node_modules/vitepress/bin/vitepress.js');
  await execFileAsync(process.execPath, [vitepress, 'build'], { cwd: root, stdio: 'pipe' });
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  const { child, base } = await startServer(
    (port) =>
      spawnTestServer(
        'vp',
        ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
        { cwd: root, env: { ...process.env, VOID_INSPECTOR_PORT: 'false' } },
      ),
    60_000,
  );
  onTestFinished(() => killChild(child));

  const page = await (await fetch(`${base}/about`)).text();
  expect(page).toContain('<h1 id="about"');
  const links = page.matchAll(/(?:href|src)="(\/assets\/[^"]+\.(?:css|js))"/g);
  const linked = Array.from(links, ([, path]) => path);
  expect(linked.map((path) => extname(path))).toEqual(expect.arrayContaining(['.css', '.js']));
  // The Worker answers a missing file with the home page.
  for (const path of [...linked, '/logo.svg']) {
    const { headers } = await fetch(base + path);
    expect(headers.get('content-type'), path).toContain(CONTENT_TYPES[extname(path)]);
  }
  expect(await (await fetch(`${base}/api/hello`)).json()).toEqual({ message: 'Hello from Void' });
});
