/** This version of Void beside an older one that a dependency loads. */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const loadOld = () => import('../fixtures/void-1.21-request.ts');
const loadNew = async () => ({
  ...(await import('../../src/testing/index.ts')),
  ...(await import('../../src/runtime/auth/index.ts')),
  ...(await import('../../src/runtime/env/runtime.ts')),
  ...(await import('../../src/runtime/request-local.ts')),
  ...(await import('../../src/runtime/csp/middleware.ts')),
  ...(await import('../../src/pages/page-nonce.ts')),
  ...(await import('../../src/pages/render-imports.ts')),
});

beforeEach(() => {
  vi.resetModules();
  // Each test decides which version loads first, and so creates what both share.
  for (const key of Object.getOwnPropertySymbols(globalThis)) {
    if (Symbol.keyFor(key)?.startsWith('void.')) {
      Reflect.deleteProperty(globalThis, key);
    }
  }
});

it("keeps to what the app's older version can do when only that one runs the server", async () => {
  const old = await loadOld();
  // What a dependency gets from `void` alone.
  const { beginRequest, requestLocal, waitUntil } =
    await import('../../src/runtime/request-local.ts');
  const visits = requestLocal(() => 0);
  const kept: Array<Promise<unknown>> = [];
  const work = Promise.resolve();
  old.openRequest(
    () => {
      visits.set(1);
      expect(visits.get()).toBe(1);
      waitUntil(work);
      expect(() => beginRequest(() => {})).toThrow('upgrade void in the app');
    },
    (promise) => void kept.push(promise),
  );
  expect(kept).toEqual([work]);
  expect(() => waitUntil(work)).toThrow('waitUntil() ran outside a request');
});

describe.each(['older', 'newer'])('with the %s version loaded first', (first) => {
  async function load() {
    if (first === 'older') {
      const old = await loadOld();
      return { old, current: await loadNew() };
    }
    const current = await loadNew();
    return { old: await loadOld(), current };
  }

  it('gives both the signed-in user of a test run', async () => {
    const { old, current } = await load();
    const env = await current.createTestEnv();
    const user = {
      id: '1',
      name: 'Ada',
      email: 'ada@example.test',
      emailVerified: true,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const seen = await env.run(() => [old.getUser()?.email, current.getUser()?.email], { user });
    await env.dispose();
    expect(seen).toEqual([user.email, user.email]);
  });

  it('works in a request the older version began, except for beginRequest()', async () => {
    const { old, current } = await load();
    const key = {};
    const visits = current.requestLocal(() => ({ count: 0 }));
    const pool = () =>
      current.getRuntimeRequestResource(
        key,
        () => ({}),
        () => ({}),
      );
    old.openRequest(() => {
      visits.get().count++;
      expect(visits.get().count).toBe(1);
      expect(pool()).toBe(pool());
      // It would lose what the older version keeps for the response and the app call.
      const work = vi.fn(() => {});
      expect(() => current.beginRequest(work)).toThrow('upgrade void in the app');
      expect(work).not.toHaveBeenCalled();
    });
    // No request to lose anything of, such as in a native Durable Object class.
    expect(current.beginRequest(() => visits.get().count)).toBe(0);
  });

  it('keeps the page for both versions in beginRequest()', async () => {
    const { old, current } = await load();
    await current.withRuntimeEnv({}, async () => {
      current.setPageNonce('n1');
      const readModules = current.recordPageRenderModules();
      current.beginRequest(() =>
        current.beginRequest(() => {
          expect([current.pageNonce(), old.pageNonce()]).toEqual(['n1', 'n1']);
          void current.recordRenderImport('src/Panel.tsx', Promise.resolve());
          void old.recordRenderImport('src/OldPanel.tsx', Promise.resolve());
        }),
      );
      expect(await readModules()).toEqual(['src/Panel.tsx', 'src/OldPanel.tsx']);
    });
  });

  it('keeps the policy and its nonce for both versions in beginRequest()', async () => {
    const { old, current } = await load();
    const app = new Hono();
    app.use(current.createCspMiddleware({ config: true }) as never);
    app.get('/page', (c) => c.html(old.policyNonce()));
    app.get('/', () => current.beginRequest(() => app.request('/page')));
    const response = await current.withRuntimeEnv({}, () => app.request('/'));
    const policy = response.headers.get('content-security-policy');
    const nonce = await response.text();
    expect(policy?.split(', ')).toHaveLength(1);
    expect(new Set(policy?.match(/'nonce-[^']+'/g))).toEqual(new Set([`'nonce-${nonce}'`]));
  });
});
