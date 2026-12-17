import { expect } from 'vite-plus/test';
import { definePagesLazyCssContract } from '../../../../test/pages-lazy-css-contract.ts';

definePagesLazyCssContract({
  playground: 'playground/solid-pages',
  plugin: { name: 'voidSolid', module: '@void/solid/plugin' },
  pages: {
    'pages/index.tsx': `export default function IndexPage() {
  return <main>index</main>;
}
`,
    // renderToStringAsync waits for lazy components inside a Suspense boundary.
    'pages/lazy.tsx': `import { lazy, Suspense } from 'solid-js';

const components = {
  lazy: lazy(() => import('../src/Lazy.tsx').then(({ Lazy }) => ({ default: Lazy }))),
  unused: lazy(() => import('../src/Unused.tsx')),
};

export default function LazyPage() {
  const Lazy = components.lazy;
  return (
    <main>
      <Suspense>
        <Lazy />
      </Suspense>
    </main>
  );
}
`,
    'src/Lazy.tsx': `import { createSignal, lazy, onMount, Suspense } from 'solid-js';
import './lazy.css';

const Nested = lazy(() => import('./Nested.tsx'));

export function Lazy() {
  const [hydrated, setHydrated] = createSignal(false);
  onMount(() => setHydrated(true));
  return (
    <section class="lazy-marker" data-hydrated={hydrated() ? '' : undefined}>
      <p>lazy content</p>
      <Suspense>
        <Nested />
      </Suspense>
    </section>
  );
}
`,
    'src/Nested.tsx': `import './nested.css';

export default function Nested() {
  return <p class="nested-marker">nested content</p>;
}
`,
    'src/Unused.tsx': `import './unused.css';

export default function Unused() {
  return <p class="unused-marker">unused content</p>;
}
`,
  },
  rendersLazy: true,
  nested: true,
  // The server wraps each lazy component and the client doesn't, so hydration keys must still match.
  async hydrated(page) {
    await page.locator('.lazy-marker[data-hydrated]').waitFor();
    await page.locator('.nested-marker').waitFor();
    // A hydration key mismatch renders the component again beside the server markup.
    expect(await page.locator('.lazy-marker').count()).toBe(1);
    expect(await page.locator('.nested-marker').count()).toBe(1);
  },
});
