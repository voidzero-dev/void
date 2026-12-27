import { currentRequestScope, ownedRequestLocal } from '../runtime/request-local.ts';
import type { RequestLocal } from '../runtime/request-local.ts';

/**
 * Records the client modules a page render uses, so the page's HTML can link the CSS of the lazy
 * components it rendered. Modules are paths from the app root, such as `src/Chart.tsx`, which are
 * also their client manifest keys. The server build calls in here from rewritten `import()` calls
 * and from each adapter's wrapper around its `lazy()`.
 */

/**
 * The modules one page render used, in order, and what it waits for: loads, and lazy components
 * it reached but hasn't rendered yet, keyed by module.
 */
type RenderModules = {
  used: Array<string>;
  seen: Set<string>;
  loading: Array<Promise<unknown>>;
  rendered: Set<string>;
  rendering: Map<string, () => void>;
};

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
renderImportsGlobal[RENDER_MODULES_SYMBOL] ??= ownedRequestLocal<RenderModules | undefined>(
  'response',
  () => undefined,
);
renderImportsGlobal[IMPORTED_MODULES_SYMBOL] ??= { loaded: new Set(), inFlight: new Map() };
const renderModulesLocal: RequestLocal<RenderModules | undefined> =
  renderImportsGlobal[RENDER_MODULES_SYMBOL];
const importedModules: ImportedModules = renderImportsGlobal[IMPORTED_MODULES_SYMBOL];

function currentRenderModules(): RenderModules | undefined {
  return currentRequestScope() ? renderModulesLocal.get() : undefined;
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
 * @internal For a renderer that sends the head before it finishes rendering. Called with
 * `recordLazyRender()` by a lazy component that may not have rendered yet. The head then waits
 * until the component renders, through `recordLazyRendered()`, so the lazy components it renders
 * in turn are recorded too.
 */
export function awaitLazyRender(modules: ReadonlyArray<string>): void {
  const render = currentRenderModules();
  if (!render) {
    return;
  }
  for (const module of modules) {
    if (!render.rendered.has(module) && !render.rendering.has(module)) {
      render.loading.push(
        new Promise<void>((resolve) => {
          render.rendering.set(module, resolve);
        }),
      );
    }
  }
}

/** @internal Called by a lazy component's loaded component each time it renders. */
export function recordLazyRendered(modules: ReadonlyArray<string>): void {
  const render = currentRenderModules();
  if (!render) {
    return;
  }
  for (const module of modules) {
    note(render, module);
    render.rendered.add(module);
    render.rendering.get(module)?.();
    render.rendering.delete(module);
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
 * every load the render noted has settled and every lazy component it awaits has rendered, along
 * with any that those start in turn, and returns the modules it hasn't returned before. A renderer
 * whose render can fail partway passes `stopped`, which ends the wait.
 */
export function recordPageRenderModules(): (stopped?: Promise<unknown>) => Promise<Array<string>> {
  const modules: RenderModules = {
    used: [],
    seen: new Set(),
    loading: [],
    rendered: new Set(),
    rendering: new Map(),
  };
  if (currentRequestScope()) {
    renderModulesLocal.set(modules);
  }
  let read = 0;
  return async (stopped) => {
    const start = read;
    let stop = false;
    const waits: Array<Promise<unknown>> = [];
    if (stopped) {
      const end = () => {
        stop = true;
      };
      waits.push(stopped.then(end, end));
    }
    while (!stop && modules.loading.length > 0) {
      await Promise.race([Promise.allSettled(modules.loading.splice(0)), ...waits]);
    }
    read = modules.used.length;
    return modules.used.slice(start, read);
  };
}
