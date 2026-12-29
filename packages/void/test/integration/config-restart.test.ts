import type { ChildProcess } from 'node:child_process';
import { cp, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

// A config can read more than the files it imports, such as an env file it opens itself. Vite
// restarts the dev server when an env file changes, and the restarted server must evaluate the
// config again rather than reuse the one the old server loaded.
// The config reads .env itself: neither Vite nor Void loads it into process.env, so
// process.env.SOURCE_DIR would stay unset before and after the restart.

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

let fixture: IsolatedPlayground;
let child: ChildProcess | undefined;
let base: string;
let output: () => string;

async function hello(): Promise<string> {
  const response = await fetch(`${base}/api/hello`);
  return response.text();
}

/** Vite restarts on its own; wait for the restarted server to answer from the new directory. */
async function helloAfterRestart(expected: string): Promise<string> {
  let body = '';
  for (let attempt = 0; attempt < 60 && !body.includes(expected); attempt++) {
    await delay(500);
    body = await hello().catch(() => '');
  }
  return body;
}

beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, 'playground/node-app');
  // Two source directories: the playground's own, and a copy whose route answers differently.
  await mkdir(join(fixture.root, 'one'));
  for (const dir of ['pages', 'routes']) {
    await rename(join(fixture.root, dir), join(fixture.root, 'one', dir));
    await cp(join(fixture.root, 'one', dir), join(fixture.root, 'two', dir), { recursive: true });
  }
  await writeFile(
    join(fixture.root, 'two', 'routes', 'api', 'hello.ts'),
    "import { defineHandler } from 'void';\n\nexport const GET = defineHandler((c) => c.json({ message: 'Hello from two/' }));\n",
  );
  await writeFile(join(fixture.root, '.env'), 'SOURCE_DIR=one\n');
  await writeFile(
    join(fixture.root, 'void.config.ts'),
    [
      "import { readFileSync } from 'node:fs';",
      "import { parseEnv } from 'node:util';",
      "import { defineConfig } from 'void/config';",
      '',
      "const { SOURCE_DIR } = parseEnv(readFileSync(new URL('./.env', import.meta.url), 'utf8'));",
      '',
      "export default defineConfig({ target: 'node', sourceDir: SOURCE_DIR });",
      '',
    ].join('\n'),
  );
  const server = await startServer(
    (port) => (child = spawnFixtureServer(fixture.root, 'dev', port)),
    60_000,
  );
  base = server.base;
  output = server.output;
}, 90_000);

afterAll(async () => {
  if (child) {
    await killChild(child);
  }
  await fixture?.cleanup();
});

it('evaluates the config again when an env file change restarts the dev server', async () => {
  expect(await hello()).toContain('Hello from Node.js!');

  await writeFile(join(fixture.root, '.env'), 'SOURCE_DIR=two\n');
  expect(await helloAfterRestart('Hello from two/'), output()).toContain('Hello from two/');
}, 60_000);

it('restarts the dev server when void.config.ts changes', async () => {
  await cp(join(fixture.root, 'one'), join(fixture.root, 'three'), { recursive: true });
  await writeFile(
    join(fixture.root, 'three', 'routes', 'api', 'hello.ts'),
    "import { defineHandler } from 'void';\n\nexport const GET = defineHandler((c) => c.json({ message: 'Hello from three/' }));\n",
  );
  await writeFile(
    join(fixture.root, 'void.config.ts'),
    "import { defineConfig } from 'void/config';\n\nexport default defineConfig({ target: 'node', sourceDir: 'three' });\n",
  );
  expect(await helloAfterRestart('Hello from three/'), output()).toContain('Hello from three/');
}, 60_000);

it('recovers when only a newly imported config dependency is fixed', async () => {
  const settings = join(fixture.root, 'settings.ts');
  await writeFile(settings, "throw new Error('Invalid settings');\n");
  await writeFile(
    join(fixture.root, 'void.config.ts'),
    "import { sourceDir } from './settings.ts';\nexport default { target: 'node', sourceDir };\n",
  );
  await expect.poll(output, { timeout: 15_000 }).toContain('server restart failed');
  expect(await hello()).not.toContain('Hello from two/');

  await writeFile(settings, "export const sourceDir = 'two';\n");
  expect(await helloAfterRestart('Hello from two/'), output()).toContain('Hello from two/');
}, 60_000);
