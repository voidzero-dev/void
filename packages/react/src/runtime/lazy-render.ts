import { createElement } from 'react';
import type {
  ComponentType,
  ElementType,
  FunctionComponent,
  lazy,
  LazyExoticComponent,
  ReactElement,
  ReactNode,
} from 'react';
import {
  awaitLazyRender,
  recordLazyFactory,
  recordLazyRender,
  recordLazyRendered,
} from 'void/_pages-render';
import type { LazyImports } from 'void/_pages-render';

type LazyModule<P> = { default: ComponentType<P> };

/** React calls `_init` each time it renders a lazy component. It isn't in React's types. */
type RecordedLazy<P> = LazyExoticComponent<ComponentType<P>> & {
  _init?: (payload: object) => ElementType | ReactNode;
};

/**
 * @internal What Void's server build calls in place of `lazy(() => import('./Chart'))`. React keeps
 * a lazy component once it loads, so later renders never call `import()` again; this notes the
 * component's modules on every render, so each page that renders it links its CSS.
 *
 * React sends the head once the shell is ready, before it finishes rendering, so the head waits
 * for each lazy component it reached to render: the loaded component reports that it rendered,
 * and the lazy components it renders in turn have started loading by then.
 *
 * Neither wrapper uses hooks, so they don't shift `useId` against the client, which renders `lazy`
 * unwrapped.
 *
 * Without `modules`, the build can't tell which module the factory loads. The component then links
 * what the factory imported when it ran, and the head doesn't wait for it to render.
 */
export function recordLazy<P extends object>(
  createLazy: typeof lazy,
  factory: () => Promise<LazyModule<P>>,
  modules?: ReadonlyArray<string>,
): FunctionComponent<P> | RecordedLazy<P> {
  if (!modules) {
    return recordFactoryImports(createLazy, factory);
  }
  const component = createLazy(async (): Promise<LazyModule<P>> => {
    const module = await factory();
    const Loaded = module.default;
    // Leave a module without a component for React to report.
    if (Loaded === undefined) {
      return module;
    }
    return {
      default: function RecordLazyRendered(props: P): ReactElement {
        recordLazyRendered(modules);
        return createElement(Loaded, props);
      },
    };
  });
  return function RecordLazy(props: P): ReactElement {
    recordLazyRender(modules);
    awaitLazyRender(modules);
    return createElement(component, props);
  };
}

function recordFactoryImports<P extends object>(
  createLazy: typeof lazy,
  factory: () => Promise<LazyModule<P>>,
): RecordedLazy<P> {
  const imports: LazyImports = { modules: [] };
  const component: RecordedLazy<P> = createLazy(() => recordLazyFactory(imports, factory));
  const init = component._init;
  // A React version without it renders as before, and later requests miss the CSS.
  if (init) {
    component._init = (payload) => {
      recordLazyRender(imports.modules);
      return init(payload);
    };
  }
  return component;
}
