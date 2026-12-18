/**
 * `void/apps`: calls to another app (record 0105).
 *
 * The caller declares the apps it calls in `void.config.ts` (`apps: { inbox: { project } }`) and
 * calls them by name. On a Void platform the call goes through dispatch, which checks that the
 * callee lists this app, and carries the person on the current request when Void verified one.
 */
import { appCallBindingName, appCallDevUrlVariable } from '@void/deploy-core';
import { VoidHeader } from '@void/edge';
import {
  decodePersonGrant,
  isAppCallErrorCode,
  setAppCallPersonHeaders,
} from '@void/edge/app-call';
import type { AppCallErrorCode, AppCallPerson } from '@void/edge/app-call';
import { stripAtVoidEdge } from '@void/edge/void-header-strip';
import type { AppName } from '../../app-names.ts';
import { DEV_ACCESS_EMAIL } from '../auth/dispatch-access.ts';
import { readRuntimeEnv } from '../env/current.ts';
import { readAppCallScope } from './state.ts';
import type { AppCallScope } from './state.ts';

export type { AppCallErrorCode, AppName };

/** Without a `signal`, a call aborts after this long. */
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Why `callApp()` failed:
 *
 * - `not_configured`: this app has no target for that name, as in `void dev` without
 *   `VOID_APP_<NAME>_URL`. Thrown without a network call.
 * - `refused`: the callee doesn't list this app in `callers`, or the route's `allowApps` doesn't
 *   name it, or the call was too deep.
 * - `unavailable`: the platform is in maintenance, or the callee has no deployment, is suspended,
 *   threw or ran past its limits.
 * - `timeout`: the call's `signal` timed out, 5 seconds by default.
 */
export class AppCallError extends Error {
  override name = 'AppCallError';
  readonly code: AppCallErrorCode;

  constructor(code: AppCallErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/** Set by the dev route module only, from `VOID_APP_<NAME>_URL` and the linked project. */
export const DEV_APP_CALLS: unique symbol = Symbol.for('void.devAppCalls.v1');

/** What `void dev` knows about calls to other apps' dev servers. */
export type DevAppCallTargets = {
  /** This app's own project, which the other dev server looks up in its `callers`. */
  project: string;
  /** Each app's dev server, by name. */
  urls: Readonly<Record<string, string>>;
};

type AppCallFetcher = { fetch(request: Request): Promise<Response> };

function readDevTargets(): DevAppCallTargets | undefined {
  return (globalThis as { [DEV_APP_CALLS]?: DevAppCallTargets })[DEV_APP_CALLS];
}

/** The grant, while it lasts. An expired one is left off and the call goes as the app alone. */
function liveGrant(outgoing: AppCallScope['outgoing']): string | null {
  if (!outgoing || !('grant' in outgoing)) {
    return null;
  }
  const exp = decodePersonGrant(outgoing.grant)?.grant.exp ?? 0;
  return exp > Date.now() / 1000 ? outgoing.grant : null;
}

/**
 * The person a native or dev call states itself: the one `cloudflareAccess()` verified, or on
 * `void dev` `VOID_DEV_ACCESS_EMAIL`. A request that is itself an app call has none, so calls
 * for a person never chain.
 */
function statedPerson(scope: AppCallScope | undefined, dev: boolean): AppCallPerson | null {
  if (scope?.incoming) {
    return null;
  }
  if (scope?.outgoing && 'person' in scope.outgoing) {
    return scope.outgoing.person;
  }
  const email = dev ? (globalThis as { [DEV_ACCESS_EMAIL]?: unknown })[DEV_ACCESS_EMAIL] : null;
  return typeof email === 'string' ? { email, name: null, sub: null } : null;
}

/**
 * Calls `input` (a path such as `/api/notifications`, or a `Request`) on the app this app's config
 * names `name` in `apps`, and returns the callee's response, whatever its status. The call carries
 * the person on the current request when Void verified one, and otherwise goes as this app alone,
 * as from crons, queues and Durable Objects. Throws `AppCallError` when the call was refused or
 * couldn't be delivered.
 *
 * Without a `signal` in `init`, the call aborts after 5 seconds. Pass a shorter
 * `AbortSignal.timeout()` for a call on a page's critical path.
 */
export async function callApp(
  name: AppName,
  input: string | Request,
  init?: RequestInit,
): Promise<Response> {
  const binding = readRuntimeEnv()?.[appCallBindingName(name)] as AppCallFetcher | undefined;
  const dev = binding ? undefined : readDevTargets();
  const devUrl = dev?.urls[name];
  if (!binding && !devUrl) {
    throw new AppCallError(
      'not_configured',
      dev
        ? `callApp("${name}"): set ${appCallDevUrlVariable(name)} to the URL of "${name}"'s void dev server to call it from void dev.`
        : `callApp("${name}"): this app has no target for "${name}". Declare it in \`apps\` in void.config.ts with the project to call.`,
    );
  }
  const signal = init?.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const source = new Request(
    typeof input === 'string' ? new URL(input, 'https://app-call.invalid') : input,
    { ...init, signal },
  );
  const url = new URL(source.url);
  const request = new Request(
    devUrl ? new URL(`${url.pathname}${url.search}`, devUrl) : url,
    source,
  );
  // Only the SDK says who the call is for.
  stripAtVoidEdge(request.headers, 'request');
  const scope = readAppCallScope();
  request.headers.set(VoidHeader.CallerDepth.name, String(scope?.incoming?.depth ?? 0));
  const grant = liveGrant(scope?.outgoing ?? null);
  if (grant) {
    request.headers.set(VoidHeader.PersonAuth.name, grant);
  }
  const stated = grant ? null : statedPerson(scope, dev !== undefined);
  if (stated) {
    setAppCallPersonHeaders(request.headers, stated);
  }
  if (dev) {
    request.headers.set(VoidHeader.CallerProject.name, dev.project);
  }
  let response: Response;
  try {
    response = binding ? await binding.fetch(request) : await fetch(request);
  } catch (error) {
    if (
      signal.aborted &&
      signal.reason instanceof DOMException &&
      signal.reason.name === 'TimeoutError'
    ) {
      throw new AppCallError('timeout', `callApp("${name}") timed out.`, { cause: error });
    }
    throw error;
  }
  const code = response.headers.get(VoidHeader.AppError.name);
  if (isAppCallErrorCode(code)) {
    await response.body?.cancel();
    throw new AppCallError(code, `callApp("${name}"): ${code}.`);
  }
  return response;
}
