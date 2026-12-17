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
  ],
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
