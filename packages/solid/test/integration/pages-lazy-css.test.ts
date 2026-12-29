import { expect } from 'vite-plus/test';
import { definePagesLazyCssContract } from '../../../../test/pages-lazy-css-contract.ts';

/** A lazy component loaded from a glob, which renders another. */
function globLazy(css: string, text: string) {
  return `import { lazy, Suspense } from 'solid-js';
import '../${css}.css';

const siblings = import.meta.glob('./*.tsx');
const Nested = lazy(siblings['./Nested.tsx']);

export default function Lazy() {
  return (
    <section class="lazy-marker">
      <p>${text}</p>
      <Suspense>
        <Nested />
      </Suspense>
    </section>
  );
}
`;
}

const NESTED = `import '../nested.css';

export default function Nested() {
  return <p class="nested-marker">nested content</p>;
}
`;

// Rejects as it loads, so its CSS stays out even where a factory tries it first.
const BROKEN = `import '../unused.css';

throw new Error('broken module');
`;

function lazyPage(declarations: string) {
  return `import { lazy, Suspense } from 'solid-js';
${declarations}

export default function LazyPage() {
  return (
    <main>
      <Suspense>
        <Lazy />
      </Suspense>
    </main>
  );
}
`;
}

/**
 * Two modules whose rules style the same element, used as `<Outer><Nested /></Outer>`. `setup`
 * runs as `Outer` loads.
 */
function orderedFiles(directory: string, setup = '') {
  return {
    [`src/${directory}/Outer.tsx`]: `import '../lazy.css';
import '../base.css';
${setup}

export default function Outer(props) {
  return <section class="base theme"><p class="lazy-marker">lazy content</p>{props.children}</section>;
}
`,
    [`src/${directory}/Nested.tsx`]: `import '../theme.css';
${NESTED}`,
  };
}

/**
 * Lazy components for a pair of `orderedFiles()`, which other functions preload. `Outer` finishes
 * last.
 */
function orderedPair(directory: string) {
  return `const pair = import.meta.glob('../src/${directory}/*.tsx');
const Outer = lazy(async () => {
  const module = await pair['../src/${directory}/Outer.tsx']();
  await new Promise((resolve) => setTimeout(resolve, 50));
  return module;
});
const Nested = lazy(pair['../src/${directory}/Nested.tsx']);
const compose = ({ default: Outer }, { default: Nested }) => ({
  default: () => <Outer><Nested /></Outer>,
});`;
}

/** Imports a module and then fails. */
const FAILING = `const Failing = lazy(async () => {
  await import('../src/Unused.tsx');
  throw new Error('failed after its import');
});`;

