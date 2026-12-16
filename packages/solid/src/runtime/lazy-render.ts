import type { Component } from 'solid-js';
import { recordLazyRender } from 'void/_pages-render';

type LazyComponent<P extends object> = Component<P> & {
  preload: () => Promise<{ default: Component<P> }>;
};

/**
 * @internal What Void's server build wraps each `lazy(() => import('./Chart'))` in. Solid keeps a
 * lazy component once it loads, so later renders never call `import()` again; this notes the
 * component's modules on every render, so each page that renders it links its CSS. It calls the
 * component directly, so hydration keys match the client, which renders `lazy` unwrapped.
 */
export function recordLazy<P extends object>(
  component: LazyComponent<P>,
  modules: ReadonlyArray<string>,
): LazyComponent<P> {
  const render = (props: P) => {
    recordLazyRender(modules);
    return component(props);
  };
  return Object.assign(render, { preload: component.preload });
}
