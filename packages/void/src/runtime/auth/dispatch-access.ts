/**
 * `getAccessIdentity()`, which the root `void` entry exports, and the platform dispatch identity it
 * shares with `cloudflareAccess()`. It imports nothing from Better Auth or jose, so the helper loads
 * in an app without Void auth: the dev server loads modules unbundled, and Better Auth needs
 * `node:crypto`, which default apps don't enable. Only `getAccessIdentity` and `AccessIdentity` are
 * public; the rest is internal.
 */
import {
  ACCESS_AUDIENCE_HEADER,
  ACCESS_EMAIL_HEADER,
  ACCESS_IDENTITY_BINDING,
  ACCESS_NAME_HEADER,
  ACCESS_PROJECT_HEADER,
  ACCESS_SUB_HEADER,
} from '@void/edge';
import type { AppCallPerson } from '@void/edge/app-call';
import { readAppCallScope } from '../app-call/state.ts';
import { readRuntimeEnv } from '../env/current.ts';
import type { RuntimeEnv } from '../env/current.ts';

export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** The Access visitor that Void platform dispatch verified for this request. */
export type AccessIdentity = {
  /** The email address from the visitor's verified Access token. */
  email: string;
  /** The `name` from the verified token, or `null` when it carries none. */
  name: string | null;
  /** The visitor's Access user ID (`sub`), or `null` when the token has none. */
  sub: string | null;
};

/**
 * Set on `globalThis` by the routing module that Void compiles for its dev server, from
 * `VOID_DEV_ACCESS_EMAIL`. Production builds never set it.
 */
export const DEV_ACCESS_EMAIL: unique symbol = Symbol.for('void.devAccessEmail.v1');

/** `VOID_DEV_ACCESS_EMAIL`, who a call from `void dev` is for when the app verified nobody. */
export function devAccessPerson(): AppCallPerson | null {
  const email = (globalThis as { [DEV_ACCESS_EMAIL]?: unknown })[DEV_ACCESS_EMAIL];
  return typeof email === 'string' ? { email, name: null, sub: null } : null;
}

function decodeName(value: string | null): string | null {
  if (!value) {
    return null;
  }
  try {
    return nonEmptyString(decodeURIComponent(value));
  } catch {
    return null;
  }
}

/** The Worker's env when a Void platform deployed it with Access identity, otherwise `null`. */
function platformAccessEnv(): RuntimeEnv | null {
  const env = readRuntimeEnv();
  return env?.[ACCESS_IDENTITY_BINDING] === undefined ? null : env;
}

/** Whether a Void platform deployed this Worker with Access identity, so Access can sign people in. */
export function hasPlatformAccess(): boolean {
  return platformAccessEnv() !== null;
}

/** What platform dispatch verified for a request to a host whose Access it manages. */
type DispatchAccess = { identity: AccessIdentity | null; audience: string | null };

/**
 * Platform dispatch's verdict for this request, or `undefined` when dispatch doesn't manage Access
 * for the request's host: outside the platform, behind an older dispatch, on a public project, or
 * on a host whose Access application the owner manages themselves.
 *
 * Dispatch sets `Void-Access-Project` on every request to a host whose Access it manages, and
 * rejects such a request when the token doesn't verify. Only a dispatch that deletes client copies
 * of these headers deploys the binding, so a request through any other path can't make them
 * count. The project check keeps an identity verified for another project's hostname out.
 */
export function readDispatchAccess(headers: Headers): DispatchAccess | undefined {
  const env = platformAccessEnv();
  const project = headers.get(ACCESS_PROJECT_HEADER);
  if (!env || project === null) {
    return undefined;
  }
  const audience = nonEmptyString(headers.get(ACCESS_AUDIENCE_HEADER));
  const email = nonEmptyString(headers.get(ACCESS_EMAIL_HEADER));
  if (!email || typeof env.__PROJECT_ID !== 'string' || project !== env.__PROJECT_ID) {
    return { identity: null, audience };
  }
  return {
    identity: {
      email,
      name: decodeName(headers.get(ACCESS_NAME_HEADER)),
      sub: nonEmptyString(headers.get(ACCESS_SUB_HEADER)),
    },
    audience,
  };
}

/**
 * Returns the visitor that Cloudflare Access signed in, as verified by Void platform dispatch for
 * this project. Returns `null` when the request carries no such identity: on a public project, on
 * a host whose Access application the platform doesn't manage, outside the Void platform, and for
 * anything else, so callers fail closed. On Void's dev server, in apps that use Void's routes,
 * `VOID_DEV_ACCESS_EMAIL` supplies the identity instead.
 *
 * On a call from another app (`callApp()`), it returns the person that call is for, as Void verified
 * them on the caller's request, and `null` on a call as the app alone.
 */
export function getAccessIdentity(request: Pick<Request, 'headers'>): AccessIdentity | null {
  const appCall = readAppCallScope()?.incoming;
  if (appCall) {
    return appCall.person;
  }
  const dispatched = readDispatchAccess(request.headers);
  if (dispatched !== undefined) {
    return dispatched.identity;
  }
  const devEmail = (globalThis as { [DEV_ACCESS_EMAIL]?: unknown })[DEV_ACCESS_EMAIL];
  return typeof devEmail === 'string' ? { email: devEmail, name: null, sub: null } : null;
}
