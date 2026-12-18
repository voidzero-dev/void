import type { ChildProcess } from 'node:child_process';
import { appendFile, mkdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

// The dev Worker transforms a module whose import cannot be resolved at that moment, such as a
// package an install has just removed or a file another editor has not written yet. Once the
// import resolves again, the next request must render without restarting the dev server.

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const HOME_TEXT = 'This is the React Pages playground.';

let fixture: IsolatedPlayground;
let child: ChildProcess | undefined;
let base: string;

async function write(path: string, content: string): Promise<void> {
  const file = join(fixture.root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function render(path: string): Promise<{ status: number; body: string }> {
  const response = await fetch(base + path);
  return { status: response.status, body: await response.text() };
}

beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, 'playground/react-pages');
  const server = await startServer(
    (port) => (child = spawnFixtureServer(fixture.root, 'dev', port)),
    60_000,
  );
  base = server.base;
  expect((await render('/')).body).toContain(HOME_TEXT);
}, 90_000);

afterAll(async () => {
  if (child) {
    await killChild(child);
  }
  await fixture?.cleanup();
});

it('renders again once a package removed during a transform is installed again', async () => {
  // An install replaces package links, so for a moment `@void/react` does not resolve.
  // `@void/react` is excluded from the optimizer, so the Worker resolves it from disk.
  // Both the layout and `\0virtual:void-islands-renderer` import it. Saving the layout does not
  // invalidate the virtual module, so this only passes if that importer recovers too.
  const link = join(fixture.root, 'node_modules', '@void', 'react');
  const target = await readlink(link);
  await rm(link);
  try {
    await appendFile(join(fixture.root, 'pages', 'layout.tsx'), '\n// saved during an install\n');
    await expect.poll(async () => (await render('/')).status, { timeout: 20_000 }).toBe(500);
  } finally {
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  }

  const next = await render('/');
  expect(next.body).toContain(HOME_TEXT);
  expect(next.status).toBe(200);
  expect((await render('/users')).status).toBe(200);
}, 60_000);

it('renders a page once a file it imports is written', async () => {
  await write(
    'pages/late-import.tsx',
    `import { LateWidget } from './_late-widget';

export default function LateImport() {
  return <LateWidget />;
}
`,
  );
  await expect
    .poll(async () => (await render('/late-import')).status, { timeout: 20_000 })
    .toBe(500);

  // Adding a file also reloads the Worker for the new route, which can fail a request in flight.
  await write('pages/_late-widget.tsx', 'export const LateWidget = () => <p>Late widget</p>;\n');
  await expect
    .poll(async () => (await render('/late-import')).body, { timeout: 15_000 })
    .toContain('Late widget');
  expect((await render('/late-import')).status).toBe(200);
}, 60_000);
