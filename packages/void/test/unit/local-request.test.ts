/** What a call of the app to itself with `fetch` from `void/client` shares with its caller. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vite-plus/test';
import { readAppCallScope, recordAppCallScope } from '../../src/runtime/app-call/state.ts';
import type { AppCallScope } from '../../src/runtime/app-call/state.ts';
import { createServerFetch } from '../../src/runtime/client/fetch-server.ts';
import { createD1SessionAccess } from '../../src/runtime/db/session.ts';
import {
  getRuntimeRequestResource,
  withFrameworkRequest,
  withRuntimeEnv,
  withRuntimeRequest,
} from '../../src/runtime/env/runtime.ts';
import { beginRequest, requestLocal, waitUntil } from '../../src/runtime/request-local.ts';

const visitor = { cookie: 'session=ada' };
const other = { headers: { cookie: 'session=bob' } };
const user = requestLocal(() => ({ name: 'nobody' }));
const key = {};
const connection = () =>
  getRuntimeRequestResource(
    key,
    () => ({}),
    () => ({}),
  );

/** Runs `caller` in a visitor's request, with a `fetch` that `route` answers. */
function callingItself(route: () => unknown) {
  const requestContext = new AsyncLocalStorage<{ request: Request }>();
  const fetch = createServerFetch(
    async () => Response.json((await route()) ?? null),
    () => requestContext,
    'http://localhost',
  );
  const visit = <T>(caller: () => T): T =>
    requestContext.run({ request: new Request('http://localhost/', { headers: visitor }) }, caller);
  return { fetch, visit };
}

describe('a call of the app to itself', () => {
  it('has request locals of its own', async () => {
    const { fetch, visit } = callingItself(() => {
      const before = user.get().name;
      user.set({ name: 'inner' });
      return before;
    });
    await withRuntimeEnv({}, () =>
      visit(async () => {
        user.set({ name: 'outer' });
        expect([await fetch('/'), await fetch('/', other)]).toEqual(['nobody', 'nobody']);
        expect(user.get().name).toBe('outer');
      }),
    );
  });

  it("shares the caller's database connection unless it has other credentials", async () => {
    const used: Array<unknown> = [];
    const { fetch, visit } = callingItself(() => void used.push(connection(), connection()));
    await withRuntimeEnv({}, () =>
      visit(async () => {
        // The first query may be in the call, and its caller goes on with that connection.
        await fetch('/');
        const own = connection();
        await fetch('/', { headers: { ...visitor } });
        expect(used).toEqual([own, own, own, own]);
        expect(used.every((value) => value === own)).toBe(true);
        used.length = 0;
        await fetch('/', other);
        expect(used[0]).toBe(used[1]);
        expect(used[0]).not.toBe(own);
      }),
    );
  });

  it("shares the caller's D1 session in both directions, whoever it is for", async () => {
    const sessions = vi.fn(() => ({ getBookmark: () => 'bookmark-' + sessions.mock.calls.length }));
    const access = createD1SessionAccess('DB');
    const { fetch, visit } = callingItself(() => {
      access.getSession();
      return access.getBookmark();
    });
    await withRuntimeEnv({ DB: { withSession: sessions } }, () =>
      visit(async () => {
        expect(await fetch('/', other)).toBe('bookmark-1');
        expect(access.getBookmark()).toBe('bookmark-1');
        expect(await fetch('/')).toBe('bookmark-1');
      }),
    );
    expect(sessions).toHaveBeenCalledTimes(1);
  });

  it('starts each operation on the D1 primary in a framework request, as its caller does', async () => {
    const sessions = vi.fn((_start: unknown) => ({ getBookmark: () => null }));
    const access = createD1SessionAccess('DB');
    const { fetch, visit } = callingItself(() => void access.getSession());
    await withFrameworkRequest({ DB: { withSession: sessions } }, () => visit(() => fetch('/')));
    expect(sessions).toHaveBeenCalledWith('first-primary');
  });

  it('keeps the caller waiting for its background work, and reports its failure there', async () => {
    const done: Array<string> = [];
    const { fetch } = callingItself(() => {
      waitUntil(
        new Promise((resolve) => {
          setTimeout(resolve, 5);
        }).then(() => done.push('inner')),
      );
    });
    await withRuntimeRequest({}, () => fetch('/'));
    expect(done).toEqual(['inner']);

    const failing = callingItself(() => waitUntil(Promise.reject(new Error('publish failed'))));
    await expect(withRuntimeRequest({}, () => failing.fetch('/', other))).rejects.toThrow(
      'publish failed',
    );
  });

  it("is a request of Void's, also when app code started its caller", async () => {
    const { fetch } = callingItself(() => {
      user.set({ name: 'route' });
      const first = connection();
      return [beginRequest(() => user.get().name), connection() === first];
    });
    await beginRequest(async () => {
      user.set({ name: 'outer' });
      expect(await fetch('/')).toEqual(['route', true]);
      expect(user.get().name).toBe('outer');
    });
    expect(await fetch('/')).toEqual(['route', true]);
  });

  it("goes on with the caller's app call, but for nobody with other credentials", async () => {
    const person = { email: 'ada@example.test', name: null, sub: null };
    const scopes: Array<AppCallScope> = [
      { incoming: null, outgoing: { grant: 'for-ada' } },
      { incoming: { target: 'inbox', app: 'dashboard', depth: 2, person }, outgoing: null },
    ];
    for (const scope of scopes) {
      const { fetch, visit } = callingItself(() => readAppCallScope());
      await withRuntimeEnv({}, () =>
        visit(async () => {
          recordAppCallScope(scope);
          expect(await fetch('/')).toEqual(scope);
          expect(await fetch('/', other)).toEqual({
            incoming: scope.incoming && { ...scope.incoming, person: null },
            outgoing: null,
          });
          expect(readAppCallScope()).toBe(scope);
        }),
      );
    }
  });
});
