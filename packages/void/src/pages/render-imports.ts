import { currentRequestResources, requestLocal } from '../runtime/request-local.ts';
import type { RequestLocal } from '../runtime/request-local.ts';

/**
 * Records the client modules a page render uses, so the page's HTML can link the CSS of the lazy
 * components it rendered. Modules are paths from the app root, such as `src/Chart.tsx`, which are
 * also their client manifest keys. The server build calls in here from rewritten `import()` calls
 * and from each adapter's wrapper around its `lazy()`.
 */

/** The modules one page render used, in order, and the loads it waits for. */
type RenderModules = { used: Array<string>; seen: Set<string>; loading: Array<Promise<unknown>> };

/** What every request shares: modules some `import()` loaded, and loads still in flight. */
type ImportedModules = { loaded: Set<string>; inFlight: Map<string, Promise<unknown>> };

/**
 * The server build's rewritten `import()` calls and the runtime can load different copies of this
 * module (Vite's SSR module runner beside the bundled runtime), so every copy shares this state
 * under `Symbol.for` keys.
 */
const RENDER_MODULES_SYMBOL: unique symbol = Symbol.for('void.pageRenderModules.v2');
const IMPORTED_MODULES_SYMBOL: unique symbol = Symbol.for('void.pageImportedModules.v1');
const renderImportsGlobal = globalThis as {
  [RENDER_MODULES_SYMBOL]?: RequestLocal<RenderModules | undefined>;
  [IMPORTED_MODULES_SYMBOL]?: ImportedModules;
};
renderImportsGlobal[RENDER_MODULES_SYMBOL] ??= requestLocal<RenderModules | undefined>(
  () => undefined,
);
renderImportsGlobal[IMPORTED_MODULES_SYMBOL] ??= { loaded: new Set(), inFlight: new Map() };
const renderModulesLocal: RequestLocal<RenderModules | undefined> =
  renderImportsGlobal[RENDER_MODULES_SYMBOL];
const importedModules: ImportedModules = renderImportsGlobal[IMPORTED_MODULES_SYMBOL];

function currentRenderModules(): RenderModules | undefined {
  return currentRequestResources() ? renderModulesLocal.get() : undefined;
}

function note(modules: RenderModules, module: string): void {
  if (!modules.seen.has(module)) {
    modules.seen.add(module);
    modules.used.push(module);
  }
}

/**
 * @internal What the server build calls in place of each `import()` of an app module. Returns the
 * same promise. During a page render it notes the module and waits for it before the head is
 * sent. A framework keeps a lazy component once it loads, so this alone only sees first loads.
 */
export function recordRenderImport<T>(module: string, loaded: Promise<T>): Promise<T> {
  importedModules.loaded.add(module);
  if (!importedModules.inFlight.has(module)) {
    importedModules.inFlight.set(module, loaded);
    const settled = () => importedModules.inFlight.delete(module);
    loaded.then(settled, settled);
  }
  const modules = currentRenderModules();
  if (modules) {
    note(modules, module);
    modules.loading.push(loaded);
  }
  return loaded;
}

/**
 * @internal What an adapter's wrapper around its `lazy()` calls each time the lazy component
 * renders, with the modules its factory imports. A render that finds a module still loading for
 * another request waits for that load too.
 */
export function recordLazyRender(modules: ReadonlyArray<string>): void {
  const render = currentRenderModules();
  if (!render) {
    return;
  }
  for (const module of modules) {
    note(render, module);
    const loading = importedModules.inFlight.get(module);
    if (loading) {
      render.loading.push(loading);
    }
  }
}

/**
 * @internal Note the modules a framework reports as rendered that some `import()` loaded. Vue
 * reports every component that renders, and the static ones' CSS is already in the head.
 */
export function recordRenderedModules(modules: Iterable<string>): void {
  const render = currentRenderModules();
  if (!render) {
    return;
  }
  for (const module of modules) {
    if (importedModules.loaded.has(module)) {
      note(render, module);
    }
  }
}

/**
 * @internal Start recording the modules this request's page render uses. The result waits until
 * every load the render noted has settled, along with any that rendering what loaded starts in
 * turn, and returns the modules it hasn't returned before.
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
