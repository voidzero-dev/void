import { AsyncLocalStorage } from 'node:async_hooks';
import { sleep } from '@void/deploy-core/async';
import {
  currentRequestResources,
  onWorkerd,
  requestLocal,
  waitUntil,
} from '../runtime/request-local.ts';
import type { RequestLocal } from '../runtime/request-local.ts';
import { isPrerender } from '../runtime/routing/prerender-context.ts';

/**
 * Records the client modules a page render uses, so the page's HTML can link the CSS of the lazy
 * components it rendered. Modules are paths from the app root, such as `src/Chart.tsx`, which are
 * also their client manifest keys. The server build calls in here from rewritten `import()` calls
 * and from each adapter's wrapper around its `lazy()`.
 */

/**
 * How long the head waits for a lazy component's factory while it isn't loading code, such as while
 * it waits for a feature flag. The time counts from when the factory was called, not per request,
 * so one that never settles holds the head once.
 */
const LAZY_WAIT_MS = 1000;
/** The same for a page whose HTML is stored and sent to every visitor. */
const STORED_PAGE_LAZY_WAIT_MS = 30_000;

/**
 * One lazy component, for as long as the framework keeps it. Once it has loaded, its factory
 * doesn't run again, so what the factory imported is kept here for the renders that come after.
 */
export type LazyComponentImports = {
  /** The app modules its factory's `import()` calls loaded, or are loading, in order. */
  modules: Map<string, Promise<unknown>>;
  /** Those still loading. */
  loading: Set<Promise<unknown>>;
  /** How long its factory has run without loading code, up to `waitingSince`. */
  waited: number;
  /** Since when it has. Undefined while code loads. */
  waitingSince: number | undefined;
};

/** @internal What an adapter's wrapper around its `lazy()` keeps for one component. */
export function createLazyImports(): LazyComponentImports {
  return { modules: new Map(), loading: new Set(), waited: 0, waitingSince: undefined };
}

/** What one page render used, and what its head waits for. */
type RenderModules = {
  /** The modules it imported and the lazy components it reached, in order. */
  used: Set<string | LazyComponentImports>;
  loading: Set<Promise<unknown>>;
  /** The lazy components it reached that haven't rendered. */
  waiting: Set<LazyComponentImports>;
  /** Ends the current wait for one of them. */
  wake?: () => void;
};

/** One run of a lazy component's factory. The component is cleared once the factory settles. */
type LazyFactoryRun = { component: LazyComponentImports | undefined };

type RenderImportsState = {
  render: RequestLocal<RenderModules | undefined>;
  factory: AsyncLocalStorage<LazyFactoryRun>;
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
  factory: new AsyncLocalStorage(),
  imported: new Set(),
};
const state: RenderImportsState = renderImportsGlobal[RENDER_IMPORTS_SYMBOL];

function currentRenderModules(): RenderModules | undefined {
  return currentRequestResources() ? state.render.get() : undefined;
}

/**
 * @internal What the server build calls in place of each `import()` of an app module. Returns the
 * same promise. A lazy component's factory adds the module to its component. Any other `import()`
 * during a page render adds it to the render. The head waits for either to load.
 */
export function recordRenderImport<T>(module: string, loaded: Promise<T>): Promise<T> {
  state.imported.add(module);
  const component = state.factory.getStore()?.component;
  const render = currentRenderModules();
  const loading = component?.loading ?? render?.loading;
  loading?.add(loaded);
  if (component) {
    component.modules.set(module, loaded);
    component.waited = lazyWaitTime(component);
    component.waitingSince = undefined;
  } else {
    render?.used.add(module);
  }
  const settled = () => {
    loading?.delete(loaded);
    if (component?.loading.size === 0) {
      component.waitingSince = Date.now();
    }
  };
  loaded.then(settled, () => {
    settled();
    // The factory may try the same module again, or load another in its place.
    if (component?.modules.get(module) === loaded) {
      component.modules.delete(module);
    }
  });
  return loaded;
}

/** How long a component's factory has run without loading code. */
function lazyWaitTime({ waited, waitingSince }: LazyComponentImports): number {
  return waitingSince === undefined ? waited : waited + Date.now() - waitingSince;
}

/**
 * @internal Runs a lazy component's factory, adding what it imports to the component until it
 * settles. What it started may import more later, which the component didn't need to render.
 *
 * The framework keeps the factory's promise for every later request. The request that called the
 * factory can end while it still runs, such as when the visitor leaves. workerd then cancels the
 * timers and fetches it waits for, so the promise would never settle and every later page would
 * wait for it. `waitUntil()` keeps that request running for up to 30 seconds more. A prerender
 * finishes a request's `waitUntil()` work before the next page, so there a factory that never
 * settles would hold the build.
 */
export function loadLazyComponent<T>(
  component: LazyComponentImports,
  factory: () => Promise<T>,
): Promise<T> {
  const running: LazyFactoryRun = { component };
  component.waited = 0;
  component.waitingSince = Date.now();
  const loaded = state.factory.run(running, () => factory());
  const settled = () => {
    running.component = undefined;
  };
  const done = loaded.then(settled, settled);
  if (onWorkerd() && currentRequestResources() && !isPrerender()) {
    waitUntil(done);
  }
  return loaded;
}

/**
 * @internal For a renderer that sends the head before it finishes rendering. Called when a render
 * reaches a lazy component, which may not have loaded yet. The head then waits for it to render or
 * fail, through `recordLazyRendered()`. By then the lazy components it renders in turn were
 * reached too.
 */
export function recordLazyReached(component: LazyComponentImports): void {
  const render = currentRenderModules();
  if (render) {
    render.used.add(component);
    render.waiting.add(component);
  }
}

/** @internal Called each time a lazy component renders, or turns out to have failed. */
export function recordLazyRendered(component: LazyComponentImports): void {
  const render = currentRenderModules();
  if (render) {
    render.used.add(component);
    render.waiting.delete(component);
    render.wake?.();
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
    if (state.imported.has(module)) {
      render.used.add(module);
    }
  }
}

/** Resolves when a lazy component renders, or after `ms`. */
function nextLazyRender(render: RenderModules, ms: number): Promise<void> {
  const rendered = new AbortController();
  render.wake = () => rendered.abort();
  return sleep(ms, rendered.signal).catch(() => {});
}

/**
 * @internal Start recording the modules this request's page render uses. The result waits for the
 * code the render is loading and for the lazy components it reached, along with any that those
 * reach in turn, and returns the modules. A renderer that sends the head before it finishes passes
 * `stopped`, which ends the wait: a render that finished renders nothing more. `stored` is for a
 * page whose HTML the edge cache keeps.
 */
export function recordPageRenderModules(
  stored = false,
): (stopped?: Promise<unknown>) => Promise<Array<string>> {
  const render: RenderModules = { used: new Set(), loading: new Set(), waiting: new Set() };
  if (currentRequestResources()) {
    state.render.set(render);
  }
  return async (stopped) => {
    let stop = false;
    const end = () => {
      stop = true;
      render.wake?.();
    };
    const ends = stopped ? [stopped.then(end, end)] : [];
    const limit = stored || isPrerender() ? STORED_PAGE_LAZY_WAIT_MS : LAZY_WAIT_MS;
    while (!stop) {
      const loading = [...render.loading];
      let left = 0;
      for (const component of render.waiting) {
        loading.push(...component.loading);
        left = Math.max(left, limit - lazyWaitTime(component));
      }
      if (loading.length > 0) {
        await Promise.race([Promise.allSettled(loading), ...ends]);
      } else if (left > 0) {
        await nextLazyRender(render, left);
      } else {
        break;
      }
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