definePagesLazyCssContract({
  playground: 'playground/solid-pages',
  plugin: { name: 'voidSolid', module: '@void/solid/plugin' },
  pages: {
    'pages/index.tsx': `export default function IndexPage() {
  return <main>index</main>;
}
`,
    // The server render waits for lazy components inside a Suspense boundary.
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
    // The factory is a value the page looks up, so nothing in its source names the module.
    'pages/glob.tsx': lazyPage(`const files = import.meta.glob('../src/glob/*.tsx');
const Lazy = lazy(files['../src/glob/Lazy.tsx']);
const Unused = lazy(files['../src/glob/Broken.tsx']);`),
    'src/glob/Lazy.tsx': globLazy('lazy', 'lazy content'),
    'src/glob/Nested.tsx': NESTED,
    'src/glob/Broken.tsx': BROKEN,
    // The first attempt loads a module that throws, after a wait.
    'src/lazy-with-retry.ts': `import { lazy } from 'solid-js';

export function lazyWithRetry(load) {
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
    'src/retry/Lazy.tsx': globLazy('lazy', 'lazy content'),
    'src/retry/Nested.tsx': NESTED,
    'src/retry/Broken.tsx': BROKEN,
    'pages/computed.tsx': lazyPage(`const name = ['La', 'zy'].join('');
const Lazy = lazy(() => import(\`../src/computed/\${name}.tsx\`));`),
    'src/computed/Lazy.tsx': globLazy('lazy', 'lazy content'),
    'src/computed/Nested.tsx': NESTED,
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
    // One factory that loads two modules. Their rules style the same element, and the first one
    // finishes loading after the second.
    'pages/several.tsx': lazyPage(`const Lazy = lazy(async () => {
  const [{ default: Outer }, { default: Nested }] = await Promise.all([
    import('../src/several/Outer.tsx'),
    import('../src/several/Nested.tsx'),
  ]);
  return { default: () => <Outer><Nested /></Outer> };
});`),
    'src/base.css': '.base { color: red; }\n',
    'src/theme.css': '.theme { color: green; }\n',
    ...orderedFiles('several', `await import('./Nested.tsx');`),
    // The page starts to load the component before any request renders it.
    'pages/preloaded.tsx': lazyPage(`const files = import.meta.glob('../src/glob/*.tsx');
const Lazy = lazy(files['../src/glob/Lazy.tsx']);
void Lazy.preload();`),
    // The first run imports a module and then fails. The second one loads another module.
    'pages/replaced.tsx': lazyPage(`let runs = 0;
const Lazy = lazy(async () => {
  if (runs++ === 0) {
    await import('../src/Unused.tsx');
    throw new Error('first run');
  }
  return await import('../src/glob/Lazy.tsx');
});
await Lazy.preload().catch(() => {});`),
    // Each function returns what another lazy component preloads, which never renders itself.
    'pages/inner.tsx': lazyPage(`const Inner = lazy(() => import('../src/glob/Lazy.tsx'));
const Lazy = lazy(() => Inner.preload());`),
    'pages/inner-loaded.tsx': lazyPage(`const files = import.meta.glob('../src/glob/*.tsx');
const Inner = lazy(files['../src/glob/Lazy.tsx']);
await Inner.preload();
const Lazy = lazy(() => Inner.preload());`),
    // Preloads keep the order the function asked in, whichever finishes first.
    'pages/parallel.tsx': lazyPage(`${orderedPair('parallel')}
const Lazy = lazy(async () => compose(...(await Promise.all([Outer.preload(), Nested.preload()]))));`),
    ...orderedFiles('parallel'),
    // The same one level down, beside a component that fails and one preloaded again.
    'pages/settled.tsx': lazyPage(`${orderedPair('settled')}
${FAILING}
const Both = lazy(async () => {
  const [, outer, nested] = await Promise.allSettled([
    Failing.preload(),
    Outer.preload(),
    Nested.preload(),
    Outer.preload(),
  ]);
  return compose(outer.value, nested.value);
});
const Lazy = lazy(() => Both.preload());`),
    ...orderedFiles('settled'),
    // The function returns another component in place of one that fails.
    'pages/backup.tsx': lazyPage(`const files = import.meta.glob('../src/glob/*.tsx');
${FAILING}
const Lazy = lazy(() => Failing.preload().catch(() => files['../src/glob/Lazy.tsx']()));`),
    // A failed import resolves to an inline component, so its preload contributes no CSS.
    'pages/inline.tsx': lazyPage(`const Inner = lazy(() =>
  import('../src/glob/Broken.tsx').catch(() => ({ default: () => <p>inline fallback</p> })),
);
const Lazy = lazy(async () => {
  const { default: Fallback } = await Inner.preload();
  const { default: Content } = await import('../src/glob/Lazy.tsx');
  return { default: () => <><Fallback /><Content /></> };
});`),
    // The only import() in the function is for a component it never needs.
    'pages/unneeded.tsx': lazyPage(`const files = import.meta.glob('../src/glob/*.tsx');
const Inner = lazy(files['../src/glob/Lazy.tsx']);
const Lazy = lazy(() => Inner.preload().catch(() => import('../src/Unused.tsx')));`),
    // The first run fails after its import, and the function preloads the component again.
    'pages/again.tsx': lazyPage(`let runs = 0;
const Inner = lazy(async () => {
  if (runs++ === 0) {
    await import('../src/Unused.tsx');
    throw new Error('first run');
  }
  return await import('../src/glob/Lazy.tsx');
});
const Lazy = lazy(() => Inner.preload().catch(() => Inner.preload()));`),
    // Neither function waits for a component that imported a module and never finishes.
    'pages/race.tsx': lazyPage(`const files = import.meta.glob('../src/glob/*.tsx');
const Inner = lazy(files['../src/glob/Lazy.tsx']);
const Never = lazy(() => import('../src/Unused.tsx').then(() => new Promise(() => {})));
const Lazy = lazy(() => Promise.race([Never.preload(), Inner.preload()]));`),
    'pages/unawaited.tsx': lazyPage(`const files = import.meta.glob('../src/glob/*.tsx');
const Inner = lazy(files['../src/glob/Lazy.tsx']);
const Never = lazy(() => import('../src/Unused.tsx').then(() => new Promise(() => {})));
const Lazy = lazy(async () => {
  void Never.preload();
  await new Promise((resolve) => setTimeout(resolve, 50));
  return await Inner.preload();
});`),
    'src/Unused.tsx': `import './unused.css';

export default function Unused() {
  return <p class="unused-marker">unused content</p>;
}
`,
  },
  rendersLazy: true,
  nested: true,
  routes: [
    { path: '/lazy' },
    { path: '/glob', laterRequests: true },
    { path: '/retry', laterRequests: true },
    { path: '/computed', laterRequests: true },
    { path: '/several', css: ['.base', '.theme'], laterRequests: true },
    { path: '/preloaded', laterRequests: true },
    { path: '/replaced', laterRequests: true },
    { path: '/inner', laterRequests: true },
    { path: '/inner-loaded', laterRequests: true },
    { path: '/parallel', css: ['.base', '.theme'], laterRequests: true },
    { path: '/settled', css: ['.base', '.theme'], laterRequests: true },
    { path: '/backup', laterRequests: true },
    { path: '/inline', html: ['inline fallback'], laterRequests: true },
    { path: '/unneeded', laterRequests: true },
    { path: '/again', laterRequests: true },
    { path: '/race', laterRequests: true },
    { path: '/unawaited', laterRequests: true },
  ],
  changed: { file: 'src/glob/Lazy.tsx', contents: globLazy('changed', 'changed content') },
  // The server wraps each lazy component and the client doesn't, so hydration keys must still match.
  async hydrated(page) {
    await page.locator('.lazy-marker[data-hydrated]').waitFor();
    await page.locator('.nested-marker').waitFor();
    // A hydration key mismatch renders the component again beside the server markup.
    expect(await page.locator('.lazy-marker').count()).toBe(1);
    expect(await page.locator('.nested-marker').count()).toBe(1);
  },
});
