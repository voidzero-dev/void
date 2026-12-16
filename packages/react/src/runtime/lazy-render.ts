import { createElement } from 'react';
import type { ElementType, FunctionComponent, ReactElement } from 'react';
import { recordLazyRender } from 'void/_pages-render';

/**
 * @internal What Void's server build wraps each `lazy(() => import('./Chart'))` in. React keeps a
 * lazy component once it loads, so later renders never call `import()` again; this notes the
 * component's modules on every render, so each page that renders it links its CSS. The wrapper
 * uses no hooks, so it doesn't shift `useId` against the client, which renders `lazy` unwrapped.
 */
export function recordLazy<P extends object>(
  component: ElementType<P>,
  modules: ReadonlyArray<string>,
): FunctionComponent<P> {
  return function RecordLazy(props: P): ReactElement {
    recordLazyRender(modules);
    return createElement(component, props);
  };
}
