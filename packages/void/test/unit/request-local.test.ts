import { describe, expect, it, vi } from 'vite-plus/test';
import { pageNonce, setPageNonce } from '../../src/pages/page-nonce.ts';
import { recordPageRenderModules, recordRenderImport } from '../../src/pages/render-imports.ts';
import { getCaller } from '../../src/runtime/app-call/caller.ts';
import { readAppCallScope, recordAppCallScope } from '../../src/runtime/app-call/state.ts';
import type { AppCallScope } from '../../src/runtime/app-call/state.ts';
import { getUser } from '../../src/runtime/auth/index.ts';
import { withAuthState } from '../../src/runtime/auth/state.ts';
import {
  getRuntimeRequestResource,
  withRuntimeEnv,
  withRuntimeRequest,
} from '../../src/runtime/env/runtime.ts';
import { beginRequest, requestLocal, waitUntil } from '../../src/runtime/request-local.ts';
import { getRequestScope } from '../../src/runtime/request-scope.ts';
import {
  exemptFromRoutingRules,
  isRoutingRuleExempt,
} from '../../src/runtime/routing/rule-exemption.ts';
import {
  hasRuntimeCredential,
  recordRuntimeCredentials,
} from '../../src/runtime/routing/void-header-boundary.ts';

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
  });
});

describe('beginRequest', () => {
  const id = requestLocal(() => crypto.randomUUID());

  it('begins a request where none is running, and returns what the function returns', () => {
    const [first, again] = beginRequest(() => [id.get(), id.get()]);
    expect(again).toBe(first);
    expect(beginRequest(() => id.get())).not.toBe(first);
    expect(() => id.get()).toThrow('Begin one there with beginRequest() from void.');
  });

  it('begins a new one inside another, which keeps its own values', () => {
    beginRequest(() => {
      const outer = id.get();
      expect(beginRequest(() => id.get())).not.toBe(outer);
      expect(id.get()).toBe(outer);
    });
  });

  // Everything Void keeps for a request, except the CSP step's values (csp-middleware.test.ts) and a
  // test run's (below). `inside` is what `beginRequest()` leaves of what the request around it has.
  const person = { email: 'ada@example.test', name: null, sub: null };
  const signedIn = {
    id: '1',
    name: 'Ada',
    email: person.email,
    emailVerified: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const appCall = (scope: Partial<AppCallScope>) => () =>
    recordAppCallScope({ incoming: null, outgoing: null, ...scope });
  const incoming = { target: 'inbox', app: 'dashboard', depth: 3, person };
  const poolKey = {};
  const local = requestLocal(() => 'initial');
  it.each<{
    value: string;
    record: () => void;
    read: () => unknown;
    around: unknown;
    inside: unknown;
  }>([
    // The response being built.
    {
      value: "the page's nonce",
      record: () => setPageNonce('n1'),
      read: pageNonce,
      around: 'n1',
      inside: 'n1',
    },
    {
      value: "an app call's exemption from routing rules",
      record: exemptFromRoutingRules,
      read: isRoutingRuleExempt,
      around: true,
      inside: true,
    },
    {
      value: "the route gate's decision",
      record: appCall({ incoming, routeGate: 'admitted' }),
      read: () => readAppCallScope()?.routeGate,
      around: 'admitted',
      inside: 'admitted',
    },
    // The chain of app calls, which has a limit.
    {
      value: 'the calling app',
      record: appCall({ incoming }),
      read: () => [getCaller(), readAppCallScope()?.incoming?.depth],
      around: [{ app: 'dashboard' }, 3],
      inside: [{ app: 'dashboard' }, 3],
    },
    // Who sent the request, and what was opened for it.
    {
      value: 'the user an app call is for',
      record: appCall({ incoming }),
      read: () => readAppCallScope()?.incoming?.person,
      around: person,
      inside: null,
    },
    {
      value: "the user this app's calls are for, and until when",
      record: appCall({ outgoing: { person, endsAt: 60_000 } }),
      read: () => readAppCallScope()?.outgoing ?? null,
      around: { person, endsAt: 60_000 },
      inside: null,
    },
    {
      value: 'the signed-in user',
      record: () => withAuthState({ user: signedIn, state: null }, () => {}),
      read: () => getUser()?.email ?? null,
      around: person.email,
      inside: null,
    },
    {
      value: 'a credential the request proved',
      record: () => recordRuntimeCredentials(new Set(['project'])),
      read: () => hasRuntimeCredential('project'),
      around: true,
      inside: false,
    },
    {
      value: "the app's request locals",
      record: () => local.set('set'),
      read: () => local.get(),
      around: 'set',
      inside: 'initial',
    },
    {
      value: 'the database pool',
      record: () => {},
      read: () =>
        getRuntimeRequestResource(
          poolKey,
          () => 'shared',
          () => 'for one query',
        ),
      around: 'shared',
      inside: 'for one query',
    },
    {
      value: 'the D1 session',
      record: () => {},
      read: () => getRequestScope()?.sharesD1Session,
      around: true,
      inside: false,
    },
  ])('keeps or drops $value', ({ record, read, around, inside }) => {
    withRuntimeEnv({}, () => {
      record();
      expect(read()).toEqual(around);
      expect(beginRequest(read)).toEqual(inside);
      expect(beginRequest(() => beginRequest(read))).toEqual(inside);
      expect(read()).toEqual(around);
    });
  });

  it('records the modules a page render imports in it', async () => {
    await withRuntimeEnv({}, async () => {
      const used = recordPageRenderModules();
      await beginRequest(() => recordRenderImport('src/Chart.tsx', Promise.resolve()));
      expect(await used()).toEqual(['src/Chart.tsx']);
    });
  });

  it("keeps the invocation's own waitUntil", async () => {
    const kept: Array<Promise<unknown>> = [];
    const host = { waitUntil: (promise: Promise<unknown>) => void kept.push(promise) };
    withRuntimeEnv({}, () => beginRequest(() => waitUntil(Promise.resolve())), host);
    expect(kept).toHaveLength(1);
  });

  it("belongs to a test run around it, which waits for its work and reports the work's failure", async () => {
    const events: Array<string> = [];
    const later = async () => {};
    await withRuntimeRequest({}, () =>
      beginRequest(() => waitUntil(later().then(() => events.push('kept')))),
    );
    expect(events).toEqual(['kept']);
    await expect(
      withRuntimeRequest({}, () =>
        beginRequest(() => waitUntil(Promise.reject(new Error('publish failed')))),
      ),
    ).rejects.toThrow('publish failed');
  });
});

describe('withRuntimeRequest', () => {
  it('starts a new request even inside another', async () => {
    const id = requestLocal(() => crypto.randomUUID());
    const [outer, inner] = await withRuntimeRequest({}, async () => [
      id.get(),
      await withRuntimeRequest({}, () => id.get()),
    ]);
    expect(inner).not.toBe(outer);
  });
});

describe('Node targets', () => {
  it('open a request per app request', async () => {
    const { Hono } = await import('hono');
    const { createRoutingRuntime } = await import('../../src/runtime/routing/index.ts');
    const app = new Hono();
    const routing = createRoutingRuntime(app, { nodeTarget: true });
    app.use(routing.contextMiddleware);
    app.use(routing.requestMiddleware);
    const visits = requestLocal(() => ({ count: 0 }));
    app.get('/count', async (c) => {
      visits.get().count++;
      await Promise.resolve();
      return c.text(String(visits.get().count));
    });

    const counts = await Promise.all(
      [1, 2].map(async () => (await app.fetch(new Request('http://localhost/count'))).text()),
    );
    expect(counts).toEqual(['1', '1']);
  });
});
