import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const workspaceRoot = join(import.meta.dirname, '..', '..', '..', '..');
const roots: Array<string> = [];
let playground: IsolatedPlayground;

beforeAll(() => {
  playground = createIsolatedPlayground(workspaceRoot, 'playground/kitchen-sink');
});

afterAll(() => {
  playground?.cleanup();
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// A module augmentation applies to the whole program, so each case gets its own project.
function typecheck(source: string) {
  const root = mkdtempSync(join(playground.root, '.tmp-context-variable-types-'));
  roots.push(root);
  writeFileSync(join(root, 'handler.ts'), source);
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      files: ['handler.ts'],
    }),
  );
  return spawnSync(
    process.execPath,
    [join(workspaceRoot, 'node_modules/tsrs/bin/tsrs'), '--project', root],
    { encoding: 'utf8' },
  );
}

const handlers = `
import { validator } from 'hono/validator';
import * as v from 'valibot';
import { defineHandler, defineMiddleware } from 'void';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<T extends true>(): void {}

const json = validator('json', (value: unknown) => ({ name: String(value) }));
const passThrough = defineMiddleware(async (_c, next) => {
  await next();
});
const leaf = defineHandler.withValidator({ query: v.object({ q: v.string() }) })(
  (_c, { query }) => ({ q: query.q }),
);
const composed = defineHandler(passThrough, json, leaf);
assert<Equal<typeof composed, typeof leaf>>();

export const GET = defineHandler(passThrough, (c) => {
  const requestId = c.get('requestId');
  assert<Equal<typeof requestId, unknown>>();
  c.set('requestId', 1);
  return null;
});
`;

describe('Hono context variables in a consumer project', () => {
  it('keeps defineHandler types and leaves c.get unchanged without an augmentation', () => {
    const result = typecheck(handlers);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it('keeps defineHandler types and types c.get with hono/secure-headers', () => {
    const result = typecheck(`
import { secureHeaders } from 'hono/secure-headers';
${handlers}
export const middleware = secureHeaders();
export const POST = defineHandler(passThrough, (c) => {
  const nonce = c.get('secureHeadersNonce');
  assert<Equal<typeof nonce, string | undefined>>();
  assert<Equal<typeof c.var.secureHeadersNonce, string | undefined>>();
  // @ts-expect-error the nonce is a string
  c.set('secureHeadersNonce', 1);
  return null;
});
`);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
});
