import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { describe, expect, it, vi } from 'vite-plus/test';
import { processCronFiresBatch } from '../../src/cron-fires-queue.ts';
import type { CronFireMessage } from '../../src/cron-fires-queue.ts';
import type { ApiEnv } from '../../src/env.ts';

const WORKER = 'user-foo-dpl_aaaaaaaaaaaa';

type QueueMessageStub = {
  body: CronFireMessage;
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
};

function makeMessage(body: CronFireMessage): QueueMessageStub {
  return { body, ack: vi.fn(), retry: vi.fn() };
}

function makeBatch(messages: Array<QueueMessageStub>) {
  return {
    queue: 'void-cron-fires',
    messages,
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  } as unknown as MessageBatch<CronFireMessage>;
}

const FOO_ROUTE = JSON.stringify({ projectId: 'proj_foo', workerName: WORKER });

function makeEnv(
  fetchImpl: (req: Request) => Promise<Response>,
  routes: Record<string, string> = { foo: FOO_ROUTE },
) {
  const env = {
    DISPATCH: {
      get: vi.fn((_workerName: string, _args?: unknown, _options?: unknown) => ({
        fetch: fetchImpl,
      })),
    },
    ROUTING: {
      get: vi.fn(async (key: string): Promise<string | null> => routes[key] ?? null),
    },
  };
  return env as typeof env & ApiEnv['Bindings'];
}

