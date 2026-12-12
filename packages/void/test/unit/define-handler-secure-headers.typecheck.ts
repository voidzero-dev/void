// `hono/secure-headers` adds `secureHeadersNonce` to Hono's `ContextVariableMap`.
// The augmentation applies to every file in the program, so this import also
// covers the other typecheck tests in this package.
import type {} from 'hono/secure-headers';
import { validator } from 'hono/validator';
import { describe, expectTypeOf, it } from 'vite-plus/test';
import { z } from 'zod';
import { defineHandler, defineMiddleware } from '../../src/runtime/handler/index.ts';
import type { TypedHandler } from '../../src/runtime/handler/index.ts';

const json = validator('json', (value: unknown) => ({ name: String(value) }));
const passThrough = defineMiddleware(async (_c, next) => {
  await next();
});

describe('defineHandler with hono/secure-headers in the program', () => {
  it('keeps a typed withValidator leaf after a validator', () => {
    const leaf = defineHandler.withValidator({ query: z.object({ q: z.string() }) })(
      (_c, { query }) => ({ q: query.q }),
    );

    expectTypeOf(defineHandler(passThrough, json, leaf)).toEqualTypeOf<
      TypedHandler<{ query: z.ZodObject<{ q: z.ZodString }> }, { q: string }>
    >();
  });

  it('types the nonce read from the context', () => {
    defineHandler(passThrough, (c) => {
      expectTypeOf(c.get('secureHeadersNonce')).toEqualTypeOf<string | undefined>();
      expectTypeOf(c.var.secureHeadersNonce).toEqualTypeOf<string | undefined>();
      return null;
    });
  });
});
