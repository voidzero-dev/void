import { expect } from 'vite-plus/test';
import { definePagesLazyCssContract } from '../../../../test/pages-lazy-css-contract.ts';

/**
 * A lazy component mapped from a named export, which renders a lazy `Nested` mapped the same way.
 * The mapping settles a tick after the module loads, so the page has to wait for React to render
 * `Lazy` and start loading `Nested`, not just for the import.
 */
function namedLazyFiles(directory: string, imports: string, body: string) {
  return {
    [`${directory}/Lazy.tsx`]: `import { lazy } from 'react';
${imports}
const Nested = lazy(() => import('./Nested.tsx').then(({ Nested }) => ({ default: Nested })));

export function Lazy() {
  return (
    <section className="lazy-marker">
      <p>lazy content</p>
${body}      <Nested />
    </section>
  );
}
`,
    [`${directory}/Nested.tsx`]: `import { memo } from 'react';
import '${directory === 'src' ? '.' : '..'}/nested.css';

export const Nested = memo(function Nested() {
  return <p className="nested-marker">nested content</p>;
});
`,
  };
}

/** `Lazy` and the `Nested` it renders, as default exports, loaded the way `nested` says. */
function defaultLazyFiles(directory: string, nested: string, text = 'lazy content') {
  return {
    [`src/${directory}/Lazy.tsx`]: `import { lazy } from 'react';
import '../${text === 'lazy content' ? 'lazy' : 'changed'}.css';
${nested}

export default function Lazy() {
  return (
    <section className="lazy-marker">
      <p>${text}</p>
      <Nested />
    </section>
  );
}
`,
    [`src/${directory}/Nested.tsx`]: `import '../nested.css';

export default function Nested() {
  return <p className="nested-marker">nested content</p>;
}
`,
    // Rejects as it loads, so its CSS stays out even where a factory tries it first.
    [`src/${directory}/Broken.tsx`]: `import '../unused.css';

throw new Error('broken module');
`,
  };
}

const GLOB_NESTED = `const siblings = import.meta.glob('./*.tsx');
const Nested = lazy(siblings['./Nested.tsx']);`;

function lazyPage(declarations: string) {
  return `import { lazy } from 'react';
${declarations}

export default function LazyPage() {
  return (
    <main>
      <Lazy />
    </main>
  );
}
`;
}

