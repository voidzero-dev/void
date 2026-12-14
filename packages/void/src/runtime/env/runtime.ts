import { getRequestScope, openRequest, runRequestToCompletion } from '../request-local.ts';
import type { RequestInvocation } from '../request-local.ts';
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

/** @internal Reuse a resource only within the current runtime request. */
export function getRuntimeRequestResource<T>(
  // oxlint-disable-next-line quality/no-object-parameters -- The request cache keys entries by object identity.
  key: object,
  initialize: () => T,
  outsideScope?: () => T,
): T {
  const scope = getRequestScope();
  if (!scope) {
    if (outsideScope) {
      return outsideScope();
    }
    throw new Error('env: Request-scoped resource is unavailable outside a runtime handler.');
  }
  if (scope.resources.has(key)) {
    return scope.resources.get(key) as T;
  }
  const resource = initialize();
  scope.resources.set(key, resource);
  return resource;
}

/**
 * Run one of Void's entry points (fetch, cron, queue, email, Durable Object call) as one
 * request. Inside an existing request, such as a rewrite, only the env changes.
 * `invocation` supplies the `waitUntil` that after-response callbacks run in.
 */
export function withRuntimeEnv<T>(env: unknown, fn: () => T, invocation?: RequestInvocation): T {
  return enterRequest(env, fn, invocation ?? {}, true);
}

/**
 * @internal Run a framework's request (Astro, SvelteKit, Nuxt, React Router, TanStack
 * Start, vinext) or a framework app's cron or queue batch as one request. Void doesn't
 * carry D1 bookmarks for these, so `void/db` reads D1 from the primary.
 */
export function withFrameworkRequest<T>(
  env: unknown,
  fn: () => T,
  invocation?: RequestInvocation,
): T {
  return enterRequest(env, fn, invocation ?? {}, false);
}

function enterRequest<T>(
  env: unknown,
  fn: () => T,
  invocation: RequestInvocation,
  sharesD1Session: boolean,
): T {
  const resolved = asEnv(env);
  const run = resolved ? () => envContext.run(resolved, fn) : fn;
  return getRequestScope() ? run() : openRequest(invocation, run, sharesD1Session);
}

/**
 * @internal Run `fn` as a new request with `env`, even inside another request, and wait
 * for its after-response callbacks. `void/testing` uses it so a nested `run()` never
 * reuses the outer request's database client or session.
 */
export function withRuntimeRequest<T>(env: RuntimeEnv, fn: () => T | Promise<T>): Promise<T> {
  // Await inside the env: `fn` can return a lazy thenable, such as a Drizzle query.
  return runRequestToCompletion(() => envContext.run(env, async () => fn()));
}

export function withRuntimeBindings<T>(env: unknown, fn: () => T): T {
  const bindings = asEnv(env);
  return bindings ? envContext.run(bindings, fn) : fn();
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
