import { AsyncLocalStorage } from 'node:async_hooks';
import { currentRequestResources, requestLocal } from '../runtime/request-local.ts';
import type { RequestLocal } from '../runtime/request-local.ts';

/**
 * Records the client modules a page render uses, so the page's HTML can link the CSS of the lazy
 * components it rendered. Modules are paths from the app root, such as `src/Chart.tsx`, which are
 * also their client manifest keys. The server build calls in here from rewritten `import()` calls
 * and from each adapter's wrapper around its `lazy()`.
 */

/**
 * One lazy component, for as long as the framework keeps it. Once it has loaded, its factory
 * doesn't run again, so what the factory imported is kept here for the renders that come after.
 */
export type LazyComponentImports = {
  /** The app modules its factory's `import()` calls loaded, or are loading, in order. */
  modules: Map<string, Promise<unknown>>;
  /** Whether its factory has called `import()`, even if every module it asked for failed so far. */
  importing: boolean;
};

/** @internal What an adapter's wrapper around its `lazy()` keeps for one component. */
export function createLazyImports(): LazyComponentImports {
  return { modules: new Map(), importing: false };
}

/** What one page render used, and what its head waits for. */
type RenderModules = {
  /** The modules it imported and the lazy components it reached, in order. */
  used: Set<string | LazyComponentImports>;
  loading: Array<Promise<unknown>>;
  /** The lazy components that rendered, and how to end the wait for those that haven't yet. */
  rendered: Set<LazyComponentImports>;
  rendering: Map<LazyComponentImports, () => void>;
};

type RenderImportsState = {
  render: RequestLocal<RenderModules | undefined>;
  /** The lazy component whose factory is running. */
  lazyComponent: AsyncLocalStorage<LazyComponentImports>;
  /** Modules some `import()` loaded, for any request. */
  imported: Set<string>;
};

/**
 * The server build's rewritten `import()` calls and the runtime can load different copies of this
 * module (Vite's SSR module runner beside the bundled runtime), so every copy shares this state.
 * Change the key when its shape changes.
 */
const RENDER_IMPORTS_SYMBOL: unique symbol = Symbol.for('void.pageRenderImports.v3');
const renderImportsGlobal = globalThis as { [RENDER_IMPORTS_SYMBOL]?: RenderImportsState };
renderImportsGlobal[RENDER_IMPORTS_SYMBOL] ??= {
  render: requestLocal<RenderModules | undefined>(() => undefined),
  lazyComponent: new AsyncLocalStorage(),
  imported: new Set(),
};
const state: RenderImportsState = renderImportsGlobal[RENDER_IMPORTS_SYMBOL];

function currentRenderModules(): RenderModules | undefined {
  return currentRequestResources() ? state.render.get() : undefined;
}

/** Hold the head until a lazy component this render reached has rendered. */
function awaitLazyRender(render: RenderModules, component: LazyComponentImports): void {
  if (!render.rendered.has(component) && !render.rendering.has(component)) {
    render.loading.push(
      new Promise<void>((resolve) => {
        render.rendering.set(component, resolve);
      }),
    );
  }
}

/**
 * @internal What the server build calls in place of each `import()` of an app module. Returns the
 * same promise. A lazy component's factory adds the module to its component. Any other `import()`
 * during a page render adds it to the render, which waits for it before the head is sent.
 */
export function recordRenderImport<T>(module: string, loaded: Promise<T>): Promise<T> {
  state.imported.add(module);
  const render = currentRenderModules();
  const component = state.lazyComponent.getStore();
  if (!component) {
    if (render) {
      render.used.add(module);
      render.loading.push(loaded);
    }
    return loaded;
  }
  component.importing = true;
  component.modules.set(module, loaded);
  loaded.catch(() => {
    // The factory may try the same module again, or load another in its place.
    if (component.modules.get(module) === loaded) {
      component.modules.delete(module);
    }
  });
  if (render?.used.has(component)) {
    awaitLazyRender(render, component);
  }
  return loaded;
}

/** @internal Runs a lazy component's factory, adding what it imports to the component. */
export function loadLazyComponent<T>(component: LazyComponentImports, factory: () => T): T {
  return state.lazyComponent.run(component, () => factory());
}

/**
 * @internal For a renderer that sends the head before it finishes rendering. Called when a render
 * reaches a lazy component, which may not have loaded yet. Once its factory calls `import()`, for
 * this request or another, the head waits until the component renders, through
 * `recordLazyRendered()`. By then the lazy components it renders in turn have started loading. A
 * factory that hasn't imported anything, such as one waiting for data, doesn't hold the head.
 */
export function recordLazyReached(component: LazyComponentImports): void {
  const render = currentRenderModules();
  if (!render) {
    return;
  }
  render.used.add(component);
  if (component.importing) {
    awaitLazyRender(render, component);
  }
}

/** @internal Called each time a lazy component renders. */
export function recordLazyRendered(component: LazyComponentImports): void {
  const render = currentRenderModules();
  if (!render) {
    return;
  }
  render.used.add(component);
  render.rendered.add(component);
  render.rendering.get(component)?.();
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
    if (state.imported.has(module)) {
      render.used.add(module);
    }
  }
}

/**
 * @internal Start recording the modules this request's page render uses. The result waits until
 * every load the render noted has settled and every lazy component it awaits has rendered, along
 * with any that those start in turn, and returns the modules. A renderer whose render can fail
 * partway passes `stopped`, which ends the wait.
 */
export function recordPageRenderModules(): (stopped?: Promise<unknown>) => Promise<Array<string>> {
  const render: RenderModules = {
    used: new Set(),
    loading: [],
    rendered: new Set(),
    rendering: new Map(),
  };
  if (currentRequestResources()) {
    state.render.set(render);
  }
  return async (stopped) => {
    let stop = false;
    const waits: Array<Promise<unknown>> = [];
    if (stopped) {
      const end = () => {
        stop = true;
      };
      waits.push(stopped.then(end, end));
    }
    while (!stop && render.loading.length > 0) {
      await Promise.race([Promise.allSettled(render.loading.splice(0)), ...waits]);
    }
    const modules = new Set<string>();
    for (const used of render.used) {
      if (typeof used === 'string') {
        modules.add(used);
      } else {
        for (const module of used.modules.keys()) {
          modules.add(module);
        }
      }
    }
    return [...modules];
  };
}
