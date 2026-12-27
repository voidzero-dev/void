import type { ElementType, lazy, ReactNode } from 'react';
import {
  createLazyImports,
  loadLazyComponent,
  recordLazyReached,
  recordLazyRendered,
} from 'void/_pages-render';

/** React's renderers read a lazy component through `_init`, which throws until it loads. */
type ReactLazyComponent = ReturnType<typeof lazy> & {
  _init?: (payload: object) => ElementType | ReactNode;
};

/**
 * @internal What Void's server build calls in place of `lazy(factory)`. React keeps a lazy
 * component once it loads, so later renders never call `import()` again. This keeps the modules
 * the factory imported and notes them on every render, so each page that renders the component
 * links its CSS.
 *
 * React sends the head once the shell is ready, before it finishes rendering, so the head waits
 * for each lazy component it reached to render. React reads the component right before it renders
 * it, and the lazy components it renders in turn are reached before the wait resumes.
 *
 * It returns React's own lazy component, which renders as it does on the client: with the same
 * `useId` values, and as an element where the factory resolves to one.
 */
export function recordLazy(
  createLazy: typeof lazy,
  factory: Parameters<typeof lazy>[0],
): ReturnType<typeof lazy> {
  const imports = createLazyImports();
  const component: ReactLazyComponent = createLazy(() => loadLazyComponent(imports, factory));
  const init = component._init;
  // React doesn't document `_init`. Without it, pages would only miss the styles.
  if (init) {
    component._init = (payload) => {
      recordLazyReached(imports);
      const loaded = init(payload);
      recordLazyRendered(imports);
      return loaded;
    };
  }
  return component;
}
