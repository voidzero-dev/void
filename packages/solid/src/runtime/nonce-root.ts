import { createComponent } from 'solid-js';
import type { Component, JSX } from 'solid-js';
import { NonceContext } from './context.ts';

/**
 * @internal The generated renderers' root: `App` under the request's CSP nonce, for
 * `useNonce()`. The server and the browser wrap the same tree, so hydration keys line up.
 * Its entry, `@void/solid/pages-nonce`, resolves to source like `@void/solid` does, so both
 * share one `NonceContext`.
 */
export function nonceRoot(nonce: string | undefined, App: Component): () => JSX.Element {
  return () =>
    createComponent(NonceContext.Provider, {
      value: nonce,
      get children() {
        return createComponent(App, {});
      },
    });
}
