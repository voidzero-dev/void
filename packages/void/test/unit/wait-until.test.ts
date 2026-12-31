import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  withFrameworkRequest,
  withRuntimeEnv,
  withRuntimeRequest,
} from '../../src/runtime/env/host.ts';
import { beginRequest, waitUntil } from '../../src/runtime/handler/index.ts';
import { withPrerender } from '../../src/runtime/routing/prerender-context.ts';

function fakeHost() {
  const kept: Array<Promise<unknown>> = [];
  return {
    kept,
    host: {
      waitUntil(promise: Promise<unknown>) {
        kept.push(promise);
      },
    },
  };
}

function later<T>(value: T, ms = 5): Promise<T> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(value), ms);
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('waitUntil', () => {
  it("hands work to the entry point's waitUntil without holding up the handler", async () => {
    const { kept, host } = fakeHost();
    const events: Array<string> = [];
    // A helper with no handler context, as app code deep in a request would be.
    const audit = (name: string) =>
      waitUntil(later(name).then((value) => void events.push(`audit ${value}`)));

    const result = await withRuntimeEnv(
      {},
      async () => {
        audit('post:12');
        return 'saved';
      },
      host,
    );
    expect(result).toBe('saved');
    expect(events).toEqual([]);
    expect(kept).toHaveLength(1);
    await Promise.all(kept);
    expect(events).toEqual(['audit post:12']);
  });

  it("uses a framework request's own waitUntil too", async () => {
    const { kept, host } = fakeHost();
    withFrameworkRequest({}, () => waitUntil(Promise.resolve()), host);
    expect(kept).toHaveLength(1);
  });

  it('logs a failure instead of throwing it into the request', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { kept, host } = fakeHost();
    const result = await withRuntimeEnv(
      {},
      async () => {
        waitUntil(Promise.reject(new Error('publish failed')));
        return 'sent';
      },
      host,
    );
    expect(result).toBe('sent');
    // The promise handed to the host never rejects, so the platform logs nothing twice.
    await expect(Promise.all(kept)).resolves.toBeDefined();
    expect(error).toHaveBeenCalledWith('[void] waitUntil() work failed:', expect.any(Error));
  });

  it('keeps work running where there is no waitUntil, such as Node targets', async () => {
    const events: Array<string> = [];
    withRuntimeEnv({}, () => waitUntil(later('done').then((value) => void events.push(value))));
    await vi.waitFor(() => expect(events).toEqual(['done']));
  });

  it('throws on workerd where nothing can keep the work alive, such as at module scope', () => {
    vi.stubGlobal('Cloudflare', { compatibilityFlags: {} });
    const start = () => waitUntil(Promise.resolve());
    for (const run of [start, () => beginRequest(start), () => withRuntimeEnv({}, start)]) {
      expect(run).toThrow('waitUntil() ran outside a request.');
    }
  });

  it('leaves work alone that nothing can keep alive, so the caller can still run it', async () => {
    const failing = {
      waitUntil() {
        throw new Error('This context has no invocation.');
      },
    };
    const cases: Array<[run: (start: () => void) => void, message: string]> = [
      [(start) => start(), 'ran outside a request.'],
      [(start) => withRuntimeEnv({}, start, failing), 'no invocation'],
      [
        (start) => {
          vi.stubGlobal('Cloudflare', { compatibilityFlags: {} });
          beginRequest(start);
        },
        'ran outside a request.',
      ],
    ];
    for (const [run, message] of cases) {
      const insert = vi.fn(() => Promise.resolve('row'));
      // A query runs each time something calls its `then()`.
      const query = { then: (...on: Parameters<Promise<string>['then']>) => insert().then(...on) };
      expect(() => run(() => waitUntil(query as Promise<string>))).toThrow(message);
      await later('settled');
      expect(insert).not.toHaveBeenCalled();
      expect(await query).toBe('row');
      expect(insert).toHaveBeenCalledTimes(1);
    }
  });

  it('throws outside a request', () => {
    expect(() => waitUntil(Promise.resolve())).toThrow(
      /waitUntil\(\) ran outside a request\. Call it inside a handler\. .*In tests, call it inside testEnv\.run\(\)\./,
    );
  });

  it("finishes a prerendered page's work before the build moves on", async () => {
    const events: Array<string> = [];
    const response = await withPrerender(() =>
      withRuntimeEnv({}, async () => {
        waitUntil(later('cached').then((value) => void events.push(value)));
        return Response.redirect('https://example.com/new', 308);
      }),
    );
    expect(response.status).toBe(308);
    expect(events).toEqual(['cached']);
  });
});

describe('withRuntimeRequest', () => {
  it('waits for waitUntil() work, including work it starts, and rethrows the first failure', async () => {
    const events: Array<string> = [];
    const result = await withRuntimeRequest({}, () => {
      waitUntil(
        later('first').then((value) => {
          events.push(value);
          waitUntil(later('second').then((next) => void events.push(next)));
        }),
      );
      return 'saved';
    });
    expect(result).toBe('saved');
    expect(events).toEqual(['first', 'second']);

    await expect(
      withRuntimeRequest({}, () => waitUntil(Promise.reject(new Error('flush failed')))),
    ).rejects.toThrow('flush failed');
  });
});
