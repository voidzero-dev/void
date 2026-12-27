/** This version of Void beside an older one that a dependency loads. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const loadOld = () => import('../fixtures/void-1.21-request.ts');
const loadNew = async () => ({
  ...(await import('../../src/testing/index.ts')),
  ...(await import('../../src/runtime/auth/index.ts')),
  ...(await import('../../src/runtime/env/runtime.ts')),
  ...(await import('../../src/runtime/request-local.ts')),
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

  it('works in a request the older version began, with one database pool', async () => {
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
      current.beginRequest(() => {
        expect(visits.get().count).toBe(0);
        expect(pool()).not.toBe(pool());
      });
    });
  });
});
