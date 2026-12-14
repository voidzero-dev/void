/**
 * The `void/auth/access-identity` entry. It exports only `getAccessIdentity()` and its type. It is
 * not `void/auth`, because importing that turns Void auth on, nor `void/auth/cloudflare-access`,
 * which loads Better Auth: the dev server loads modules unbundled, and Better Auth needs
 * `node:crypto`, which default apps don't enable.
 */
import { DEV_ACCESS_EMAIL, readDispatchAccess } from './dispatch-access.ts';
import type { AccessIdentity } from './dispatch-access.ts';

export type { AccessIdentity };

/**
 * Returns the visitor that Cloudflare Access signed in, as verified by Void platform dispatch for
 * this project. Returns `null` when the request carries no such identity: on a public project, on
 * a host whose Access application the platform doesn't manage, outside the Void platform, and for
 * anything else, so callers fail closed. On Void's dev server, in apps that use Void's routes,
 * `VOID_DEV_ACCESS_EMAIL` supplies the identity instead.
 */
export function getAccessIdentity(request: Pick<Request, 'headers'>): AccessIdentity | null {
  const dispatched = readDispatchAccess(request.headers);
  if (dispatched !== undefined) {
    return dispatched.identity;
  }
  const devEmail = (globalThis as { [DEV_ACCESS_EMAIL]?: unknown })[DEV_ACCESS_EMAIL];
  return typeof devEmail === 'string' ? { email: devEmail, name: null, sub: null } : null;
}
