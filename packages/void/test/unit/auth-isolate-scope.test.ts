import type { BetterAuthOptions } from 'better-auth';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  betterAuth: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock('better-auth', () => ({
  betterAuth: mocks.betterAuth,
}));

import { createVoidAuthRuntime } from '../../src/runtime/auth/better-auth-shared.ts';
import type { VoidAuthRuntimeOptions } from '../../src/runtime/auth/better-auth-shared.ts';
import { defineAuth, getAuth } from '../../src/runtime/auth/index.ts';

const runtime = createVoidAuthRuntime('sqlite', async () => {});

function createIsolateApp(options: Partial<VoidAuthRuntimeOptions> = {}) {
  const userConfig = defineAuth({
    instanceScope: 'isolate',
    trustedOrigins: ['https://extra.example'],
  });

  const cookieHooks: Array<
    (ctx: { context: { responseHeaders: Headers }; _flag?: string }) => Promise<void>
  > = [];

  mocks.getSession.mockResolvedValue({ response: null, headers: new Headers() });
  mocks.betterAuth.mockImplementation((resolvedOptions: BetterAuthOptions) => {
    const plugins = resolvedOptions.plugins ?? [];
    for (const plugin of plugins) {
      for (const hook of plugin.hooks?.after ?? []) {
        cookieHooks.push(async (ctx) => {
          if (hook.matcher(ctx as never)) {
            await hook.handler(ctx as never);
          }
        });
      }
    }
    return {
      options: resolvedOptions,
      $context: Promise.resolve({
        trustedOrigins: ['https://app.example'],
        isTrustedOrigin(this: { trustedOrigins: Array<string> }, origin: string) {
          return this.trustedOrigins.includes(origin);
        },
      }),
      api: {
        getSession: mocks.getSession,
        async signInWithCookie(value: string) {
          for (const runHook of cookieHooks) {
            await runHook({ context: { responseHeaders: new Headers({ 'set-cookie': value }) } });
          }
        },
      },
      handler: () => new Response('auth-handler'),
    };
  });

  const runtimeOptions: VoidAuthRuntimeOptions = {
    dialect: 'sqlite',
    providers: null,
    userConfig,
    ...options,
  };

  const app = new Hono();
  app.use(async (c, next) => {
    await runtime.runVoidAuthMiddleware(c, next, runtimeOptions, {});
  });
  return { app, userConfig };
}

beforeEach(() => {
  mocks.betterAuth.mockReset();
  mocks.getSession.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('isolate-scoped Better Auth runtime', () => {
  it('reuses a single Better Auth instance per isolate while stripping instanceScope', async () => {
    const { app } = createIsolateApp();
    const seen: Array<unknown> = [];
    app.get('/whoami', (c) => {
      seen.push(getAuth(c));
      return c.text('ok');
    });

    expect(
      (await app.request('https://app.example/whoami', undefined, { BETTER_AUTH_SECRET: 's' }))
        .status,
    ).toBe(200);
    expect(
      (await app.request('https://other.example/whoami', undefined, { BETTER_AUTH_SECRET: 's' }))
        .status,
    ).toBe(200);

    expect(mocks.betterAuth).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    const passedOptions = mocks.betterAuth.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(passedOptions).not.toHaveProperty('instanceScope');
  });

  it('isolates forwarded cookies per concurrent request without cross-request leakage', async () => {
    const { app } = createIsolateApp();
    let releaseFirst!: () => void;
    const firstPaused = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    app.get('/slow-a', async (c) => {
      const auth = getAuth(c) as unknown as {
        api: { signInWithCookie: (v: string) => Promise<void> };
      };
      await auth.api.signInWithCookie('session=user-a; Path=/');
      await firstPaused;
      return c.text('a');
    });

    app.get('/fast-b', async (c) => {
      const auth = getAuth(c) as unknown as {
        api: { signInWithCookie: (v: string) => Promise<void> };
      };
      await auth.api.signInWithCookie('session=user-b; Path=/');
      return c.text('b');
    });

    // Warm the isolate instance on a first request, then run interleaved concurrent requests.
    expect(
      (
        await app.request('https://app.example/fast-b', undefined, { BETTER_AUTH_SECRET: 's' })
      ).headers.getSetCookie(),
    ).toEqual(['session=user-b; Path=/']);

    const reqA = app.request('https://app.example/slow-a', undefined, { BETTER_AUTH_SECRET: 's' });
    const reqB = app.request('https://app.example/fast-b', undefined, { BETTER_AUTH_SECRET: 's' });
    const resB = await reqB;
    releaseFirst();
    const resA = await reqA;

    expect(resA.headers.getSetCookie()).toEqual(['session=user-a; Path=/']);
    expect(resB.headers.getSetCookie()).toEqual(['session=user-b; Path=/']);
    expect(mocks.betterAuth).toHaveBeenCalledTimes(1);
  });

  it('evaluates trustedOrigins per request when sharing the isolate instance', async () => {
    const { app } = createIsolateApp();
    app.post('/action', async (c) => {
      const auth = getAuth(c) as unknown as {
        api: { signInWithCookie: (v: string) => Promise<void> };
      };
      await auth.api.signInWithCookie('session=ok; Path=/');
      return c.text('done');
    });

    await app.request(
      'https://app.example/action',
      { method: 'POST', headers: { origin: 'https://app.example' } },
      { BETTER_AUTH_SECRET: 's' },
    );

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const resUntrusted = await app.request(
      'https://preview.example/action',
      { method: 'POST', headers: { origin: 'https://evil.example' } },
      { BETTER_AUTH_SECRET: 's' },
    );
    expect(resUntrusted.headers.getSetCookie()).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();

    const resExtra = await app.request(
      'https://preview.example/action',
      { method: 'POST', headers: { origin: 'https://extra.example' } },
      { BETTER_AUTH_SECRET: 's' },
    );
    expect(resExtra.headers.getSetCookie()).toEqual(['session=ok; Path=/']);

    const resSameHost = await app.request(
      'https://preview.example/action',
      { method: 'POST', headers: { origin: 'https://preview.example' } },
      { BETTER_AUTH_SECRET: 's' },
    );
    expect(resSameHost.headers.getSetCookie()).toEqual(['session=ok; Path=/']);
  });

  it('does not share failed first-request setup promises with subsequent requests', async () => {
    const { app, userConfig } = createIsolateApp();
    app.get('/check', (c) => c.text('ok'));

    let shouldFail = true;
    const runtimeWithGate = {
      dialect: 'sqlite' as const,
      providers: null,
      userConfig: defineAuth({
        ...userConfig,
        socialProviders: undefined,
      }),
    };
    const localApp = new Hono();
    localApp.use(async (c, next) => {
      if (shouldFail) {
        shouldFail = false;
        mocks.betterAuth.mockImplementationOnce(() => {
          throw new Error('request-1 setup failed');
        });
      }
      await runtime.runVoidAuthMiddleware(c, next, runtimeWithGate, {});
    });
    localApp.get('/check', (c) => c.text('ok'));

    const res1 = await localApp.request('https://app.example/check', undefined, {
      BETTER_AUTH_SECRET: 's',
    });
    expect(res1.status).toBe(500);

    const res2 = await localApp.request('https://app.example/check', undefined, {
      BETTER_AUTH_SECRET: 's',
    });
    expect(res2.status).toBe(200);
    const res3 = await localApp.request('https://app.example/check', undefined, {
      BETTER_AUTH_SECRET: 's',
    });
    expect(res3.status).toBe(200);
    expect(mocks.betterAuth).toHaveBeenCalledTimes(2);
    void app;
  });
});
