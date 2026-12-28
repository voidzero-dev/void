/** This version of Void in a request that an older version began. Its scope has no `startedByApp`. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const loadOld = () => import('../fixtures/void-1.21-request.ts');
const loadNew = async () => ({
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

describe.each(['older', 'newer'])('with the %s version loaded first', (first) => {
  async function load() {
    if (first === 'older') {
      const old = await loadOld();
      return { old, current: await loadNew() };
    }
    const current = await loadNew();
    return { old: await loadOld(), current };
  }

  it('runs beginRequest() in a request that the older version began', async () => {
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
      const outer = pool();
      current.beginRequest(() => {
        expect(visits.get().count).toBe(1);
        expect(pool()).toBe(outer);
      });
    });
    current.beginRequest(() => {
      expect(visits.get().count).toBe(0);
      expect(pool()).not.toBe(pool());
    });
  });
});
