import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

describe('client package exports', () => {
  it('publishes framework-specific client subpaths', async () => {
    const packageJson = JSON.parse(
      await readFile(join(import.meta.dirname, '../../package.json'), 'utf8'),
    );

    for (const framework of ['react', 'vue', 'svelte', 'solid']) {
      expect(packageJson.exports[`./client/${framework}`]).toEqual({
        import: `./dist/runtime/client/${framework}.mjs`,
        require: `./dist/runtime/client/${framework}.mjs`,
        types: `./dist/runtime/client/${framework}.d.mts`,
      });
    }
  });
});
