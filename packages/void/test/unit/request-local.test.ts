import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { withRuntimeEnv, withRuntimeRequest } from '../../src/runtime/env/runtime.ts';
import { afterResponse, requestLocal } from '../../src/runtime/handler/index.ts';
import { withPrerender } from '../../src/runtime/routing/prerender-context.ts';

function fakeInvocation(label?: string) {
  const pending: Array<Promise<unknown>> = [];
  return {
    pending,
    invocation: {
      label,
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    },
    settle: () => Promise.all(pending),
  };
}

function streamOf(chunks: Array<string>, onPull?: (index: number) => void) {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull?.(index);
      if (index === chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index++]));
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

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
      /requestLocal\.get\(\) ran outside a request\. .*In tests, call it inside testEnv\.run\(\)\./,
    );
    expect(() => local.set(2)).toThrow(/requestLocal\.set\(\) ran outside a request/);
    expect(() => afterResponse(() => {})).toThrow(/afterResponse\(\) ran outside a request/);
  });
});

describe('afterResponse', () => {
  it('runs after the last body byte, inside the request', async () => {
    const order: Array<string> = [];
    const label = requestLocal(() => 'unset');
    const { invocation, settle } = fakeInvocation();
    const response = await withRuntimeEnv(
      {},
      async () => {
        label.set('from handler');
        afterResponse(() => {
          order.push(`callback sees ${label.get()}`);
        });
        return new Response(streamOf(['a', 'b'], (index) => order.push(`pull ${index}`)));
      },
      invocation,
    );
    expect(order).not.toContain('callback sees from handler');
    expect(await response.text()).toBe('ab');
    await settle();
    expect(order.at(-1)).toBe('callback sees from handler');
    expect(order.indexOf('pull 2')).toBeLessThan(order.indexOf('callback sees from handler'));
  });

  it('runs when the client disconnects', async () => {
    const callback = vi.fn();
    const { invocation, settle } = fakeInvocation();
    const response = await withRuntimeEnv(
      {},
      async () => {
        afterResponse(callback);
        return new Response(streamOf(['a', 'b', 'c']));
      },
      invocation,
    );
    const reader = response.body!.getReader();
    await reader.read();
    expect(callback).not.toHaveBeenCalled();
    await reader.cancel();
    await settle();
    expect(callback).toHaveBeenCalledOnce();
  });

  it('runs when the handler throws, and leaves untracked responses alone', async () => {
    const callback = vi.fn();
    const { invocation, settle, pending } = fakeInvocation();
    await expect(
      withRuntimeEnv(
        {},
        async () => {
          afterResponse(callback);
          throw new Error('boom');
        },
        invocation,
      ),
    ).rejects.toThrow('boom');
    await settle();
    expect(callback).toHaveBeenCalledOnce();

    const original = new Response('plain');
    const untouched = await withRuntimeEnv({}, async () => original, invocation);
    expect(untouched).toBe(original);
    expect(pending).toHaveLength(1);
  });

  it('starts callbacks in order, runs them concurrently, and isolates failures', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events: Array<string> = [];
    let releaseSlow!: () => void;
    const { invocation, settle } = fakeInvocation('PUT /api/posts/12');
    await withRuntimeEnv(
      {},
      async () => {
        afterResponse(async () => {
          events.push('slow start');
          await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
          events.push('slow end');
        });
        afterResponse(() => {
          events.push('fails');
          throw new Error('live publish failed (503)');
        });
        afterResponse(() => {
          events.push('fast');
          afterResponse(() => {
            events.push('registered in a callback');
          });
        });
        return new Response(null, { status: 204 });
      },
      invocation,
    );
    await vi.waitFor(() => expect(events).toContain('registered in a callback'));
    expect(events.slice(0, 3)).toEqual(['slow start', 'fails', 'fast']);
    expect(events).not.toContain('slow end');
    releaseSlow();
    await settle();
    expect(events.at(-1)).toBe('slow end');
    expect(error).toHaveBeenCalledWith(
      '[void] afterResponse callback failed after PUT /api/posts/12:',
      expect.objectContaining({ message: 'live publish failed (503)' }),
    );
  });

  it('calls waitUntil zero times when nothing is registered', async () => {
    const { invocation, pending } = fakeInvocation();
    await withRuntimeEnv({}, async () => new Response(streamOf(['a'])), invocation);
    expect(pending).toHaveLength(0);
  });

  it('waits for deferred streaming before late callbacks', async () => {
    const { holdRequest } = await import('../../src/runtime/request-local.ts');
    const events: Array<string> = [];
    let finishStream!: () => void;
    const { invocation, settle } = fakeInvocation();
    await withRuntimeEnv(
      {},
      async () => {
        holdRequest(
          new Promise<void>((resolve) => {
            finishStream = resolve;
          }).then(() => {
            afterResponse(() => {
              events.push('late callback');
            });
            events.push('stream done');
          }),
        );
        return new Response(null);
      },
      invocation,
    );
    finishStream();
    await vi.waitFor(() => expect(events).toEqual(['stream done', 'late callback']));
    await settle();
  });

  it('holds a prerendered body open until callbacks finish', async () => {
    const events: Array<string> = [];
    const response = await withPrerender(() =>
      withRuntimeEnv({}, async () => {
        afterResponse(async () => {
          await new Promise((resolve) => {
            setTimeout(resolve, 5);
          });
          events.push('callback');
        });
        return new Response(streamOf(['<html>']));
      }),
    );
    expect(await response.text()).toBe('<html>');
    expect(events).toEqual(['callback']);
  });

  it('holds a prerendered redirect until callbacks finish', async () => {
    const events: Array<string> = [];
    const response = await withPrerender(() =>
      withRuntimeEnv({}, async () => {
        afterResponse(async () => {
          await new Promise((resolve) => {
            setTimeout(resolve, 5);
          });
          events.push('callback');
        });
        return Response.redirect('https://example.com/new', 308);
      }),
    );
    expect(response.status).toBe(308);
    expect(events).toEqual(['callback']);
  });

  it('warns in dev when a callback runs past the production cutoff', async () => {
    const { markDevRequests } = await import('../../src/runtime/request-local.ts');
    markDevRequests();
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let release!: () => void;
      const { invocation, settle } = fakeInvocation('GET /reports/weekly');
      await withRuntimeEnv(
        {},
        async () => {
          afterResponse(
            () =>
              new Promise<void>((resolve) => {
                release = resolve;
              }),
          );
          return new Response(null);
        },
        invocation,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(warn).toHaveBeenCalledWith(
        '[void] afterResponse callback still running 30s after GET /reports/weekly. Production stops it at 30s.',
      );
      release();
      await settle();
    } finally {
      vi.useRealTimers();
      delete (globalThis as Record<symbol, unknown>)[Symbol.for('void.devRequests.v1')];
    }
  });
});

