import { describe, expect, it, vi } from 'vite-plus/test';
import { authContext, getSession, getUser } from '../../src/runtime/auth/index.ts';
import type { AuthState, AuthUser } from '../../src/runtime/auth/index.ts';
import { withAuthState } from '../../src/runtime/auth/state.ts';
import { withRuntimeEnv } from '../../src/runtime/env/runtime.ts';

const user = {
  id: 'u1',
  email: 'a@b.c',
  emailVerified: false,
  name: 'A',
  image: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
} satisfies AuthUser;
const state = {
  user,
  session: {
    id: 's1',
    token: 't1',
    userId: user.id,
    expiresAt: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  },
} satisfies AuthState;

describe('auth state', () => {
  it('exposes the request user via getUser/getSession, and null outside a request', async () => {
    expect(getUser()).toBeNull();
    expect(getSession()).toBeNull();

    await withRuntimeEnv({}, async () => {
      expect(getUser()).toBeNull();
      await withAuthState({ user, state }, async () => {
        await Promise.resolve();
        expect(getUser()).toBe(user);
        expect(getSession()).toBe(state);
      });
    });
    // Each request starts signed out, whatever the last one set.
    withRuntimeEnv({}, () => {
      expect(getUser()).toBeNull();
    });

    expect(getUser()).toBeNull();
    expect(getSession()).toBeNull();
  });

  it('keeps the deprecated authContext.getStore() readable as a per-request object', async () => {
    expect(authContext.getStore()).toBeUndefined();
    await withRuntimeEnv({}, async () => {
      const store = authContext.getStore() as { cache?: Map<string, number> } | undefined;
      expect(store).toEqual({ user: null, state: null });
      // Borrowers stash their own fields here today; they now survive without auth.
      store!.cache = new Map([['k', 1]]);
      expect((authContext.getStore() as typeof store)?.cache?.get('k')).toBe(1);
    });
  });

  it('shares the auth handle across module re-evaluations', async () => {
    // resetModules re-evaluates the modules, like a second module load.
    vi.resetModules();
    const writer = await import('../../src/runtime/auth/state.ts');
    vi.resetModules();
    const reader = await import('../../src/runtime/auth/index.ts');

    await withRuntimeEnv({}, () =>
      writer.withAuthState({ user, state }, async () => {
        expect(reader.getUser()).toBe(user);
      }),
    );
  });
});
