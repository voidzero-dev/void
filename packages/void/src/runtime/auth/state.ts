import { requestLocal, sharedRequestLocal } from '../request-local.ts';
import type { RequestLocal } from '../request-local.ts';
import { peekRequestLocal } from '../request-scope.ts';
import type { AuthState, AuthUser } from './index.ts';

export type AuthContextStore = { user: AuthUser | null; state: AuthState | null };

const signedOut = (): AuthContextStore => ({ user: null, state: null });

/**
 * The signed-in user for the current request, kept in a request local.
 *
 * Stored on `globalThis` under a `Symbol.for` key so duplicate module loads (Void's
 * bundled runtime and Vite's SSR module runner when app code imports `void/auth`)
 * read the handle the auth middleware wrote.
 */
const AUTH_STATE_SYMBOL: unique symbol = Symbol.for('void.authState.v1');
const shared = globalThis as { [AUTH_STATE_SYMBOL]?: RequestLocal<AuthContextStore> };
shared[AUTH_STATE_SYMBOL] ??= requestLocal(signedOut);
const authState = sharedRequestLocal(shared[AUTH_STATE_SYMBOL], signedOut);

/** The current request's auth state, or `undefined` outside a request. */
export function readAuthState(): AuthContextStore | undefined {
  return peekRequestLocal(authState);
}

/** Set `store` as this request's signed-in user, then run `fn`. Throws outside a request. */
export function withAuthState<T>(store: AuthContextStore, fn: () => T): T {
  authState.set(store);
  return fn();
}
