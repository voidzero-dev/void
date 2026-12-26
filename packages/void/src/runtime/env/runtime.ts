import { readRequestResource } from '../request-local.ts';
import { getRequestScope, openRequest, runRequestToCompletion } from '../request-scope.ts';
import type { WaitUntilHost } from '../request-scope.ts';
/**
 * Public runtime env API — exposed via "void/_env".
 *
 * All exports from this module are accessible to user code.
 * Internal platform bindings (__VOID_*, __PROJECT_*) are filtered
 * from getRuntimeEnv() and blocked in getRuntimeBinding().
 */
import {
  envContext,
  asEnv,
  getRawRuntimeEnv,
  INTERNAL_BINDING_EXACT_NAMES,
  INTERNAL_BINDING_PREFIXES,
  isIsrActive,
} from './raw.ts';
import type { RuntimeEnv } from './raw.ts';

export type { RuntimeEnv };

/**
 * @internal Reuse a resource only within the current runtime request. Database clients pass
 * `outsideScope`, which also applies where a request doesn't share connections.
 */
export function getRuntimeRequestResource<T>(
  key: object,
  initialize: () => T,
  outsideScope?: () => T,
): T {
  const scope = getRequestScope();
  if (outsideScope && !scope?.sharesConnections) {
    return outsideScope();
  }
  if (!scope) {
    throw new Error('env: Request-scoped resource is unavailable outside a runtime handler.');
  }
  return readRequestResource(scope.resources, key, initialize);
}

/**
 * Run one of Void's entry points (fetch, cron, queue, email, Durable Object call) as one
 * request. Inside an existing request, such as a rewrite, only the env changes. `host` keeps
 * the invocation alive for `waitUntil()` work.
 */
export function withRuntimeEnv<T>(env: unknown, fn: () => T, host?: WaitUntilHost): T {
  return enterRequest(env, fn, true, host);
}

/**
 * @internal Run a framework's request (Astro, SvelteKit, Nuxt, React Router, TanStack
 * Start, vinext) or a framework app's cron or queue batch as one request. Void doesn't
 * carry D1 bookmarks for these, so `void/db` reads D1 from the primary.
 */
export function withFrameworkRequest<T>(env: unknown, fn: () => T, host?: WaitUntilHost): T {
  return enterRequest(env, fn, false, host);
}

/**
 * @internal Run a call to an app's native Durable Object class as one request. `void/db` works
 * there as it does outside a request: each query has its own connection and reads D1 from the
 * primary.
 */
export function withNativeObjectRequest<T>(env: unknown, fn: () => T, host: WaitUntilHost): T {
  return enterRequest(env, fn, false, host, false);
}

function enterRequest<T>(
  env: unknown,
  fn: () => T,
  sharesD1Session: boolean,
  host: WaitUntilHost | undefined,
  sharesConnections?: boolean,
): T {
  const resolved = asEnv(env);
  const run = resolved ? () => envContext.run(resolved, fn) : fn;
  return getRequestScope() ? run() : openRequest(run, sharesD1Session, host, sharesConnections);
}

/**
 * @internal Run `fn` as a new request with `env`, even inside another request, and wait for
 * its `waitUntil()` work. `void/testing` uses it so a nested `run()` never reuses the outer
 * request's database client or session.
 */
export function withRuntimeRequest<T>(env: RuntimeEnv, fn: () => T | Promise<T>): Promise<T> {
  // Await inside the env: `fn` can return a lazy thenable, such as a Drizzle query.
  return runRequestToCompletion(() => envContext.run(env, async () => fn()));
}

/** Whether `name` is a framework binding hidden from user code; `rawEnv` is the unfiltered env. */
export function isInternalBinding(name: string, rawEnv: RuntimeEnv): boolean {
  if (INTERNAL_BINDING_PREFIXES.some((p) => name.startsWith(p))) {
    return true;
  }
  return (
    isIsrActive(rawEnv) && (INTERNAL_BINDING_EXACT_NAMES as ReadonlyArray<string>).includes(name)
  );
}

function filterEnvProxy(env: RuntimeEnv): RuntimeEnv {
  // The proxy target IS the raw env, so each trap consults `target` for the
  // ISR-active gate — no extra `getRawRuntimeEnv()` call needed.
  return new Proxy(env, {
    get(target, prop, receiver): unknown {
      if (typeof prop === 'string' && isInternalBinding(prop, target)) {
        return undefined;
      }
      // oxlint-disable-next-line quality/no-reflect-get -- Forward the receiver for getters on the runtime environment.
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (typeof prop === 'string' && isInternalBinding(prop, target)) {
        return false;
      }
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      return Reflect.ownKeys(target).filter(
        (key) => typeof key !== 'string' || !isInternalBinding(key, target),
      );
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'string' && isInternalBinding(prop, target)) {
        return undefined;
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

/** Returns the runtime env with internal platform bindings hidden. */
export function getRuntimeEnv(): RuntimeEnv {
  return filterEnvProxy(getRawRuntimeEnv());
}

export function getRuntimeBinding<T = unknown>(name: string): T | undefined {
  const raw = getRawRuntimeEnv();
  if (isInternalBinding(name, raw)) {
    return undefined;
  }
  return raw[name] as T | undefined;
}

export function requireRuntimeBinding<T = unknown>(name: string): T {
  const value = getRuntimeBinding<T>(name);
  if (value !== undefined && value !== null) {
    return value;
  }
  throw new Error(`env: Missing Cloudflare binding '${name}'.`);
}
