/** This version of Void beside an older one that a dependency brings. Both share `globalThis`. */
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { AuthUser } from '../../src/runtime/auth/index.ts';

const loadOlder = async (version: '1.16' | '1.21') =>
  (await import('../fixtures/older-void.ts')).loadOlderVoid(version);
const loadCurrent = async () => ({
  ...(await import('../../src/runtime/env/runtime.ts')),
  ...(await import('../../src/runtime/request-local.ts')),
  ...(await import('../../src/runtime/auth/state.ts')),
  ...(await import('../../src/runtime/app-call/state.ts')),
  ...(await import('../../src/runtime/csp/middleware.ts')),
  ...(await import('../../src/pages/page-nonce.ts')),
  ...(await import('../../src/pages/render-imports.ts')),
});

const ada = { id: 'ada' } as AuthUser;

beforeEach(() => {
  vi.resetModules();
  // Each test decides which version loads first, and so creates what both share.
  for (const key of Object.getOwnPropertySymbols(globalThis)) {
    if (Symbol.keyFor(key)?.startsWith('void.')) {
      Reflect.deleteProperty(globalThis, key);
    }
  }
});

describe.each([
  { version: '1.16', first: 'older' },
  { version: '1.16', first: 'newer' },
  { version: '1.21', first: 'older' },
  { version: '1.21', first: 'newer' },
] as const)('beside Void $version, with the $first version loaded first', ({ version, first }) => {
  async function load() {
    if (first === 'older') {
      const older = await loadOlder(version);
      return { older, current: await loadCurrent() };
    }
    const current = await loadCurrent();
    return { older: await loadOlder(version), current };
  }

  it('starts empty in a request that beginRequest() starts', async () => {
    const { older, current } = await load();
    const module = Promise.resolve('loaded');
    const seen = current.beginRequest(() => ({
      user: current.readAuthState()?.user,
      olderUser: older.getUser(),
      nonce: current.pageNonce(),
      call: current.readAppCallScope(),
      module: current.recordRenderImport('src/lazy.ts', module),
    }));
    expect(seen).toEqual({
      user: null,
      olderUser: null,
      nonce: undefined,
      call: undefined,
      module,
    });
  });

  it('keeps what beginRequest() sets apart from the next one', async () => {
    const { current } = await load();
    current.beginRequest(() => {
      current.setPageNonce('one');
      current.withAuthState({ user: ada, state: null }, () => {
        expect(current.readAuthState()?.user).toBe(ada);
        expect(current.pageNonce()).toBe('one');
        expect(current.beginRequest(() => current.readAuthState()?.user)).toBeNull();
        expect(current.beginRequest(() => current.pageNonce())).toBeUndefined();
      });
    });
  });

  it('answers a request with a signed-in user and a policy', async () => {
    const { current } = await load();
    const app = new Hono()
      .use(current.createCspMiddleware({ config: true }))
      .use((_c, next) => current.withAuthState({ user: ada, state: null }, next))
      .get('/', (c) => {
        current.setPageNonce(String(c.get('secureHeadersNonce' as never)));
        const user = current.beginRequest(() => current.readAuthState()?.user);
        return c.html(`${user?.id} ${current.pageNonce()}`);
      });
    const response = await current.withRuntimeEnv({}, () => app.request('/'));
    const [user, nonce] = (await response.text()).split(' ');
    expect(user).toBe('ada');
    expect(response.headers.get('content-security-policy')).toContain(`'nonce-${nonce}'`);
  });

  it('runs beginRequest() in a request that the older version began, if both keep requests in one place', async () => {
    const { older, current } = await load();
    const key = {};
    const visits = current.requestLocal(() => ({ count: 0 }));
    const pool = () =>
      current.getRuntimeRequestResource(
        key,
        () => ({}),
        () => ({}),
      );
    if (version === '1.16') {
      older.openRequest(() => {
        expect(current.beginRequest(() => current.readAuthState()?.user)).toBeNull();
      });
      return;
    }
    older.openRequest(() => {
      older.signIn(ada);
      visits.get().count++;
      const outer = pool();
      current.beginRequest(() => {
        expect(current.readAuthState()?.user).toBe(ada);
        expect(visits.get().count).toBe(1);
        expect(pool()).toBe(outer);
      });
      current.withAuthState({ user: { id: 'bob' } as AuthUser, state: null }, () => {
        expect(older.getUser()?.id).toBe('bob');
      });
    });
    current.beginRequest(() => {
      expect(visits.get().count).toBe(0);
      expect(pool()).not.toBe(pool());
    });
  });
});
