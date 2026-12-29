import type { Component, lazy } from 'solid-js';
import { recordLazyFactory, recordLazyPreload, recordLazyRender } from 'void/_pages-render';
import type { LazyImports } from 'void/_pages-render';

type LazyComponent<P extends object> = Component<P> & {
  preload: () => Promise<{ default: Component<P> }>;
};

/**
 * @internal What Void's server build calls in place of `lazy(() => import('./Chart'))`. Solid keeps
 * a lazy component once it loads, so later renders never call `import()` again; this notes the
 * modules its factory loaded on every render, so each page that renders the component links its CSS.
 * `modules` is what the source names, for a render before the factory finishes. Solid finishes
 * rendering before the head is sent, so nothing needs to wait for the component to render. It calls
 * the component directly, so hydration keys match the client, which renders `lazy` unwrapped.
 */
export function recordLazy<P extends object>(
  createLazy: typeof lazy,
  factory: () => Promise<{ default: Component<P> }>,
  modules?: ReadonlyArray<string>,
): LazyComponent<P> {
  const imports: LazyImports = { modules: modules ?? [] };
  const component = createLazy(() => recordLazyFactory(imports, factory));
  const render = (props: P) => {
    recordLazyRender(imports.modules);
    return component(props);
  };
  return Object.assign(render, {
    preload: () => recordLazyPreload(imports, component.preload()),
  });
}
