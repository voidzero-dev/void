import type { BetterAuthOptions } from 'better-auth';
import type { VoidAuthConfigContext } from './index.ts';

/** Thrown when an auth.ts config function reads `request`, which it no longer receives. */
export const AUTH_CONFIG_REQUEST_REMOVED =
  'auth: The auth.ts config function runs once for each origin, so it receives no request. Use `origin` for the site address, and read per-request values in Better Auth hooks. See https://void.cloud/guide/auth#config-per-origin';

/** What an auth.ts config function receives. `request` throws instead of leaking one visitor. */
export function userConfigContext(
  defaults: BetterAuthOptions,
  env: Record<string, unknown>,
  dialect: VoidAuthConfigContext['dialect'],
  origin: string,
): VoidAuthConfigContext {
  const context = { defaults, env, dialect, origin };
  Object.defineProperty(context, 'request', {
    get() {
      throw new Error(AUTH_CONFIG_REQUEST_REMOVED);
    },
  });
  return context;
}
