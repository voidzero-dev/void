import type { ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { launchPagesBrowser } from '../../../../test/pages-browser.ts';
import {
  registerPageReplacementTests,
  writeConfirmLeaveFixture,
} from '../../../../test/pages-leave-contract.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
let fixture: IsolatedPlayground;
let browser: Browser;
let child: ChildProcess | undefined;
let base: string;

// Async mode is a compiler setting for the whole app. With it, Svelte keeps the previous page on
// screen while the next one awaits.
beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, 'playground/svelte-pages');
  const config = join(fixture.root, 'vite.config.ts');
  const source = await readFile(config, 'utf8');
  const asyncMode = source.replace(
    'voidSvelte({',
    'voidSvelte({ svelte: { compilerOptions: { experimental: { async: true } } },',
  );
  expect(asyncMode).not.toBe(source);
  await writeFile(config, asyncMode);
  await writeConfirmLeaveFixture(fixture.root, 'svelte', { svelteAsyncMode: true });
  await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
  const server = await startServer(
    (port) => (child = spawnFixtureServer(fixture.root, 'preview', port)),
    30_000,
  );
  base = server.base;
  browser = await launchPagesBrowser();
});

afterAll(async () => {
  await browser?.close();
  if (child) {
    await killChild(child);
  }
  await fixture?.cleanup();
});

describe.concurrent('svelte async mode', { retry: 2 }, () => {
  registerPageReplacementTests({
    keepsPage: true,
    getBase: () => base,
    async newPage(): Promise<Page> {
      const page = await (await browser.newContext()).newPage();
      page.setDefaultTimeout(10_000);
      return page;
    },
    async waitForHydration(page) {
      await page.waitForSelector('#app[data-hydrated="true"]');
    },
  });
});
