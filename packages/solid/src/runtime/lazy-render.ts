import type { Component, lazy } from 'solid-js';
import { createLazyImports, loadLazyComponent, recordLazyRendered } from 'void/_pages-render';

type LazyComponent<P extends object> = Component<P> & {
  preload: () => Promise<{ default: Component<P> }>;
};

/**
 * @internal What Void's server build calls in place of `lazy(factory)`. Solid keeps a lazy
 * component once it loads, so later renders never call `import()` again. This keeps the modules
 * the factory imported and notes them on every render, so each page that renders the component
 * links its CSS. Solid finishes rendering before the head is sent, so nothing needs to wait for
 * the component to render. It calls the component directly, so hydration keys match the client,
 * which renders `lazy` unwrapped.
 */
export function recordLazy<P extends object>(
  createLazy: typeof lazy,
  factory: () => Promise<{ default: Component<P> }>,
): LazyComponent<P> {
  const imports = createLazyImports();
  const component = createLazy(() => loadLazyComponent(imports, factory));
  const render = (props: P) => {
    recordLazyRendered(imports);
    return component(props);
  };
  return Object.assign(render, { preload: component.preload });
}
