/** What a call of the app to itself with `fetch` from `void/client` shares with its caller. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vite-plus/test';
import { readAppCallScope, recordAppCallScope } from '../../src/runtime/app-call/state.ts';
import type { AppCallScope } from '../../src/runtime/app-call/state.ts';
import { withAuthState } from '../../src/runtime/auth/state.ts';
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
const closed: Array<unknown> = [];
const connection = () =>
  getRuntimeRequestResource(
    key,
    () => ({}),
    () => ({}),
    (value) => void closed.push(value),
  );
/** What tells a visitor's calls apart from another user's: every header that can sign one in. */
const signIns = ['cookie', 'authorization', 'cf-access-jwt-assertion', 'void-access-email'];

/** Runs `caller` in a visitor's request, with a `fetch` that `route` answers. */
function callingItself(route: (request: Request) => unknown, headers: HeadersInit = visitor) {
  const requestContext = new AsyncLocalStorage<{ request: Request }>();
  const fetch = createServerFetch(
    async (request) => {
      const answer = await route(request);
      return answer instanceof Response ? answer : Response.json(answer ?? null);
    },
    () => requestContext,
    'http://localhost',
  );
  const visit = <T>(caller: () => T): T =>
    requestContext.run({ request: new Request('http://localhost/', { headers }) }, caller);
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
        for (const name of signIns) {
          used.length = 0;
          await fetch('/', { headers: { [name]: 'bob' } });
          expect(used[0]).toBe(used[1]);
          expect(used[0], name).not.toBe(own);
        }
      }),
    );
  });

  it("shares it only while the call sends the visitor's headers, or what fetch adds", async () => {
    const used: Array<unknown> = [];
    const { fetch, visit } = callingItself(() => void used.push(connection()), {
      ...visitor,
      'x-tenant': 'one',
    });
    await withRuntimeEnv({}, () =>
      visit(async () => {
        const own = connection();
        await fetch('/', { method: 'POST', body: { a: 1 }, headers: { accept: 'text/plain' } });
        await fetch('/', { headers: { 'x-tenant': 'one' } });
        expect(used.every((value) => value === own)).toBe(true);
        // An app can sign a user in by any header.
        for (const name of ['x-api-key', 'x-tenant']) {
          used.length = 0;
          await fetch('/', { headers: { [name]: 'bob' } });
          expect(used[0]).not.toBe(own);
        }
      }),
    );
  });

  it("doesn't share it with a signed-in user who has no request, as in a WebSocket room", async () => {
    const used: Array<unknown> = [];
    const { fetch } = callingItself(() => void used.push(connection()));
    const ada = { user: { id: 'ada' } as never, state: null };
    await withRuntimeEnv({}, async () => {
      const own = connection();
      await fetch('/');
      expect(used[0]).toBe(own);
      await withAuthState(ada, () => fetch('/'));
      expect(used[1]).not.toBe(own);
    });
  });

  describe('its own database connection', () => {
    const own = { headers: { authorization: 'bob' } };
    const settle = () =>
      new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
    const text = (parts: Array<string>) =>
      new Response(
        new ReadableStream({
          pull(controller) {
            connection();
            const part = parts.shift();
            if (part === undefined) {
              controller.close();
            } else {
              controller.enqueue(new TextEncoder().encode(part));
            }
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );

    it('closes when the call has answered', async () => {
      closed.length = 0;
      const { fetch, visit } = callingItself(() => void connection());
      await withRuntimeEnv({}, () =>
        visit(async () => {
          const callers = connection();
          for (let call = 1; call <= 20; call++) {
            await fetch('/', own);
            await settle();
            expect(closed).toHaveLength(call);
          }
          await Promise.all(Array.from({ length: 20 }, () => fetch('/', own)));
          await settle();
          expect(new Set(closed).size).toBe(40);
          await fetch('/');
          await settle();
          expect(closed).toHaveLength(40);
          expect(closed).not.toContain(callers);
        }),
      );
    });

    it('closes when a streamed answer was read or cancelled', async () => {
      closed.length = 0;
      const { fetch, visit } = callingItself(() => text(['a', 'b']));
      await withRuntimeEnv({}, () =>
        visit(async () => {
          const read = ((await fetch('/', own)) as ReadableStream<Uint8Array>).getReader();
          await read.read();
          await settle();
          expect(closed).toHaveLength(0);
          await read.read();
          await read.read();
          await settle();
          expect(closed).toHaveLength(1);

          const cancelled = ((await fetch('/', own)) as ReadableStream<Uint8Array>).getReader();
          await cancelled.read();
          await cancelled.cancel();
          await settle();
          expect(closed).toHaveLength(2);
        }),
      );
    });

    it('closes when the call or its answer fails, and when nobody waits for it any more', async () => {
      closed.length = 0;
      const { fetch, visit } = callingItself(async ({ url }) => {
        connection();
        if (url.endsWith('/throws')) {
          throw new Error('no answer');
        }
        if (url.endsWith('/late')) {
          await new Promise((resolve) => {
            setTimeout(resolve, 10);
          });
          return text(['late']);
        }
        return new Response(
          new ReadableStream({
            pull() {
              throw new Error('broke off');
            },
          }),
        );
      });
      await withRuntimeEnv({}, () =>
        visit(async () => {
          await expect(fetch('/throws', { ...own, retry: 0 })).rejects.toThrow('no answer');
          await settle();
          expect(closed).toHaveLength(1);
          await expect(fetch('/breaks', { ...own, retry: 0 })).rejects.toThrow('broke off');
          await settle();
          expect(closed).toHaveLength(2);
          const signal = AbortSignal.timeout(2);
          await expect(fetch('/late', { ...own, retry: 0, signal })).rejects.toThrow('timeout');
          await vi.waitFor(() => expect(closed).toHaveLength(3));
        }),
      );
    });

    it('closes after the waitUntil() work of the call', async () => {
      closed.length = 0;
      let finish = () => {};
      const { fetch, visit } = callingItself(() => {
        const first = connection();
        waitUntil(
          new Promise<void>((resolve) => {
            finish = resolve;
          }).then(() => expect(connection()).toBe(first)),
        );
      });
      await withRuntimeEnv({}, () =>
        visit(async () => {
          await fetch('/', own);
          await settle();
          expect(closed).toHaveLength(0);
          finish();
          await settle();
          expect(closed).toHaveLength(1);
        }),
      );
    });
  });

  it("signs in as the visitor, by each header the call doesn't bring itself", async () => {
    const adas = {
      cookie: 'session=ada',
      authorization: 'ada',
      'cf-access-jwt-assertion': 'ada',
      'void-access-email': 'ada@example.test',
      'x-other': 'not a credential',
    };
    const { 'x-other': _other, ...credentials } = adas;
    const { fetch, visit } = callingItself(({ headers }) => {
      return Object.fromEntries([...headers].filter(([name]) => name in adas));
    }, adas);
    await visit(async () => {
      expect(await fetch('/')).toEqual(credentials);
      expect(await fetch('/', { headers: { authorization: 'bob' } })).toEqual({
        ...credentials,
        authorization: 'bob',
      });
      // The token and the identity that dispatch verified name one person.
      expect(await fetch('/', { headers: { 'cf-access-jwt-assertion': 'bob' } })).toEqual({
        cookie: 'session=ada',
        authorization: 'ada',
        'cf-access-jwt-assertion': 'bob',
      });
    });
  });

  it("reads a streamed request body in the caller's request", async () => {
    const encode = (value: string) => new TextEncoder().encode(value);
    const stream = (seen: Array<string>, fail = false) =>
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            seen.push(user.get().name);
            if (seen.length === 3) {
              if (fail) {
                throw new Error('upload broke off');
              }
              controller.close();
            } else {
              controller.enqueue(encode(String(seen.length)));
            }
          },
          cancel(reason) {
            seen.push(`${user.get().name} cancelled: ${String(reason)}`);
          },
        },
        { highWaterMark: 0 },
      );
    async function* generate(seen: Array<string>) {
      try {
        seen.push(user.get().name);
        yield encode('1');
        seen.push(user.get().name);
        yield encode('2');
      } finally {
        seen.push(user.get().name);
      }
    }
    const { fetch, visit } = callingItself(async (request) => {
      user.set({ name: 'inner' });
      if (request.url.endsWith('/stop')) {
        const reader = request.body!.getReader();
        await reader.read();
        await reader.cancel('enough');
        return 'stopped';
      }
      return request.text();
    });
    const post = (path: string, body: unknown) =>
      fetch(path, { method: 'POST', retry: 0, ...own(body) });
    const own = (body: unknown) => ({ body: body as ReadableStream, duplex: 'half' as const });

    await withRuntimeEnv({}, () =>
      visit(async () => {
        user.set({ name: 'outer' });
        for (const body of [stream, generate]) {
          const seen: Array<string> = [];
          expect(await post('/', body(seen))).toBe('12');
          expect(seen).toEqual(['outer', 'outer', 'outer']);
        }

        const stopped: Array<string> = [];
        expect(await post('/stop', stream(stopped))).toBe('stopped');
        expect(stopped).toEqual(['outer', 'outer cancelled: enough']);
        const returned: Array<string> = [];
        expect(await post('/stop', generate(returned))).toBe('stopped');
        expect(returned).toEqual(['outer', 'outer']);

        const failed: Array<string> = [];
        await expect(post('/', stream(failed, true))).rejects.toThrow('upload broke off');
        expect(failed).toEqual(['outer', 'outer', 'outer']);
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
          for (const name of signIns) {
            expect(await fetch('/', { headers: { [name]: 'bob' } }), name).toEqual({
              incoming: scope.incoming && { ...scope.incoming, person: null },
              outgoing: null,
            });
          }
          expect(readAppCallScope()).toBe(scope);
        }),
      );
    }
  });
});
