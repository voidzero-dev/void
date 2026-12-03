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

  it('publishes the Worker- and browser-safe image core', () => {
    const packageJson = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../package.json'), 'utf-8'),
    );

    expect(packageJson.exports['./image']).toEqual({
      types: './dist/runtime/image/index.d.mts',
      import: './dist/runtime/image/index.mjs',
      require: './dist/runtime/image/index.mjs',
    });
    expect(packageJson.imports['#self/runtime/image/optimize']).toBe(
      './dist/runtime/image/optimize/index.mjs',
    );
  });
});
