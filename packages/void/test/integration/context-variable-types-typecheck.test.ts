import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const workspaceRoot = join(import.meta.dirname, '..', '..', '..', '..');
const roots: Array<string> = [];
let playground: IsolatedPlayground;

beforeAll(async () => {
  playground = await createIsolatedPlayground(workspaceRoot, 'playground/kitchen-sink');
});

afterAll(async () => {
  await playground?.cleanup();
});

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

// A module augmentation applies to the whole program, so each case gets its own project.
async function typecheck(source: string) {
  const root = await mkdtemp(join(playground.root, '.tmp-context-variable-types-'));
  roots.push(root);
  await writeFile(join(root, 'handler.ts'), source);
  await writeFile(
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
  return await spawnAsync(
    process.execPath,
    [join(workspaceRoot, 'node_modules/tsrs/bin/tsrs'), '--project', root],
    { encoding: 'utf8' },
  );
}

const helpers = `
import { defineHandler, defineMiddleware } from 'void';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<T extends true>(): void {}

const passThrough = defineMiddleware(async (_c, next) => {
  await next();
});
`;

const handlers = `
import { validator } from 'hono/validator';
import * as v from 'valibot';
${helpers}
const json = validator('json', (value: unknown) => ({ name: String(value) }));
const leaf = defineHandler.withValidator({ query: v.object({ q: v.string() }) })(
  (_c, { query }) => ({ q: query.q }),
);
const composed = defineHandler(passThrough, json, leaf);
assert<Equal<typeof composed, typeof leaf>>();

export const GET = defineHandler(passThrough, (c) => {
  const traceId = c.get('traceId');
  assert<Equal<typeof traceId, unknown>>();
  c.set('traceId', 1);
  return null;
});
`;

describe('Hono context variables in a consumer project', () => {
  it('keeps defineHandler types and leaves c.get unchanged without an augmentation', async () => {
    const result = await typecheck(handlers);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it('keeps defineHandler types and types c.get with hono/secure-headers', async () => {
    const result = await typecheck(`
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

  it("keeps the app's type for a variable that Hono also declares", async () => {
    const result = await typecheck(`
import { requestId } from 'hono/request-id';
${helpers}
declare module 'void' {
  interface CloudContextVariables {
    requestId: string | null;
  }
}
export const middleware = requestId();
export const PUT = defineHandler(passThrough, (c) => {
  c.set('requestId', c.req.header('x-request-id') ?? null);
  const id = c.get('requestId');
  assert<Equal<typeof id, string | null>>();
  // @ts-expect-error the id may be null
  c.get('requestId').toUpperCase();
  return null;
});
`);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
});
