import { join } from 'node:path';
import { definePagesFirstLoadChunksTest } from '../../../../test/pages-first-load-chunks.ts';

definePagesFirstLoadChunksTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidReact',
  files: {
    'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
    'src/Counter.tsx': `import { useState } from 'react';
export default function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
}`,
    'pages/layout.tsx': `import './layout.css';
import { shellName } from '../src/shell';
export default function Layout({ children }) { return <main className={shellName}>{children}</main>; }`,
    'pages/layout.css': '.root-layout { --root-layout: 1; }\n',
    'pages/index.tsx': `import './index.css';
import { shared } from '../src/shared';
export default function Home() { return <h1>{shared('home')}</h1>; }`,
    'pages/about.tsx': `import { shared } from '../src/shared';
export default function About() { return <h1>{shared('about')}</h1>; }`,
    'pages/counter.island.tsx': `import Counter from '../src/Counter' with { island: 'load' };
export default function CounterPage() { return <Counter />; }`,
  },
});