describe('withRuntimeRequest', () => {
  it('waits for callbacks and rethrows the first failure', async () => {
    const flushed: Array<string> = [];
    await withRuntimeRequest({}, async () => {
      afterResponse(async () => {
        await Promise.resolve();
        flushed.push('post:12');
      });
    });
    expect(flushed).toEqual(['post:12']);

    await expect(
      withRuntimeRequest({}, () => {
        afterResponse(() => {
          throw new Error('flush failed');
        });
      }),
    ).rejects.toThrow('flush failed');
  });
});

describe('Node targets', () => {
  it('open a request per app request and run callbacks after the body', async () => {
    const { Hono } = await import('hono');
    const { createRoutingRuntime } = await import('../../src/runtime/routing/index.ts');
    const app = new Hono();
    const routing = createRoutingRuntime(app, { nodeTarget: true });
    app.use(routing.contextMiddleware);
    app.use(routing.requestMiddleware);
    const path = requestLocal(() => '');
    const events: Array<string> = [];
    app.get('/report', (c) => {
      path.set(c.req.path);
      afterResponse(() => {
        events.push(`after ${path.get()}`);
      });
      return c.body(streamOf(['a', 'b'], (index) => events.push(`pull ${index}`)));
    });

    const response = await app.fetch(new Request('http://localhost/report'));
    expect(await response.text()).toBe('ab');
    await vi.waitFor(() => expect(events.at(-1)).toBe('after /report'));
    expect(events.indexOf('pull 2')).toBeLessThan(events.indexOf('after /report'));
  });
});
