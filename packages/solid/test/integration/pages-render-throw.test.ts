import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '../../../..');

const throwingPage = `export default function BrokenPage() {
  throw new Error('page failed');
}
`;

const files = {
  'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ target: 'node' });
`,
  'pages/index.tsx': `export default function HomePage() {
  return <h1>Home page</h1>;
}
`,
  'pages/broken.tsx': throwingPage,
  'pages/broken-island.island.tsx': throwingPage,
  'pages/pending.tsx': `import { createResource, Suspense } from 'solid-js';

export default function PendingPage() {
  const [never] = createResource(() => new Promise<string>(() => {}));
  return <Suspense fallback={<p>waiting</p>}>{never()}</Suspense>;
}
`,
  // Loaded before the built server, so a render's 30 second limit passes in half a second.
  'short-render-timeout.mjs': `const start = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) =>
  start(callback, delay === 30_000 ? 500 : delay, ...args);
`,
};

describe('a Solid page that throws during server rendering on Node', () => {
  let fixture: IsolatedPlayground;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(repository, 'playground/solid-pages');
    const nodeServer = join(fixture.root, 'node_modules/@hono/node-server');
    await mkdir(dirname(nodeServer), { recursive: true });
    await symlink(
      await realpath(join(repository, 'playground/node-app/node_modules/@hono/node-server')),
      nodeServer,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await Promise.all(
      ['db', 'middleware', 'pages', 'routes'].map(async (path) => {
        await rm(join(fixture.root, path), { recursive: true, force: true });
      }),
    );
    for (const [path, contents] of Object.entries(files)) {
      await mkdir(dirname(join(fixture.root, path)), { recursive: true });
      await writeFile(join(fixture.root, path), contents);
    }
    await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
  }, 120_000);

  afterAll(async () => {
    await fixture?.cleanup();
  });

  it.each(['/broken', '/broken-island'])('keeps serving after %s', async (path) => {
    const { base, child, output } = await startServer(
      (port) =>
        spawnTestServer(
          process.execPath,
          ['--import', './short-render-timeout.mjs', 'dist/ssr/index.js'],
          { cwd: fixture.root, env: { ...process.env, PORT: String(port) } },
        ),
      30_000,
    );
    try {
      expect((await fetch(base + path)).status).toBe(500);

      // This render starts later and takes the whole limit, so the first one's has passed too.
      const pending = await fetch(`${base}/pending`).catch((error: unknown) => {
        throw new Error(`The server stopped:\n${output()}`, { cause: error });
      });
      expect(pending.status).toBe(500);
      expect(output()).toContain('renderToString timed out');

      const home = await fetch(base);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain('Home page');
    } finally {
      await killChild(child);
    }
  });
});
