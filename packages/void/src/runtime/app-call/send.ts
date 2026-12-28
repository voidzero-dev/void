/**
 * Sends app-to-app calls (record 0105): `callApp()` from `void/apps`, and the live relay's
 * subscriptions, which go as the app alone. Framework-internal; `void/apps` is the public entry.
 */
import { appCallBindingName, appCallDevUrlVariable } from '@void/deploy-core';
import { deadline, within } from '@void/deploy-core/async';
import { VoidHeader } from '@void/edge';
import {
  decodePersonGrant,
  isAppCallErrorCode,
  isWebSocketUpgrade,
  setAppCallPersonHeaders,
} from '@void/edge/app-call';
import type { AppCallErrorCode, AppCallPerson } from '@void/edge/app-call';
import { stripAtVoidEdge } from '@void/edge/void-header-strip';
import type { AppName } from '../../app-names.ts';
import { DEV_ACCESS_EMAIL } from '../auth/dispatch-access.ts';
import { readRuntimeEnv } from '../env/current.ts';
import { onWorkerd, waitUntil } from '../request-local.ts';
import { readAppCallScope } from './state.ts';
import type { AppCallScope } from './state.ts';

/** Without a `signal` in `init`, a call aborts if the callee's headers take longer than this. */
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Why `callApp()` failed:
 *
 * - `not_configured`: this app has no target for that name, as in `void dev` without
 *   `VOID_APP_<NAME>_URL`. Thrown without a network call.
 * - `refused`: the callee doesn't list this app in `callers`, or the route's `allowApps` doesn't
 *   name it, or the call was too deep.
 * - `unavailable`: the platform is in maintenance, or the callee has no deployment, is suspended,
 *   threw, ran past its limits or couldn't be reached, as when its dev server isn't running.
 * - `timeout`: the `signal` in `init` or the `Request` input's own timed out, or without one in
 *   `init`, the callee's headers took over 5 seconds.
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

/** `VOID_DEV_ACCESS_EMAIL`, who a call from `void dev` is for when the app verified nobody. */
function devPerson(): AppCallPerson | null {
  const email = (globalThis as { [DEV_ACCESS_EMAIL]?: unknown })[DEV_ACCESS_EMAIL];
  return typeof email === 'string' ? { email, name: null, sub: null } : null;
}

/**
 * Says in `headers` who a call is for, on every target: the person whose request this is, until
 * that request's time is up, and nobody after it. A platform's grant carries its own end. There is
 * no `outgoing` in a request that is itself an app call, so calls for a person never chain, nor in
 * code that runs without a person's request, such as a cron.
 */
function setCallPerson(
  headers: Headers,
  outgoing: AppCallScope['outgoing'] | undefined,
  dev: boolean,
): void {
  if (!outgoing) {
    return;
  }
  if ('grant' in outgoing) {
    const exp = decodePersonGrant(outgoing.grant)?.grant.exp ?? 0;
    if (exp > Date.now() / 1000) {
      headers.set(VoidHeader.PersonAuth.name, outgoing.grant);
    }
    return;
  }
  const person = outgoing.person ?? (dev ? devPerson() : null);
  if (person && (outgoing.endsAt ?? Number.POSITIVE_INFINITY) > Date.now()) {
    setAppCallPersonHeaders(headers, person);
  }
}

/**
 * Who a call goes as. `request` carries the person on the current request when Void verified one,
 * for the request's first 60 seconds, as `callApp()` does. `app` never carries a person, even
 * inside a person's request, as the live relay's subscriptions must not.
 */
export type AppCallIdentity = 'request' | 'app';

/**
 * Opens a WebSocket on the callee. `signal` covers opening it and nothing after: a signal passed to
 * `fetch` would stay attached to the open connection. When it aborts first, the callee may still be
 * accepting, and would keep a connection nobody has, so a late one is closed.
 */
async function openAppSocket(opening: Promise<Response>, signal: AbortSignal): Promise<Response> {
  try {
    return await within(signal, () => opening);
  } catch (error) {
    const cleanup = opening.then(
      ({ webSocket }) => {
        webSocket?.accept();
        webSocket?.close(1001, 'The caller gave up');
      },
      () => {},
    );
    // Only workerd needs to keep the invocation alive. Test runs drain waitUntil()
    // before returning, and a stand-in may never answer.
    if (onWorkerd()) {
      waitUntil(cleanup);
    } else {
      void cleanup.catch(() => {});
    }
    throw error;
  }
}

/** Sends `callApp()`'s call, as `identity`. A WebSocket always goes as the app alone. */
export async function sendAppCall(
  name: AppName,
  input: string | Request,
  init: RequestInit | undefined,
  identity: AppCallIdentity,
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
  // A signal in `init` covers the whole call, body included, and replaces the default. The default
  // covers only the wait for the headers: leaving this function clears it, so a body that streams
  // for longer isn't cut off. A `Request` input's own signal always aborts the call too, where
  // `fetch` drops it for `init`'s.
  using headersTimeout = deadline(init?.signal ? Number.POSITIVE_INFINITY : DEFAULT_TIMEOUT_MS);
  const limit = init?.signal ?? headersTimeout;
  const signal = typeof input === 'string' ? limit : AbortSignal.any([input.signal, limit]);
  const headers = new Headers(
    init?.headers ?? (typeof input === 'string' ? undefined : input.headers),
  );
  const socket = isWebSocketUpgrade({ headers });
  // Never followed: `fetch` on `void dev` would send who the call is for to wherever it leads, and
  // through a binding any redirect, even to another site, would call that path on the callee.
  const source = new Request(
    typeof input === 'string' ? new URL(input, 'https://app-call.invalid') : input,
    { ...init, headers, signal: socket ? null : signal, redirect: 'manual' },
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
  if (identity === 'request' && !socket) {
    setCallPerson(request.headers, scope?.outgoing, dev !== undefined);
  }
  if (dev) {
    request.headers.set(VoidHeader.CallerProject.name, dev.project);
  }
  let response: Response;
  try {
    // An aborted signal stops `fetch` by itself, but a WebSocket's isn't passed to it.
    signal.throwIfAborted();
    const answer = binding ? binding.fetch(request) : fetch(request);
    response = await (socket ? openAppSocket(answer, signal) : answer);
  } catch (error) {
    if (
      signal.aborted &&
      signal.reason instanceof DOMException &&
      signal.reason.name === 'TimeoutError'
    ) {
      throw new AppCallError('timeout', `callApp("${name}") timed out.`, { cause: error });
    }
    // The caller's own cancellation stays its own error.
    if (signal.aborted) {
      throw error;
    }
    throw new AppCallError('unavailable', `callApp("${name}"): the call couldn't be delivered.`, {
      cause: error,
    });
  }
  const code = response.headers.get(VoidHeader.AppError.name);
  if (isAppCallErrorCode(code)) {
    await response.body?.cancel();
    throw new AppCallError(code, `callApp("${name}"): ${code}.`);
  }
  return response;
}
