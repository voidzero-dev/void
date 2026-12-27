import { createElement } from 'react';
import type { ComponentType, FunctionComponent, lazy, ReactElement } from 'react';
import {
  createLazyImports,
  loadLazyComponent,
  recordLazyReached,
  recordLazyRendered,
} from 'void/_pages-render';

type LazyModule<P> = { default: ComponentType<P> };

/**
 * @internal What Void's server build calls in place of `lazy(factory)`. React keeps a lazy
 * component once it loads, so later renders never call `import()` again. This keeps the modules
 * the factory imported and notes them on every render, so each page that renders the component
 * links its CSS.
 *
 * React sends the head once the shell is ready, before it finishes rendering, so the head waits
 * for each lazy component it reached to render: the loaded component reports that it rendered,
 * and the lazy components it renders in turn have started loading by then.
 *
 * Neither wrapper uses hooks, so they don't shift `useId` against the client, which renders `lazy`
 * unwrapped.
 */
export function recordLazy<P extends object>(
  createLazy: typeof lazy,
  factory: () => Promise<LazyModule<P>>,
): FunctionComponent<P> {
  const imports = createLazyImports();
  const component = createLazy(async (): Promise<LazyModule<P>> => {
    const module: LazyModule<P> | undefined = await loadLazyComponent(imports, factory);
    const Loaded = module?.default;
    // Leave a module without a component for React to report.
    if (Loaded === undefined) {
      return module;
    }
    return {
      default: function RecordLazyRendered(props: P): ReactElement {
        recordLazyRendered(imports);
        return createElement(Loaded, props);
      },
    };
  });
  return function RecordLazy(props: P): ReactElement {
    recordLazyReached(imports);
    return createElement(component, props);
  };
}
