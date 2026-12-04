import { parseSync } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import { transformWorkerRequireBundle } from '../../src/cli/worker-require-transform.ts';

const shim = 'var __voidRequire = (id) => { throw new Error(id); };';

describe('PostgreSQL migration bundle transform', () => {
  it('replaces parsed require nodes across output formatting variants', () => {
    const source = `import { createRequire } from 'node:module';
var __require = /* bundler annotation */ (() => createRequire(import.meta.url))();
const value = __require ( 'pgpass' );`;
    const transformed = transformWorkerRequireBundle(source, 'bundle.mjs', shim, 'PostgreSQL');
    expect(transformed).toContain('const value = __voidPgpassNoop;');
    expect(transformed).toContain(shim);
    expect(transformed).not.toContain('createRequire');
    expect(() => parseSync('bundle.mjs', transformed)).not.toThrow();
  });

  it('fails closed when the emitted require shape changes', () => {
    expect(() =>
      transformWorkerRequireBundle(
        'const x = createRequire(import.meta.url);',
        'bundle.mjs',
        shim,
        'PostgreSQL',
      ),
    ).toThrow('Could not locate the generated require binding');
  });

  it('preserves the lazy Rolldown require and replaces lazy pgpass calls', () => {
    const source = `import { createRequire as __createRequire } from 'node:module';
function __require() {
  const require = __createRequire(import.meta.url);
  __require = () => require;
  return require;
}
const events = (/* @__PURE__ */ __require())('node:events');
const pgpass = (/* @__PURE__ */ __require())('pgpass');`;
    const transformed = transformWorkerRequireBundle(source, 'bundle.mjs', shim, 'PostgreSQL');
    expect(transformed).toContain('function __require() { return __voidRequire; }');
    expect(transformed).toContain("__require())('node:events')");
    expect(transformed).toContain('const pgpass = __voidPgpassNoop;');
    expect(transformed).not.toContain('createRequire');
    expect(() => parseSync('bundle.mjs', transformed)).not.toThrow();
  });

  it('leaves unrelated bundles untouched', () => {
    const source = 'export const value = 1;';
    expect(transformWorkerRequireBundle(source, 'bundle.mjs', shim, 'PostgreSQL')).toBe(source);
  });
});
