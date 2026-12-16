import { currentRequestResources, requestLocal } from '../runtime/request-local.ts';
import type { RequestLocal } from '../runtime/request-local.ts';

/** The client modules a page render used, as paths from the app root, with pending loads. */
type RenderModules = { used: Array<string>; seen: Set<string>; loading: Array<Promise<unknown>> };

/**
 * The modules the page this request renders has used, as a request local. The server build's
 * rewritten `import()` calls and the runtime can load different copies of this module (Vite's
 * SSR module runner beside the bundled runtime), so every copy shares the one local under this
 * `Symbol.for` key.
 */
const RENDER_MODULES_SYMBOL: unique symbol = Symbol.for('void.pageRenderModules.v1');
const renderModulesGlobal = globalThis as {
  [RENDER_MODULES_SYMBOL]?: RequestLocal<RenderModules | undefined>;
};
renderModulesGlobal[RENDER_MODULES_SYMBOL] ??= requestLocal<RenderModules | undefined>(
  () => undefined,
);
const renderModulesLocal: RequestLocal<RenderModules | undefined> =
  renderModulesGlobal[RENDER_MODULES_SYMBOL];

function currentRenderModules(): RenderModules | undefined {
  return currentRequestResources() ? renderModulesLocal.get() : undefined;
}

/**
 * @internal Note that the page render used `module`, a path from the app root such as
 * `src/Chart.vue`. Does nothing outside a page render.
 */
export function recordRenderModule(module: string): void {
  const modules = currentRenderModules();
  if (modules && !modules.seen.has(module)) {
    modules.seen.add(module);
    modules.used.push(module);
  }
}

/** What `import()` resolves to: a module's exports by name. */
type ModuleNamespace = Record<PropertyKey, unknown>;
type ModuleFunction = (this: unknown, ...args: Array<unknown>) => unknown;

const moduleViews = new WeakMap<ModuleNamespace, ModuleNamespace>();

/**
 * Frameworks keep a lazy component once it loads, so later renders never call `import()` again.
 * They still read the module's exports (React reads `default` on every render) or call them
 * (Solid calls the component), so this view of the module notes it whenever they do.
 */
function recordingView(module: string, namespace: ModuleNamespace): ModuleNamespace {
  let view = moduleViews.get(namespace);
  if (view) {
    return view;
  }
  const functions = new WeakMap<ModuleFunction, ModuleFunction>();
  view = new Proxy(namespace, {
    get(target, property) {
      recordRenderModule(module);
      const value = target[property];
      if (typeof value !== 'function') {
        return value;
      }
      const fn = value as ModuleFunction;
      let recording = functions.get(fn);
      if (!recording) {
        recording = new Proxy(fn, {
          apply(original, self, args: Array<unknown>) {
            recordRenderModule(module);
            return original.apply(self, args);
          },
        });
        functions.set(fn, recording);
      }
      return recording;
    },
  });
  moduleViews.set(namespace, view);
  return view;
}

/**
 * @internal What the server build calls in place of each `import()` of an app module. During a
 * page render, notes the module and returns it through a view that notes it again whenever a later
 * render uses it. Elsewhere, such as in a loader, returns the module as it is.
 */
export function recordRenderImport<T extends ModuleNamespace>(
  module: string,
  loaded: Promise<T>,
): Promise<T> {
  const modules = currentRenderModules();
  if (!modules) {
    return loaded;
  }
  const viewed = loaded.then((namespace) => recordingView(module, namespace) as T);
  recordRenderModule(module);
  modules.loading.push(viewed);
  return viewed;
}

/**
 * @internal Start recording the modules this request's page render uses. The result waits until
 * every module imported so far has loaded, along with any that loading them, or rendering what
 * they export, uses in turn, and returns the modules it hasn't returned before.
 */
export function recordPageRenderModules(): () => Promise<Array<string>> {
  const modules: RenderModules = { used: [], seen: new Set(), loading: [] };
  if (currentRequestResources()) {
    renderModulesLocal.set(modules);
  }
  let read = 0;
  return async () => {
    const start = read;
    while (modules.loading.length > 0) {
      await Promise.allSettled(modules.loading.splice(0));
      // A framework renders what loaded in a task it schedules once the import settles. Let that
      // task run, so the modules it uses are recorded before this returns.
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    }
    read = modules.used.length;
    return modules.used.slice(start, read);
  };
}
