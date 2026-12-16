import { definePagesLazyCssContract } from '../../../../test/pages-lazy-css-contract.ts';

definePagesLazyCssContract({
  playground: 'playground/solid-pages',
  plugin: { name: 'voidSolid', module: '@void/solid/plugin' },
  pages: {
    // renderToStringAsync waits for lazy components inside a Suspense boundary.
    'pages/index.tsx': `import { lazy, Suspense } from 'solid-js';

const components = {
  lazy: lazy(() => import('../src/Lazy.tsx')),
  unused: lazy(() => import('../src/Unused.tsx')),
};

export default function IndexPage() {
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
    'src/Lazy.tsx': `import { lazy, Suspense } from 'solid-js';
import './lazy.css';

const Nested = lazy(() => import('./Nested.tsx'));

export default function Lazy() {
  return (
    <section class="lazy-marker">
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
});
