import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

describe('client package exports', () => {
  it('publishes framework-specific client subpaths', () => {
    const packageJson = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'),
    );

    for (const framework of ['react', 'vue', 'svelte', 'solid']) {
      expect(packageJson.exports[`./client/${framework}`]).toEqual({
        import: `./dist/runtime/client/${framework}.mjs`,
        require: `./dist/runtime/client/${framework}.mjs`,
        types: `./dist/runtime/client/${framework}.d.mts`,
      });
    }
  });

  it('publishes void/image without image generation for browsers', () => {
    const packageJson = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'),
    );
    const entry = (file: string) => ({
      import: `./dist/runtime/image/${file}`,
      require: `./dist/runtime/image/${file}`,
    });

    expect(packageJson.exports['./image']).toEqual({
      types: './dist/runtime/image/index.d.mts',
      workerd: entry('index.mjs'),
      worker: entry('index.mjs'),
      browser: entry('client.mjs'),
      default: entry('index.mjs'),
    });
    expect(packageJson.imports['#self/image']).toBe('./dist/runtime/image/index.mjs');
    expect(packageJson.imports['#self/image-client']).toBe('./dist/runtime/image/client.mjs');
  });
});
