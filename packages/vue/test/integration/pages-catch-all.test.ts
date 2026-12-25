import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '../../../..');

const targets = ['node', 'cloudflare'] as const;

it.each(targets)(
  'hydrates a root catch-all page on the %s dev server',
  { timeout: 120_000 },
  async (target) => {
    const fixture = await createIsolatedPlayground(repository, 'playground/vue-pages');
    onTestFinished(fixture.cleanup);
    await rm(join(fixture.root, 'middleware'), { recursive: true });
    await Promise.all(
      Object.entries({
        'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ target: '${target}' });
`,
        // Vue imports the image from `public/` as a module.
        'public/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>',
        'pages/[...slug].vue': `<script setup>
import { ref } from 'vue';
const count = ref(0);
</script>
<template><button @click="count++">Count {{ count }}</button><img src="/logo.svg" /></template>
`,
      }).map(async ([file, source]) => {
        await mkdir(dirname(join(fixture.root, file)), { recursive: true });
        await writeFile(join(fixture.root, file), source);
      }),
    );
    const { base, child } = await startServer(
      (port) => spawnFixtureServer(fixture.root, 'dev', port),
      60_000,
    );
    onTestFinished(() => killChild(child));
    const browser = await chromium.launch();
    onTestFinished(() => browser.close());

    const page = await browser.newPage();
    await page.goto(`${base}/guide`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /^Count/ }).click({ timeout: 10_000 });
    await expect
      .poll(() => page.getByRole('button', { name: /^Count/ }).textContent())
      .toBe('Count 1');
  },
);
