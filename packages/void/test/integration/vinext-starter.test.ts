import type { ChildProcess } from 'node:child_process';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { generateStarterMigration } from '../../src/cli/init.ts';
import { createVinextStarterTemplate } from '../../src/cli/template-vinext.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** Submits the starter's form as a browser without JavaScript would. */
async function addMessage(base: string, text: string): Promise<Response> {
  const html = await (await fetch(`${base}/`)).text();
  const actionField = /name="(\$ACTION_ID_[^"]+)"/.exec(html)?.[1];
  expect(actionField, html.slice(0, 500)).toBeDefined();
  const body = new FormData();
  body.set(actionField!, '');
  body.set('text', text);
  return fetch(`${base}/`, { method: 'POST', body });
}

// `void init --framework vinext --starter sqlite` writes these files and generates the migration.
describe('vinext starter', () => {
  let fixture: IsolatedPlayground;

  beforeAll(async () => {
    // The vinext playground's installed dependencies, with the starter's files in place of its app.
    fixture = await createIsolatedPlayground(ROOT, 'playground/vinext-app');
    await Promise.all(
      (await readdir(fixture.root)).map(async (entry) => {
        if (entry !== 'node_modules' && entry !== 'package.json') {
          await rm(join(fixture.root, entry), { recursive: true, force: true });
        }
      }),
    );
    const starter = createVinextStarterTemplate({
      starterMode: 'sqlite',
      voidPackageSpec: 'workspace:*',
    });
    await Promise.all(
      Object.entries(starter.files).map(async ([path, content]) => {
        await mkdir(dirname(join(fixture.root, path)), { recursive: true });
        await writeFile(join(fixture.root, path), content);
      }),
    );
    await generateStarterMigration(fixture.root, 'sqlite');
  }, 60_000);

  afterAll(async () => {
    await fixture?.cleanup();
  });

  describe.each(['dev', 'preview'] as const)('%s', (mode) => {
    let server: StartedServer;
    let child: ChildProcess | undefined;

    beforeAll(async () => {
      if (mode === 'preview') {
        const build = await spawnAsync('vp', ['build'], {
          cwd: fixture.root,
          encoding: 'utf8',
          env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
        });
        expect(build.status, `${build.stdout}${build.stderr}`).toBe(0);
      }
      server = await startServer(
        (port) =>
          (child = spawnTestServer(
            'vp',
            [mode, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
            { cwd: fixture.root, env: { ...process.env, VOID_INSPECTOR_PORT: 'false' } },
          )),
        60_000,
        { expectBody: 'Welcome to Void' },
      );
    }, 180_000);

    afterAll(async () => {
      if (child) {
        await killChild(child);
      }
    });

    it('lists messages from D1 and adds one with the server action', async () => {
      const text = `Hello from ${mode}`;
      expect(await (await fetch(`${server.base}/`)).text()).not.toContain(text);

      const response = await addMessage(server.base, text);
      expect(response.status, await response.text()).toBe(200);

      expect(await (await fetch(`${server.base}/`)).text()).toContain(`<strong>${text}</strong>`);
    });

    it('serves the API route and public assets', async () => {
      const api = await fetch(`${server.base}/api/hello`);
      expect(await api.json()).toEqual({
        message: 'Hello from Void',
        framework: 'vinext',
        database: 'D1',
      });
      expect((await fetch(`${server.base}/void.svg`)).status).toBe(200);
    });
  });
});
