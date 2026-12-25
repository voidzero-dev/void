import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '../../../..');

it('hydrates a root catch-all page on the dev server', { timeout: 120_000 }, async () => {
  const fixture = await createIsolatedPlayground(repository, 'playground/solid-pages');
  onTestFinished(fixture.cleanup);
  await rm(join(fixture.root, 'middleware'), { recursive: true });
  await writeFile(
    join(fixture.root, 'pages/[...slug].tsx'),
    `import { createSignal } from 'solid-js';
export default function Page() {
  const [count, setCount] = createSignal(0);
  return <button onClick={() => setCount(count() + 1)}>Count {count()}</button>;
}
`,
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
});
