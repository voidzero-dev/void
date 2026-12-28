import { version } from 'react';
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

/** Whether a lazy component is still loading. React then throws the promise it waits for. */
function isStillLoading(thrown: unknown): boolean {
  return typeof thrown === 'object' && thrown !== null && 'then' in thrown;
}

let warned = false;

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
  // React doesn't document `_init`, so a later version may not have it.
  if (!init) {
    if (!warned) {
      warned = true;
      console.warn(
        `[void] Pages don't link the stylesheets of lazy() components, because this version of @void/react doesn't support React ${version}. Update @void/react.`,
      );
    }
    return component;
  }
  component._init = (payload) => {
    recordLazyReached(imports);
    let loading = false;
    try {
      return init(payload);
    } catch (error) {
      loading = isStillLoading(error);
      throw error;
    } finally {
      if (!loading) {
        recordLazyRendered(imports);
      }
    }
  };
  return component;
}
