/** App calls in this version of Void beside void 1.21, which a dependency loads. */
import { appCallBindingName } from '@void/deploy-core';
import { VoidHeader } from '@void/edge';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const person = { email: 'ada@example.test', name: null, sub: null };
const incoming = { target: 'inbox', app: 'dashboard', depth: 2, person: null };

const loadOld = () => import('../fixtures/void-1.21-app-call.ts');
const loadCurrent = async () => ({
  ...(await import('../../src/runtime/app-call/state.ts')),
  ...(await import('../../src/runtime/app-call/caller.ts')),
  ...(await import('../../src/runtime/app-call/send.ts')),
  ...(await import('../../src/runtime/env/runtime.ts')),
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
      return { old, current: await loadCurrent() };
    }
    const current = await loadCurrent();
    return { old: await loadOld(), current };
  }

  it('shows the older version the app call that this one recorded', async () => {
    const { old, current } = await load();
    current.withRuntimeEnv({}, () => {
      current.recordAppCallScope({ incoming, outgoing: null });
      expect(old.readAppCallScope()?.incoming).toEqual(incoming);
    });
  });

  it('reads the app call that the older version recorded', async () => {
    const { old, current } = await load();
    current.withRuntimeEnv({}, () => {
      old.recordAppCallScope({ incoming, outgoing: null });
      expect(current.getCaller()).toEqual({ app: 'dashboard' });
      expect(current.readAppCallScope()?.incoming?.depth).toBe(2);
    });
  });

  it('sends the user that the older version recorded without an end', async () => {
    const { old, current } = await load();
    const fetch = vi.fn(async (_request: Request) => new Response());
    await current.withRuntimeEnv({ [appCallBindingName('inbox')]: { fetch } }, async () => {
      old.recordAppCallScope({ incoming: null, outgoing: null });
      old.noteVerifiedAccessPerson(person);
      await current.sendAppCall('inbox', '/', undefined, 'request');
    });
    expect(fetch.mock.calls[0]?.[0].headers.get(VoidHeader.CallerEmail.name)).toBe(person.email);
  });
});