describe('processCronFiresBatch', () => {
  it('acks message when user worker returns 2xx on /__void/scheduled', async () => {
    const seen: Array<Request> = [];
    const env = makeEnv(async (req) => {
      seen.push(req);
      return new Response('{"ok":true}', { status: 200 });
    });
    const msg = makeMessage({
      workerName: WORKER,
      cron: '* * * * *',
      scheduledTime: 1_700_000_000_000,
      proxyToken: 'tok',
    });

    await processCronFiresBatch(makeBatch([msg]), env);

    expect(seen).toHaveLength(1);
    expect(new URL(seen[0].url).pathname).toBe('/__void/scheduled');
    expect(seen[0].headers.get('x-void-internal')).toBe('tok');
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it('falls back to legacy /__scheduled when /__void/scheduled returns 404', async () => {
    const seen: Array<Request> = [];
    let n = 0;
    const env = makeEnv(async (req) => {
      seen.push(req);
      n += 1;
      return n === 1
        ? new Response('not found', { status: 404 })
        : new Response('{"ok":true}', { status: 200 });
    });
    const msg = makeMessage({
      workerName: WORKER,
      cron: '* * * * *',
      scheduledTime: 1_700_000_000_000,
    });

    await processCronFiresBatch(makeBatch([msg]), env);

    expect(seen).toHaveLength(2);
    expect(new URL(seen[1].url).pathname).toBe('/__scheduled');
    expect(msg.ack).toHaveBeenCalledOnce();
  });

  it('acks 401 with AUTH_DRIFT marker (and does not retry — same token would yield same failure)', async () => {
    // Auth drift between CronScheduler's stored proxyToken and the user
    // worker's baked __VOID_PROXY_TOKEN: retry sends the same token back
    // and gets the same 401, so retry can't help. Ack; the next deploy's
    // /sync resyncs the token. Log with a stable AUTH_DRIFT marker so ops
    // can alert on the (rare) case this happens in production.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fetchSpy = vi.fn(async () => new Response('unauthorized', { status: 401 }));
      const env = makeEnv(fetchSpy);
      const msg = makeMessage({
        workerName: WORKER,
        cron: '* * * * *',
        scheduledTime: 1_700_000_000_000,
        proxyToken: 'stale-tok',
      });

      await processCronFiresBatch(makeBatch([msg]), env);

      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
      // Stable marker that ops alerts can grep on.
      const errArg = errSpy.mock.calls.find((args) =>
        typeof args[0] === 'string' ? args[0].includes('AUTH_DRIFT') : false,
      );
      expect(errArg).toBeDefined();
      expect(errArg![0]).toContain(WORKER);
      expect(errArg![0]).toContain('status=401');
    } finally {
      errSpy.mockRestore();
    }
  });

  it.each([401, 403])(
    'invokes the cron handler once when the worker rejects the token with %i',
    async (status) => {
      // The Worker's own middleware runs before the cron route checks the
      // token, so a rejected fire is never sent again with another token.
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const fetchSpy = vi.fn(async () => Response.json({ error: 'unauthorized' }, { status }));
        const msg = makeMessage({
          workerName: WORKER,
          cron: '* * * * *',
          scheduledTime: 1_700_000_000_000,
          proxyToken: 'tok',
        });

        await processCronFiresBatch(makeBatch([msg]), makeEnv(fetchSpy));

        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(msg.ack).toHaveBeenCalledOnce();
        expect(msg.retry).not.toHaveBeenCalled();
        const drift = errSpy.mock.calls.filter((args) =>
          typeof args[0] === 'string' ? args[0].includes('AUTH_DRIFT') : false,
        );
        expect(drift).toHaveLength(1);
      } finally {
        errSpy.mockRestore();
      }
    },
  );

  it('acks 5xx responses and does not retry the user worker', async () => {
    // A Response (any status) means the user worker received the request.
    // The user's handler ran or made a routing decision — the queue is not
    // responsible for retrying application-level failures, since doing so
    // duplicates side effects (emails, payments, DB writes) for non-idempotent
    // cron handlers that fail mid-execution.
    const fetchSpy = vi.fn(async () => new Response('boom', { status: 500 }));
    const env = makeEnv(fetchSpy);
    const msg = makeMessage({
      workerName: WORKER,
      cron: '*/5 * * * *',
      scheduledTime: 1_700_000_000_000,
      proxyToken: 'tok',
    });

    await processCronFiresBatch(makeBatch([msg]), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it('acks unknown dispatch errors without retrying them', async () => {
    // A throw that isn't "Worker not found" can come from the dispatch layer
    // (transport failure) OR from inside the user worker after it partially
    // executed (CPU limit, OOM, top-level uncaught). We can't distinguish
    // these from the error message alone, and retrying a partially-executed
    // handler would duplicate side effects, so we ack. We accept transient
    // delivery-failure data loss rather than add duplicate executions.
    const fetchSpy = vi.fn(async () => {
      throw new Error('connection reset');
    });
    const env = makeEnv(fetchSpy);
    const msg = makeMessage({
      workerName: WORKER,
      cron: '* * * * *',
      scheduledTime: 1_700_000_000_000,
      proxyToken: 'tok',
    });

    await processCronFiresBatch(makeBatch([msg]), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it('drops (acks) the message when the worker is gone', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('Worker not found');
    });
    const env = makeEnv(fetchSpy);
    const msg = makeMessage({
      workerName: WORKER,
      cron: '* * * * *',
      scheduledTime: 1_700_000_000_000,
    });

    await processCronFiresBatch(makeBatch([msg]), env);

    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it('processes multiple messages independently', async () => {
    const fetchSpy = vi.fn(async (req: Request) => {
      const url = new URL(req.url);
      if (req.headers.get('x-void-internal') === 'fail') {
        return new Response('fail', { status: 500 });
      }
      return new Response('{"ok":true}', { status: 200, headers: { 'x-path': url.pathname } });
    });
    const env = makeEnv(fetchSpy);

    const ok = makeMessage({
      workerName: WORKER,
      cron: '* * * * *',
      scheduledTime: 1,
      proxyToken: 'ok',
    });
    const bad = makeMessage({
      workerName: WORKER,
      cron: '* * * * *',
      scheduledTime: 1,
      proxyToken: 'fail',
    });

    await processCronFiresBatch(makeBatch([ok, bad]), env);

    // Both received a Response from the user worker (one 200, one 500). The
    // queue acks both — application failure is not the queue's problem.
    expect(ok.ack).toHaveBeenCalledOnce();
    expect(ok.retry).not.toHaveBeenCalled();
    expect(bad.ack).toHaveBeenCalledOnce();
    expect(bad.retry).not.toHaveBeenCalled();
  });
});

const BAR_WORKER = 'user-bar-dpl_bbbbbbbbbbbb';
const ROUTE_READ = { cacheTtl: 60 };

function fire(workerName = WORKER): QueueMessageStub {
  return makeMessage({ workerName, cron: '* * * * *', scheduledTime: 1, proxyToken: 'tok' });
}

function route(projectId: string, workerName: string, limits?: Record<string, number>): string {
  return JSON.stringify({ projectId, workerName, ...(limits ? { limits } : {}) });
}

async function ok(): Promise<Response> {
  return new Response('{"ok":true}');
}

/** A fetch that never settles, as seen by a consumer the runtime kills mid-invoke. */
function hangingFetch() {
  const started: Array<() => void> = [];
  let count = 0;
  return {
    fetch: (_req: Request): Promise<Response> => {
      count += 1;
      started.splice(0).forEach((resolve) => resolve());
      return new Promise(() => {});
    },
    /** Resolves once `n` invocations have started. */
    async waitFor(n: number): Promise<void> {
      while (count < n) {
        await new Promise<void>((resolve) => {
          started.push(resolve);
        });
      }
    },
  };
}

describe('processCronFiresBatch plan limits', () => {
  it('dispatches with the limits in the project routing entry', async () => {
    const env = makeEnv(ok, { foo: route('proj_foo', WORKER, { cpuMs: 50, subRequests: 10 }) });

    await processCronFiresBatch(makeBatch([fire()]), env);

    expect(env.ROUTING.get.mock.calls).toEqual([['foo', ROUTE_READ]]);
    expect(env.DISPATCH.get.mock.calls).toEqual([
      [WORKER, {}, { limits: { cpuMs: 50, subRequests: 10 } }],
    ]);
  });

  it('applies a plan change made after the fire was queued', async () => {
    const routes = { foo: route('proj_foo', WORKER, { cpuMs: 50 }) };
    const env = makeEnv(ok, routes);
    await processCronFiresBatch(makeBatch([fire()]), env);

    routes.foo = route('proj_foo', WORKER, { cpuMs: 10, subRequests: 5 });
    await processCronFiresBatch(makeBatch([fire()]), env);

    expect(env.DISPATCH.get.mock.calls).toEqual([
      [WORKER, {}, { limits: { cpuMs: 50 } }],
      [WORKER, {}, { limits: { cpuMs: 10, subRequests: 5 } }],
    ]);
  });

  it('reads each project routing entry once per batch', async () => {
    const env = makeEnv(ok, {
      foo: route('proj_foo', WORKER, { cpuMs: 50 }),
      bar: route('proj_bar', BAR_WORKER, { cpuMs: 30 }),
    });
    const messages = [fire(), fire(BAR_WORKER), fire()];

    await processCronFiresBatch(makeBatch(messages), env);

    expect(env.ROUTING.get.mock.calls).toEqual([
      ['foo', ROUTE_READ],
      ['bar', ROUTE_READ],
    ]);
    // Messages run concurrently, so compare the calls without their order.
    const calls = env.DISPATCH.get.mock.calls.map((call) => JSON.stringify(call)).sort();
    expect(calls).toEqual(
      [
        [BAR_WORKER, {}, { limits: { cpuMs: 30 } }],
        [WORKER, {}, { limits: { cpuMs: 50 } }],
        [WORKER, {}, { limits: { cpuMs: 50 } }],
      ].map((call) => JSON.stringify(call)),
    );
    for (const msg of messages) {
      expect(msg.ack).toHaveBeenCalledOnce();
    }
  });

  it('dispatches without limits when the plan sets none', async () => {
    const env = makeEnv(ok);

    await processCronFiresBatch(makeBatch([fire()]), env);

    expect(env.DISPATCH.get.mock.calls).toEqual([[WORKER]]);
  });

  it('reads a private preview project from its preview routing key', async () => {
    const worker = 'user-preview-abc-dpl_cccccccccccc';
    const env = makeEnv(ok, { 'preview:preview-abc': route('proj_p', worker, { cpuMs: 5 }) });

    await processCronFiresBatch(makeBatch([fire(worker)]), env);

    expect(env.ROUTING.get.mock.calls).toEqual([
      ['preview-abc', ROUTE_READ],
      ['preview:preview-abc', ROUTE_READ],
    ]);
    expect(env.DISPATCH.get.mock.calls).toEqual([[worker, {}, { limits: { cpuMs: 5 } }]]);
  });

  it.each([
    ['missing', {}],
    ['invalid', { foo: '{"workerName":"x"}' }],
  ])('skips the fire when the routing entry is %s', async (_label, routes) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fetchSpy = vi.fn(ok);
      const env = makeEnv(fetchSpy, routes);
      const msg = fire();

      await processCronFiresBatch(makeBatch([msg]), env);

      expect(env.DISPATCH.get).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([
        [`[cron-fires] skipping ${WORKER} (cron * * * * *): no routing entry for project foo`],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('retries without invoking when the routing read fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fetchSpy = vi.fn(ok);
      const env = makeEnv(fetchSpy);
      env.ROUTING.get.mockRejectedValueOnce(new Error('KV unavailable'));
      const msg = fire();

      await processCronFiresBatch(makeBatch([msg]), env);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(msg.ack).not.toHaveBeenCalled();
      expect(msg.retry).toHaveBeenCalledOnce();
    } finally {
      error.mockRestore();
    }
  });

  it('retries only the project whose routing read fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const env = makeEnv(ok);
      const bar = route('proj_bar', BAR_WORKER, { cpuMs: 30 });
      env.ROUTING.get.mockImplementation(async (key: string) => {
        if (key === 'foo') {
          throw new Error('KV unavailable');
        }
        return key === 'bar' ? bar : null;
      });
      const foo = [fire(), fire()];
      const barFire = fire(BAR_WORKER);

      await processCronFiresBatch(makeBatch([foo[0], barFire, foo[1]]), env);

      expect(env.ROUTING.get.mock.calls).toEqual([
        ['foo', ROUTE_READ],
        ['bar', ROUTE_READ],
      ]);
      expect(env.DISPATCH.get.mock.calls).toEqual([[BAR_WORKER, {}, { limits: { cpuMs: 30 } }]]);
      for (const msg of foo) {
        expect(msg.retry).toHaveBeenCalledOnce();
        expect(msg.ack).not.toHaveBeenCalled();
      }
      expect(barFire.ack).toHaveBeenCalledOnce();
      expect(barFire.retry).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

describe('processCronFiresBatch no retry after dispatch', () => {
  it('acks before the cron handler runs', async () => {
    const worker = hangingFetch();
    const msg = fire();

    void processCronFiresBatch(makeBatch([msg]), makeEnv(worker.fetch));
    await worker.waitFor(1);

    expect(msg.ack).toHaveBeenCalledOnce();
  });

  it('runs each cron once when the consumer is killed mid-batch and the queue redelivers', async () => {
    const env = makeEnv(ok, {
      foo: route('proj_foo', WORKER),
      bar: route('proj_bar', BAR_WORKER),
    });
    const runs: Array<string> = [];
    const killed = hangingFetch();
    env.DISPATCH.get.mockImplementation((workerName: string) => ({
      fetch: (req: Request) => {
        runs.push(workerName);
        return killed.fetch(req);
      },
    }));
    const first = [fire(), fire(BAR_WORKER)];

    // Both handlers start, then the runtime kills the consumer before they return.
    void processCronFiresBatch(makeBatch(first), env);
    await killed.waitFor(2);

    // The queue redelivers every message the dead consumer did not ack.
    env.DISPATCH.get.mockImplementation((workerName: string) => ({
      fetch: async () => {
        runs.push(workerName);
        return ok();
      },
    }));
    const redelivered = first.filter((msg) => msg.ack.mock.calls.length === 0);
    await processCronFiresBatch(
      makeBatch(redelivered.map((msg) => fire(msg.body.workerName))),
      env,
    );

    expect(runs).toEqual([WORKER, BAR_WORKER]);
  });
});

describe('processCronFiresBatch with a Worker that redirects', () => {
  it('logs a run the app answers with a redirect as failed', async () => {
    // workerd follows a redirect on a service binding unless the request says not to, so the app
    // runs there and a relay Worker repeats each request the API makes.
    const worker = { modules: true, compatibilityDate: '2026-02-12' };
    const runtime = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            ...worker,
            name: 'relay',
            serviceBindings: { APP: 'app' },
            script: `export default {
              fetch: async (request, env) => env.APP.fetch(new Request(request.url, {
                method: request.method,
                body: await request.text(),
                redirect: request.headers.get('x-redirect'),
              })),
            };`,
          },
          {
            ...worker,
            name: 'app',
            script: `export default {
              fetch: (request) => new URL(request.url).pathname === '/login'
                ? new Response('Sign in')
                : new Response(null, { status: 303, headers: { Location: '/login' } }),
            };`,
          },
        ],
      }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const env = makeEnv(
        async (request) =>
          (await runtime.dispatchFetch(request.url, {
            method: request.method,
            body: await request.text(),
            headers: { 'x-redirect': request.redirect },
            redirect: 'manual',
          })) as unknown as Response,
      );
      const msg = makeMessage({ workerName: WORKER, cron: '0 * * * *', scheduledTime: 0 });

      await processCronFiresBatch(makeBatch([msg]), env);

      expect(msg.ack).toHaveBeenCalledOnce();
      expect(msg.retry).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('status=303'));
    } finally {
      warn.mockRestore();
      await runtime.dispose();
    }
  });
});
