import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Manifest } from 'vite';
import { expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';

const workspace = join(import.meta.dirname, '../../../..');

it('builds a custom Worker entry named pages-client with shared plugins', async () => {
  const fixture = await createIsolatedPlayground(workspace, 'playground/react-pages');
  try {
    await writeFile(join(fixture.root, 'custom-entry.js'), 'console.log("custom Worker entry");');
    await writeFile(
      join(fixture.root, 'vite.config.ts'),
      `
import { voidReact } from '@void/react/plugin';
import { voidPlugin } from 'void';

export default {
  plugins: [voidPlugin(), voidReact()],
  builder: { sharedPlugins: true },
  environments: {
    void_worker: {
      build: { rollupOptions: { input: { 'pages-client': './custom-entry.js' } } },
    },
  },
};
`,
    );
    await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });

    const worker = JSON.parse(
      await readFile(join(fixture.root, 'dist/ssr/.vite/manifest.json'), 'utf8'),
    ) as Manifest;
    expect(worker['custom-entry.js']).toMatchObject({ file: 'pages-client.js', isEntry: true });
  } finally {
    await fixture.cleanup();
  }
});
