import { expect } from 'vite-plus/test';
import { definePagesLazyCssContract } from '../../../../test/pages-lazy-css-contract.ts';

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

const components = {
  lazy: lazy(() => import('../src/Lazy.tsx')),
  unused: lazy(() => import('../src/Unused.tsx')),
};

export default function LazyPage() {
  const Lazy = components.lazy;
  return (
    <main>
      <Lazy />
      <IdProbe />
    </main>
  );
}
`,
    // The lazy \`Nested\` is a memo component mapped from a named export. \`Lazy\` imports a class
    // with private static state both statically and with \`import()\`, and calls it as it renders.
    'src/Lazy.tsx': `import { lazy } from 'react';
import { IdProbe } from './IdProbe.tsx';
import { Formatter as StaticFormatter } from './formatter.ts';
import './lazy.css';

const Nested = lazy(() => import('./Nested.tsx').then(({ Nested }) => ({ default: Nested })));
const { Formatter } = await import('./formatter.ts');

export default function Lazy() {
  return (
    <section className="lazy-marker">
      <p>lazy content</p>
      <p>{\`formatter=\${Formatter.format('lazy')} identical=\${Formatter === StaticFormatter}\`}</p>
      <IdProbe />
      <Nested />
    </section>
  );
}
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
    'src/Nested.tsx': `import { memo } from 'react';
import './nested.css';

export const Nested = memo(function Nested() {
  return <p className="nested-marker">nested content</p>;
});
`,
    'src/Unused.tsx': `import './unused.css';

export default function Unused() {
  return <p className="unused-marker">unused content</p>;
}
`,
  },
  rendersLazy: true,
  nested: true,
  html: ['formatter=LAZY identical=true'],
  async hydrated(page) {
    const probes = page.locator('[data-id-probe]');
    await expect.poll(() => probes.count()).toBe(2);
    for (const probe of await probes.all()) {
      await expect.poll(() => probe.getAttribute('data-client-id')).not.toBe('');
      expect(await probe.getAttribute('data-client-id')).toBe(await probe.getAttribute('id'));
    }
  },
});
