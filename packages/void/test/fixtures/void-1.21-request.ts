/**
 * How void 1.21 keeps a request, its signed-in user and the page it renders, copied from the
 * published package. An app can load that version beside this one when a dependency brings its own.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type OldRequestScope = {
  resources: Map<object, unknown>;
  sharesD1Session: boolean;
  host: undefined;
  background: Set<Promise<void>>;
  waitUntil(promise: Promise<unknown>): void;
};
type OldRequestLocal<T> = { get(): T; set(value: T): void };
type OldAuthState = { user: { email: string } | null; state: unknown };
type OldCspState = { nonce: OldRequestLocal<string>; sent: OldRequestLocal<Set<string>> };
type OldRenderModules = {
  used: Array<string>;
  seen: Set<string>;
  loading: Array<Promise<unknown>>;
};

const REQUEST_SCOPE = Symbol.for('void.runtimeRequestScope.v3');
const AUTH_STATE = Symbol.for('void.authState.v1');
const PAGE_NONCE = Symbol.for('void.pageNonce.v2');
const RENDER_MODULES = Symbol.for('void.pageRenderModules.v2');
const CSP_STATE = Symbol.for('void.cspRequestState.v1');
const shared = globalThis as {
  [REQUEST_SCOPE]?: AsyncLocalStorage<OldRequestScope>;
  [AUTH_STATE]?: OldRequestLocal<OldAuthState>;
  [PAGE_NONCE]?: OldRequestLocal<string | undefined>;
  [RENDER_MODULES]?: OldRequestLocal<OldRenderModules | undefined>;
  [CSP_STATE]?: OldCspState;
};
shared[REQUEST_SCOPE] ??= new AsyncLocalStorage();
const requests: AsyncLocalStorage<OldRequestScope> = shared[REQUEST_SCOPE];

function requestLocal<T>(init: () => T): OldRequestLocal<T> {
  const resources = (caller: string) => {
    const scope = requests.getStore();
    if (!scope) {
      throw new Error(`requestLocal.${caller}() ran outside a request.`);
    }
    return scope.resources;
  };
  const local: OldRequestLocal<T> = {
    get() {
      const values = resources('get');
      if (!values.has(local)) {
        values.set(local, init());
      }
      return values.get(local) as T;
    },
    set: (value) => void resources('set').set(local, value),
  };
  return local;
}
shared[AUTH_STATE] ??= requestLocal<OldAuthState>(() => ({ user: null, state: null }));
const authState: OldRequestLocal<OldAuthState> = shared[AUTH_STATE];
shared[PAGE_NONCE] ??= requestLocal<string | undefined>(() => undefined);
const nonceOfPage: OldRequestLocal<string | undefined> = shared[PAGE_NONCE];
shared[RENDER_MODULES] ??= requestLocal<OldRenderModules | undefined>(() => undefined);
const renderModules: OldRequestLocal<OldRenderModules | undefined> = shared[RENDER_MODULES];
shared[CSP_STATE] ??= {
  nonce: requestLocal(() => crypto.randomUUID()),
  sent: requestLocal(() => new Set()),
};
const { nonce: cspNonce }: OldCspState = shared[CSP_STATE];

/** `getUser()` from its `void/auth`. */
export function getUser(): OldAuthState['user'] {
  return requests.getStore() ? authState.get().user : null;
}

/** What its adapters' `useNonce()` returns on the server. */
export function pageNonce(): string | undefined {
  return requests.getStore() ? nonceOfPage.get() : undefined;
}

/** What its server build calls in place of an `import()` in a page. */
export function recordRenderImport<T>(module: string, loaded: Promise<T>): Promise<T> {
  const modules = requests.getStore() ? renderModules.get() : undefined;
  if (modules && !modules.seen.has(module)) {
    modules.seen.add(module);
    modules.used.push(module);
    modules.loading.push(loaded);
  }
  return loaded;
}

/** The nonce its CSP step puts in the policy. */
export function policyNonce(): string {
  return cspNonce.get();
}

/** What its entry points do for a request. */
export function openRequest<T>(fn: () => T, waitUntil: OldRequestScope['waitUntil'] = () => {}): T {
  return requests.run(
    {
      resources: new Map(),
      sharesD1Session: true,
      host: undefined,
      background: new Set(),
      waitUntil,
    },
    fn,
  );
}
