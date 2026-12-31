import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vite-plus/test';
import { withRuntimeEnv, withRuntimeRequest } from '../../src/runtime/env/host.ts';
import { beginRequest, requestLocal, waitUntil } from '../../src/runtime/request-local.ts';

describe('requestLocal', () => {
  it('creates a value lazily, once per request', async () => {
    const init = vi.fn(() => ({ hits: 0 }));
    const counter = requestLocal(init);
    const seen: Array<number> = [];
    for (const _ of [1, 2]) {
      await withRuntimeEnv({}, async () => {
        counter.get().hits++;
        await Promise.resolve();
        counter.get().hits++;
        seen.push(counter.get().hits);
      });
    }
    expect(seen).toEqual([2, 2]);
    expect(init).toHaveBeenCalledTimes(2);
  });

  it('keeps concurrent requests apart', async () => {
    const name = requestLocal<string | null>(() => null);
    const read = (value: string) =>
      withRuntimeEnv({}, async () => {
        name.set(value);
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
        return name.get();
      });
    await expect(Promise.all([read('a'), read('b')])).resolves.toEqual(['a', 'b']);
  });

  it('shares the value with nested entry points such as rewrites', async () => {
    const nonce = requestLocal(() => crypto.randomUUID());
    const [outer, inner] = await withRuntimeEnv({}, async () => [
      nonce.get(),
      await withRuntimeEnv({ OTHER: '1' }, async () => nonce.get()),
    ]);
    expect(inner).toBe(outer);
  });

  it('throws outside a request', () => {
    const local = requestLocal(() => 1);
    expect(() => local.get()).toThrow(
      /requestLocal\.get\(\) ran outside a request\. Call it inside a handler, not at the top of a file\. .*In tests, call it inside testEnv\.run\(\)\./,
    );
    expect(() => local.set(2)).toThrow(/requestLocal\.set\(\) ran outside a request/);
  });
});

describe('beginRequest', () => {
  const id = requestLocal(() => crypto.randomUUID());

  it('begins a request where none is running, and returns what the function returns', () => {
    const [first, again] = beginRequest(() => [id.get(), id.get()]);
    expect(again).toBe(first);
    expect(beginRequest(() => id.get())).not.toBe(first);
    expect(() => id.get()).toThrow('Begin one there with beginRequest() from void.');
  });

  it('begins a new one inside another beginRequest(), which keeps its own values', () => {
    beginRequest(() => {
      const outer = id.get();
      expect(beginRequest(() => id.get())).not.toBe(outer);
      expect(id.get()).toBe(outer);
    });
  });

  it('uses the request that Void started, also when nested', () => {
    withRuntimeEnv({}, () => {
      const outer = id.get();
      expect(beginRequest(() => id.get())).toBe(outer);
      expect(beginRequest(() => beginRequest(() => id.get()))).toBe(outer);
    });
  });

  it('begins one in code that runs outside the request around it', () => {
    const outside = AsyncLocalStorage.snapshot();
    withRuntimeEnv({}, () => {
      const outer = id.get();
      expect(outside(() => beginRequest(() => id.get()))).not.toBe(outer);
    });
  });

  describe('with a query that runs once something awaits it', () => {
    /** Like a Drizzle query with `$defaultFn(() => id.get())`. */
    const insert = (fails = false) => {
      const run = vi.fn(async () => {
        const row = id.get();
        await Promise.resolve();
        if (fails) {
          throw new Error('duplicate key');
        }
        return [row, id.get()];
      });
      const query: PromiseLike<Array<string>> = { then: (...on) => run().then(...on) };
      return Object.assign(query, { run });
    };

    it('runs it in the new request, once', async () => {
      const query = insert();
      const answer = beginRequest(() => query);
      expect(answer).toBeInstanceOf(Promise);
      const [first, later] = await answer;
      expect(later).toBe(first);
      await answer;
      expect(query.run).toHaveBeenCalledTimes(1);
    });

    it('starts work that a `then` getter starts once', async () => {
      // A valid thenable, whose getter is what starts its work.
      const lazy = () => {
        const run = vi.fn(() => Promise.resolve(id.get()));
        const query = {
          name: 'insert',
          get then() {
            const row = run();
            return function (this: { name: string }, resolve: (value: string) => void) {
              void row.then((value) => resolve(`${this.name} ${value}`));
            };
          },
        };
        return { run, query: query as unknown as PromiseLike<string> };
      };
      const fresh = lazy();
      expect(await beginRequest(() => fresh.query)).toMatch(/^insert ./);
      expect(fresh.run).toHaveBeenCalledTimes(1);

      const existing = lazy();
      const [outer, started] = withRuntimeEnv({}, () => [
        id.get(),
        beginRequest(() => existing.query),
      ]);
      expect(await started).toBe(`insert ${outer}`);
      expect(existing.run).toHaveBeenCalledTimes(1);
    });

    it("runs it in the new request inside another, not in that one's", async () => {
      await beginRequest(async () => {
        const outer = id.get();
        const [row] = await beginRequest(() => insert());
        expect(row).not.toBe(outer);
      });
    });

    it('runs it in the request that Void started', async () => {
      const [outer, started] = withRuntimeEnv({}, () => [id.get(), beginRequest(() => insert())]);
      expect(await started).toEqual([outer, outer]);
    });

    it('rejects when it fails', async () => {
      await expect(beginRequest(() => insert(true))).rejects.toThrow('duplicate key');
    });

    it('returns anything else as it is', () => {
      const error = new Error('at once');
      expect(() =>
        beginRequest(() => {
          throw error;
        }),
      ).toThrow(error);
      const steps = { first: 'read', then: 'write' };
      expect(beginRequest(() => steps)).toBe(steps);
      expect(beginRequest(() => null)).toBeNull();
    });
  });

  it('leaves its background work to the test run around it', async () => {
    await expect(
      withRuntimeRequest({}, () =>
        beginRequest(() => waitUntil(Promise.reject(new Error('publish failed')))),
      ),
    ).rejects.toThrow('publish failed');
  });
});

describe('withRuntimeRequest', () => {
  it('starts a new request even inside another', async () => {
    const id = requestLocal(() => crypto.randomUUID());
    const [outer, inner] = await withRuntimeRequest({}, async () => [
      id.get(),
      await withRuntimeRequest({}, () => id.get()),
    ]);
    expect(inner).not.toBe(outer);
  });
});

describe('Node targets', () => {
  it('open a request per app request', async () => {
    const { Hono } = await import('hono');
    const { createRoutingRuntime } = await import('../../src/runtime/routing/index.ts');
    const app = new Hono();
    const routing = createRoutingRuntime(app, { nodeTarget: true });
    app.use(routing.contextMiddleware);
    app.use(routing.requestMiddleware);
    const visits = requestLocal(() => ({ count: 0 }));
    app.get('/count', async (c) => {
      visits.get().count++;
      await Promise.resolve();
      return c.text(String(visits.get().count));
    });

    const counts = await Promise.all(
      [1, 2].map(async () => (await app.fetch(new Request('http://localhost/count'))).text()),
    );
    expect(counts).toEqual(['1', '1']);
  });
});
