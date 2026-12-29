import { join } from 'node:path';
import { definePagesFirstLoadChunksTest } from '../../../../test/pages-first-load-chunks.ts';

definePagesFirstLoadChunksTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidSolid',
  extension: 'tsx',
  component: (code, layout) => `${code}
${layout ? `export const layout = ${layout};` : ''}
export default function Component(props) { return <div>{text}{props.children}</div>; }`,
  files: {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { jsx: 'preserve', jsxImportSource: 'solid-js' },
    }),
    'src/Counter.tsx': `import './counter-state';
import { createSignal } from 'solid-js';
export default function Counter() {
  const [count, setCount] = createSignal(0);
  return <button onClick={() => setCount(count() + 1)}>{count()}</button>;
}`,
    'pages/layout.tsx': `import './layout.css';
import { shellName } from '../src/shell';
export default function Layout(props) { return <main class={shellName}>{props.children}</main>; }`,
    'pages/index.tsx': `import './index.css';
import { shared } from '../src/shared';
export default function Home() { return <h1>{shared('home')}</h1>; }`,
    'pages/about.tsx': `import { shared } from '../src/shared';
export default function About() { return <h1>{shared('about')}</h1>; }`,
    'pages/counter.island.tsx': `import './counter.css';
import Counter from '../src/Counter' with { island: 'visible' };
export const layout = false;
export default function CounterPage() { return <Counter />; }`,
  },
});
