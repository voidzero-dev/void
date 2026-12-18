import type { Auth, BetterAuthOptions, Session, User } from 'better-auth';
import type { Context, Env } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { readAuthState } from './state.ts';

/**
 * Filled in by the generated `.void/auth.d.ts` with the user and session types
 * Better Auth infers from the app's `auth.ts`. Empty when the app has no
 * `auth.ts`, so `AuthUser`/`AuthSession` fall back to Better Auth's base shapes.
 *
 * `AuthUser`/`AuthSession` stay type aliases (not merged interfaces) so they
 * remain assignable to `Record<string, unknown>`, and a union config (a function
 * form that returns different shapes per branch) stays a valid union type.
 */
export interface VoidAuthTypes {}

/**
 * Better Auth's inferred `{ user, session }` for an `auth.ts` default export.
 * Used by the generated `.void/auth.d.ts`; it lives here so `better-auth`
 * resolves from Void's own dependencies, not the app's.
 *
 * An `any` default export (an `auth.js` without `allowJs`, or an import that
 * does not resolve) keeps Better Auth's base shapes instead of a user type that
 * accepts any key. The tuple check also catches the error `any` of an untyped
 * import.
 */
export type InferAuthSession<T> = [unknown] extends [T]
  ? { user: User; session: Session }
  : Auth<
      Extract<T extends (...args: Array<never>) => infer R ? R : T, BetterAuthOptions>
    >['$Infer']['Session'];

export type AuthUser = VoidAuthTypes extends { user: infer U } ? U : User;
export type AuthSession = VoidAuthTypes extends { session: infer S } ? S : Session;

/** Better Auth's instance, including plugins configured by the app. */
export type InferAuthInstance<T> = [unknown] extends [T]
  ? Auth<BetterAuthOptions>
  : Auth<Extract<T extends (...args: Array<never>) => infer R ? R : T, BetterAuthOptions>>;

export type AuthInstance = VoidAuthTypes extends { auth: infer A } ? A : Auth<BetterAuthOptions>;

export type AuthState = {
  session: AuthSession;
  user: AuthUser;
};

export type VoidAuthConfigContext = {
  defaults: BetterAuthOptions;
  env: Record<string, unknown>;
  dialect: 'sqlite' | 'postgresql' | 'mysql';
  /**
   * The origin the Better Auth instance serves, such as `https://example.com`. Void builds one
   * instance for each origin and reuses it for later requests, so the config has no request;
   * read per-request values in hooks, such as `ctx.request`.
   */
  origin: string;
};

export type VoidAuthConfig =
  | BetterAuthOptions
  | ((ctx: VoidAuthConfigContext) => BetterAuthOptions);

/** @deprecated The shape of the deprecated `authContext`. */
export type AuthContextView = {
  getStore(): { user: AuthUser | null; state: AuthState | null } | undefined;
};

/**
 * @deprecated For your own per-request state, use `requestLocal()` from `void`. For the
 * signed-in user, use `getUser()` or `getSession()`. `authContext` will be removed in the
 * next minor release.
 */
export const authContext: AuthContextView = { getStore: readAuthState };

export function defineAuth<T extends VoidAuthConfig>(config: T): T {
  return config;
}

/** The signed-in user for the current request, or `null` (also outside a request). */
export function getUser(): AuthUser | null {
  return readAuthState()?.user ?? null;
}

/** The current request's session and user, or `null` (also outside a request). */
export function getSession(): AuthState | null {
  return readAuthState()?.state ?? null;
}

/** Returns the Better Auth instance serving this request. Void reuses one for each origin. */
export function getAuth(c: Context): AuthInstance {
  const auth = c.get('__voidAuth') as AuthInstance | undefined;
  if (!auth) {
    throw new Error(
      'Better Auth is not available for this request. Enable auth in void.config.ts.',
    );
  }
  return auth;
}

export function requireAuth<E extends Env & { Variables: { user: AuthUser | null } }>(
  c: Context<E>,
  options?: { throwRedirect?: string | undefined },
): AuthUser {
  const user = c.get('user');
  if (!user) {
    if (options?.throwRedirect !== undefined) {
      const status = c.req.method === 'GET' || c.req.method === 'HEAD' ? 302 : 303;
      throw new HTTPException(status, { res: c.redirect(options.throwRedirect, status) });
    }
    throw new HTTPException(401, { message: 'Unauthorized' });
  }
  return user;
}