definePagesLazyCssContract({
  playground: 'playground/react-pages',
  plugin: { name: 'voidReact', module: '@void/react/plugin' },
  pages: {
    'pages/index.tsx': `export default function IndexPage() {
  return <main>index</main>;
}
`,
    // A deferred value makes the renderer abort pending boundaries once the shell is sent, so
    // the lazy component has to finish loading before that.
    'pages/lazy.server.ts': `import { defineHandler, defer } from 'void';

export const loader = defineHandler(() => ({
  later: defer(async () => 'later'),
}));
`,
    // The server wraps \`Lazy\` and the client doesn't, so the \`useId\` beside and inside it checks
    // that the wrapper leaves React's ids alone.
    'pages/lazy.tsx': `import { lazy } from 'react';
import { IdProbe } from '../src/IdProbe.tsx';
import { Panel } from '__WORKSPACE__/Panel.tsx';

const components = {
  lazy: lazy(() => import('../src/Lazy.tsx').then(({ Lazy }) => ({ default: Lazy }))),
  unused: lazy(() => import('../src/Unused.tsx')),
};

export default function LazyPage() {
  const Lazy = components.lazy;
  return (
    <main>
      <Lazy />
      <IdProbe />
      <Panel />
    </main>
  );
}
`,
    // \`Lazy\` imports a class with private static state both statically and with \`import()\`, and
    // calls it as it renders.
    ...namedLazyFiles(
      'src',
      `import { IdProbe } from './IdProbe.tsx';
import { Formatter as StaticFormatter } from './formatter.ts';
import './lazy.css';

const { Formatter } = await import('./formatter.ts');`,
      `      <p>{\`formatter=\${Formatter.format('lazy')} identical=\${Formatter === StaticFormatter}\`}</p>
      <IdProbe />
`,
    ),
    // The same without a deferred value, with components no other page has loaded.
    'pages/eager.tsx': `import { lazy } from 'react';

const Lazy = lazy(() => import('../src/eager/Lazy.tsx').then(({ Lazy }) => ({ default: Lazy })));

export default function EagerPage() {
  return (
    <main>
      <Lazy />
    </main>
  );
}
`,
    ...namedLazyFiles('src/eager', `import '../lazy.css';`, ''),
    // The factory is a value the page looks up, so nothing in its source names the module.
    'pages/glob.tsx': lazyPage(`const files = import.meta.glob('../src/glob/*.tsx');
const Lazy = lazy(files['../src/glob/Lazy.tsx']);
const Unused = lazy(files['../src/glob/Broken.tsx']);`),
    ...defaultLazyFiles('glob', GLOB_NESTED),
    // The first attempt loads a module that throws, after a wait.
    'src/lazy-with-retry.ts': `import { lazy } from 'react';

export function lazyWithRetry(load: () => Promise<{ default: () => React.ReactNode }>) {
  return lazy(async () => {
    try {
      return await load();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return await load();
    }
  });
}
`,
    'pages/retry.tsx': lazyPage(`import { lazyWithRetry } from '../src/lazy-with-retry.ts';

let attempts = 0;
const Lazy = lazyWithRetry(() =>
  attempts++ === 0 ? import('../src/retry/Broken.tsx') : import('../src/retry/Lazy.tsx'),
);`),
    ...defaultLazyFiles(
      'retry',
      `import { lazyWithRetry } from '../lazy-with-retry.ts';
const Nested = lazyWithRetry(() => import('./Nested.tsx'));`,
    ),
    'pages/computed.tsx': lazyPage(`const name = ['La', 'zy'].join('');
const Lazy = lazy(() => import(\`../src/computed/\${name}.tsx\`));`),
    ...defaultLazyFiles('computed', `const Nested = lazy(() => import('./Nested.tsx'));`),
    // One factory that loads two modules. Their rules style the same element, and the first one
    // takes longer to load.
    'pages/several.tsx': lazyPage(`const Lazy = lazy(async () => {
  const [{ default: Outer }, { default: Nested }] = await Promise.all([
    import('../src/several/Outer.tsx'),
    import('../src/several/Nested.tsx'),
  ]);
  return { default: () => <Outer className="base theme"><Nested /></Outer> };
});`),
    'src/several/base.css': '.base { color: red; }\n',
    'src/several/theme.css': '.theme { color: green; }\n',
    'src/several/Outer.tsx': `import '../lazy.css';
import './base.css';

await new Promise((resolve) => setTimeout(resolve, 50));

export default function Outer({ children, className }) {
  return <section className={className}><p className="lazy-marker">lazy content</p>{children}</section>;
}
`,
    'src/several/Nested.tsx': `import '../nested.css';
import './theme.css';

export default function Nested() {
  return <p className="nested-marker">nested content</p>;
}
`,
    // Two pages render one component. The second page finds it loaded.
    'src/shared-lazy.ts': `import { lazy } from 'react';

const files = import.meta.glob('./shared/*.tsx');
export const Shared = lazy(files['./shared/Lazy.tsx']);
`,
    'pages/first.tsx': `import { Shared } from '../src/shared-lazy.ts';

export default function FirstPage() {
  return <main><Shared /></main>;
}
`,
    'pages/second.tsx': `import { Shared } from '../src/shared-lazy.ts';

export default function SecondPage() {
  return <main><Shared /></main>;
}
`,
    ...defaultLazyFiles('shared', GLOB_NESTED),
    // React renders a lazy element where a component can't go.
    'pages/element.tsx': `import { lazy } from 'react';

const files = import.meta.glob('../src/glob/*.tsx');
const element = lazy(async () => {
  const { default: Lazy } = await files['../src/glob/Lazy.tsx']();
  return { default: <Lazy /> };
});

export default function ElementPage() {
  return <main>{element}</main>;
}
`,
    // `First` renders before the fallback has loaded, so React discards the fallback. The deferred
    // data keeps the render open.
    'pages/discarded.tsx': `import { lazy, Suspense, use } from 'react';

const files = import.meta.glob('../src/glob/*.tsx');
const First = lazy(files['../src/glob/Nested.tsx']);
const Fallback = lazy(async () => {
  const module = await files['../src/glob/Lazy.tsx']();
  await new Promise((resolve) => setTimeout(resolve, 50));
  return module;
});

function Later({ later }) {
  return <p>{use(later)}</p>;
}

export default function DiscardedPage({ later }) {
  return (
    <main>
      <Suspense fallback={<Fallback />}><First /></Suspense>
      <Suspense fallback={<p>loading</p>}><Later later={later} /></Suspense>
    </main>
  );
}
`,
    'pages/discarded.server.ts': `import { defineHandler, defer } from 'void';

export const revalidate = 60;
export const loader = defineHandler(() => ({
  later: defer(() => new Promise((resolve) => setTimeout(resolve, 20_000, 'later'))),
}));
`,
    'pages/blog/[slug].tsx': `import { lazy, Suspense } from 'react';

const Never = lazy(() => new Promise((resolve) => setTimeout(resolve, 20_000)));

export default function BlogPage() {
  return <main><Suspense fallback={<p>loading</p>}><Never /></Suspense></main>;
}
`,
    'void.config.ts': `export default {
  routing: { revalidate: { '/blog/private': 0, '/blog/*': 60 } },
};
`,
    'src/IdProbe.tsx': `import { useEffect, useId, useState } from 'react';

export function IdProbe() {
  const id = useId();
  const [clientId, setClientId] = useState('');
  useEffect(() => setClientId(id), [id]);
  return <p id={id} data-id-probe="" data-client-id={clientId}>id probe</p>;
}
`,
    'src/formatter.ts': `export class Formatter {
  static #formatted = new Map<string, string>();

  static format(value: string): string {
    let formatted = this.#formatted.get(value);
    if (formatted === undefined) {
      formatted = value.toUpperCase();
      this.#formatted.set(value, formatted);
    }
    return formatted;
  }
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
  routes: [
    {
      path: '/lazy',
      html: ['formatter=LAZY identical=true', 'workspace content'],
      css: ['.workspace-marker'],
    },
    { path: '/eager' },
    { path: '/glob', laterRequests: true },
    { path: '/retry', laterRequests: true },
    { path: '/computed', laterRequests: true },
    { path: '/several', css: ['.base', '.theme'], laterRequests: true },
    { path: '/first', laterRequests: true },
    { path: '/second', laterRequests: true },
    { path: '/element', laterRequests: true },
  ],
  sentEarly: ['/discarded', '/blog/private', '/blog/public'],
  changed: {
    file: 'src/glob/Lazy.tsx',
    contents: defaultLazyFiles('glob', GLOB_NESTED, 'changed content')['src/glob/Lazy.tsx'],
  },
  // A linked workspace package that doesn't depend on Void declares its own lazy component.
  workspace: {
    'package.json': JSON.stringify({ name: 'lazy-css-workspace', private: true }),
    'Panel.tsx': `import { lazy } from 'react';

const Chart = lazy(() => import('./Chart.tsx'));

export function Panel() {
  return <Chart />;
}
`,
    'Chart.tsx': `import './chart.css';

export default function Chart() {
  return <p className="workspace-marker">workspace content</p>;
}
`,
    'chart.css': '.workspace-marker { color: rgb(10, 11, 12); }\n',
  },
  async hydrated(page) {
    const probes = page.locator('[data-id-probe]');
    await expect.poll(() => probes.count()).toBe(2);
    for (const probe of await probes.all()) {
      await expect.poll(() => probe.getAttribute('data-client-id')).not.toBe('');
      expect(await probe.getAttribute('data-client-id')).toBe(await probe.getAttribute('id'));
    }
  },
});
