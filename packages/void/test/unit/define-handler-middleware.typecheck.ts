import { Hono } from 'hono';
import type { MiddlewareHandler, Next } from 'hono';
import { createMiddleware } from 'hono/factory';
import { validator } from 'hono/validator';
import { describe, expectTypeOf, it } from 'vite-plus/test';
import type { RouteUrlInput } from 'void/routes';
import { z } from 'zod';
import { basicAuth, defineHandler, defineMiddleware } from '../../src/runtime/handler/index.ts';
import type { CloudContext, CloudEnv } from '../../src/runtime/handler/index.ts';

declare const enabled: boolean;
declare function wrap<T extends (c: CloudContext, next: Next) => unknown>(wrapped: T): T;

const body = z.object({ name: z.string() });
const json = validator('json', (value, c) => {
  const result = body.safeParse(value);
  if (!result.success) {
    return c.json({ issues: result.error.issues }, 400);
  }
  return result.data;
});
const jsonId = validator('json', (value: unknown) => ({ id: Number(value) }));
const query = validator('query', (value) => ({ page: Number(value.page) }));
const sort = validator('query', () => ({ sort: 'asc' as const }));
const passThrough = defineMiddleware(async (_c, next) => {
  await next();
});

describe('defineHandler with Hono validator middleware', () => {
  it('types c.req.valid() for each validated target', () => {
    const handler = defineHandler(passThrough, json, query, (c) => {
      expectTypeOf(c.req.valid('json')).toEqualTypeOf<{ name: string }>();
      expectTypeOf(c.req.valid('query')).toEqualTypeOf<{ page: number }>();
      // @ts-expect-error form was not validated
      c.req.valid('form');
      // @ts-expect-error name is a string
      const count: number = c.req.valid('json').name;
      void count;
      return { name: c.req.valid('json').name };
    });

    expectTypeOf(handler.__output).toEqualTypeOf<{ name: string }>();
  });

  it('accepts a validator that returns a typed response', () => {
    const handler = defineHandler(
      validator('json', (value: unknown, c) => {
        if (
          typeof value !== 'object' ||
          value === null ||
          !('name' in value) ||
          typeof value.name !== 'string'
        ) {
          return c.text('name is required', 400);
        }
        return { name: value.name };
      }),
      (c) => c.req.valid('json'),
    );

    expectTypeOf(handler.__output).toEqualTypeOf<{ name: string }>();
  });

  it('reads a validator in the last middleware position and after inline middleware', () => {
    const last = defineHandler(passThrough, passThrough, passThrough, passThrough, json, (c) =>
      c.req.valid('json'),
    );
    const afterInline = defineHandler(
      async (_c, next) => {
        await next();
      },
      json,
      (c) => c.req.valid('json'),
    );

    expectTypeOf(last.__output).toEqualTypeOf<{ name: string }>();
    expectTypeOf(afterInline.__output).toEqualTypeOf<{ name: string }>();
  });

  it('keeps the data of the last validator for a target', () => {
    defineHandler(query, sort, (c) => {
      expectTypeOf(c.req.valid('query')).toEqualTypeOf<{ sort: 'asc' }>();
      // @ts-expect-error the second validator replaced page
      void c.req.valid('query').page;
      return null;
    });
    defineHandler(json, query, sort, (c) => {
      expectTypeOf(c.req.valid('json')).toEqualTypeOf<{ name: string }>();
      return null;
    });
  });

  it('exposes only the targets that every branch of a conditional middleware validates', () => {
    defineHandler(enabled ? json : passThrough, (c) => {
      // @ts-expect-error json is not validated when the validator is off
      return c.req.valid('json');
    });
    defineHandler(enabled ? json : query, (c) => {
      // @ts-expect-error each branch validates another target
      c.req.valid('json');
      return c.text('OK');
    });
    defineHandler(enabled ? json : jsonId, (c) => {
      expectTypeOf(c.req.valid('json')).toEqualTypeOf<{ name: string } | { id: number }>();
      return null;
    });
    defineHandler(query, enabled ? sort : passThrough, (c) => {
      expectTypeOf(c.req.valid('query')).toEqualTypeOf<{ page: number } | { sort: 'asc' }>();
      return null;
    });
  });

  it('keeps CloudContext without a validator, including in inline middleware', () => {
    defineHandler(
      async (c, next) => {
        expectTypeOf(c).toEqualTypeOf<CloudContext>();
        expectTypeOf<Parameters<typeof c.redirect>[0]>().toEqualTypeOf<RouteUrlInput>();
        await next();
      },
      basicAuth({ username: 'admin', password: 'secret' }),
      (c) => {
        expectTypeOf(c).toEqualTypeOf<CloudContext>();
        return null;
      },
    );
    defineHandler(json, (c) => {
      expectTypeOf<Parameters<typeof c.redirect>[0]>().toEqualTypeOf<RouteUrlInput>();
      return null;
    });
  });

  it('accepts a handler typed with the validated input only after that validator', () => {
    const create = (c: CloudContext<{ out: { json: { name: string } } }>) => ({
      created: c.req.valid('json').name,
    });

    expectTypeOf(defineHandler(json, create).__output).toEqualTypeOf<{ created: string }>();
    expectTypeOf(defineHandler(passThrough, json, query, create).__output).toEqualTypeOf<{
      created: string;
    }>();
    // @ts-expect-error json is not validated
    defineHandler(passThrough, create);
    // @ts-expect-error json is not validated when the validator is off
    defineHandler(enabled ? json : passThrough, create);
    // @ts-expect-error the json data has no name
    defineHandler(jsonId, create);
    // A handler typed with the plain CloudContext fits after any middleware.
    defineHandler(json, (c: CloudContext) => c.req.path);
  });

  it('compares only the validated output of two contexts', () => {
    type Body = { name: string };
    const honoStyle = (c: CloudContext<{ in: { json: Body }; out: { json: Body } }>) =>
      c.req.valid('json').name;
    defineHandler(json, honoStyle);

    const validated = {} as CloudContext<{ out: { json: Body } }>;
    const plain: CloudContext = validated;
    // @ts-expect-error a plain context has no validated json
    const required: CloudContext<{ out: { json: Body } }> = plain;
    void required;
  });

  it('lets a middleware typed with the validated input read it after the validator', () => {
    type Item = { name: string; price: number };
    const item = validator('json', (value: unknown): Item => ({ name: String(value), price: 3 }));
    // A guard names only the fields it reads.
    const guard = async (c: CloudContext<{ out: { json: { name: string } } }>, next: Next) => {
      expectTypeOf(c.req.valid('json')).toEqualTypeOf<{ name: string }>();
      await next();
    };

    // The guard adds nothing, so the handler keeps what the validator returned.
    defineHandler(item, guard, (c) => {
      expectTypeOf(c.req.valid('json')).toEqualTypeOf<Item>();
      return null;
    });
    defineHandler(passThrough, guard, (c) => {
      // @ts-expect-error the guard reads json and does not validate it
      return c.req.valid('json');
    });
    expectTypeOf(defineMiddleware(guard)).toEqualTypeOf<MiddlewareHandler<CloudEnv>>();
  });

  it('keeps what a validator wrapped in defineMiddleware() validates', () => {
    const wrappedSort = defineMiddleware(sort);
    defineHandler(query, wrappedSort, (c) => {
      expectTypeOf(c.req.valid('query')).toEqualTypeOf<{ sort: 'asc' }>();
      // @ts-expect-error the wrapped validator replaced page
      void c.req.valid('query').page;
      return null;
    });
    expectTypeOf(
      defineHandler(wrappedSort, (c) => c.req.valid('query').sort).__output,
    ).toEqualTypeOf<'asc'>();
    defineHandler(query, defineMiddleware(enabled ? sort : passThrough), (c) => {
      expectTypeOf(c.req.valid('query')).toEqualTypeOf<{ page: number } | { sort: 'asc' }>();
      return null;
    });

    const typedResponse = defineMiddleware(
      validator('json', (value: unknown, c) =>
        typeof value === 'string' ? { value } : c.text('a string is required', 400),
      ),
    );
    expectTypeOf(
      defineHandler(typedResponse, (c) => c.req.valid('json').value).__output,
    ).toEqualTypeOf<string>();
  });

  it('types other middleware from defineMiddleware() with CloudContext', () => {
    expectTypeOf(passThrough).toEqualTypeOf<MiddlewareHandler<CloudEnv>>();
    new Hono().use(
      defineMiddleware(async (c, next) => {
        expectTypeOf(c).toEqualTypeOf<CloudContext>();
        await next();
      }),
    );
  });

  it('gives a middleware factory called in place CloudEnv for its callback', () => {
    defineHandler(
      createMiddleware(async (c, next) => {
        expectTypeOf(c.env).toEqualTypeOf<CloudEnv['Bindings']>();
        await next();
      }),
      passThrough,
      createMiddleware(async (c, next) => {
        expectTypeOf(c.env).toEqualTypeOf<CloudEnv['Bindings']>();
        await next();
      }),
      (c) => c.req.path,
    );
    defineMiddleware(
      createMiddleware(async (c, next) => {
        expectTypeOf(c.env).toEqualTypeOf<CloudEnv['Bindings']>();
        await next();
      }),
    );
  });

  it('keeps the context of a handler inside a generic wrapper', () => {
    const handler = defineHandler(
      passThrough,
      wrap((c) => {
        expectTypeOf(c).toEqualTypeOf<CloudContext>();
        return { path: c.req.path };
      }),
    );

    expectTypeOf(handler.__output).toEqualTypeOf<{ path: string }>();
  });

  it('keeps the context of a middleware inside a generic wrapper', () => {
    const middleware = defineMiddleware(
      wrap(async (c, next) => {
        expectTypeOf(c).toEqualTypeOf<CloudContext>();
        await next();
      }),
    );

    expectTypeOf(middleware).toEqualTypeOf<MiddlewareHandler<CloudEnv>>();
  });

  it('keeps the validator types with an annotated return type', () => {
    type Created = { name: string };
    const handler = defineHandler(json, (c): Created => c.req.valid('json'));

    expectTypeOf(handler.__output).toEqualTypeOf<Created>();
  });

  it('keeps a typed withValidator leaf after a validator', () => {
    const leaf = defineHandler.withValidator({ query: z.object({ q: z.string() }) })(
      (_c, { query }) => ({ q: query.q }),
    );

    expectTypeOf(defineHandler(passThrough, json, leaf)).toEqualTypeOf(leaf);
    expectTypeOf(defineHandler(enabled ? json : passThrough, leaf)).toEqualTypeOf(leaf);
  });
});
