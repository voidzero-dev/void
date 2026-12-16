import { definePagesLazyCssContract } from '../../../../test/pages-lazy-css-contract.ts';

definePagesLazyCssContract({
  playground: 'playground/react-pages',
  plugin: { name: 'voidReact', module: '@void/react/plugin' },
  pages: {
    'pages/index.tsx': `import { lazy } from 'react';

const components = {
  lazy: lazy(() => import('../src/Lazy.tsx')),
  unused: lazy(() => import('../src/Unused.tsx')),
};

export default function IndexPage() {
  const Lazy = components.lazy;
  return (
    <main>
      <Lazy />
    </main>
  );
}
`,
    'src/Lazy.tsx': `import { lazy } from 'react';
import './lazy.css';

const Nested = lazy(() => import('./Nested.tsx'));

export default function Lazy() {
  return (
    <section className="lazy-marker">
      <p>lazy content</p>
      <Nested />
    </section>
  );
}
`,
    'src/Nested.tsx': `import './nested.css';

export default function Nested() {
  return <p className="nested-marker">nested content</p>;
}
`,
    'src/Unused.tsx': `import './unused.css';

export default function Unused() {
  return <p className="unused-marker">unused content</p>;
}
`,
  },
  rendersLazy: true,
  nested: true,
});
