import { join } from 'node:path';
import { definePagesNavigationCssTest } from '../../../../test/pages-navigation-css.ts';

definePagesNavigationCssTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidReact',
  files: {
    'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
    'pages/layout.tsx': `import '../src/root.css';
export default function Layout({ children }) { return <main>{children}</main>; }`,
    'pages/_layouts/plain.tsx': `import '../../src/plain.css';
import '../../src/chain-1';
export default function Plain({ children }) { return <section>{children}</section>; }`,
    'pages/docs/layout.tsx': `import '../../src/docs.css';
import '../../src/chain-1';
export default function Docs({ children }) { return <article>{children}</article>; }`,
    'pages/named.tsx': `import '../src/named.css';
export const layout = 'plain';
export default function Named() { return <p className="card">Named</p>; }`,
    'pages/docs/intro.tsx': `import '../../src/intro.css';
export default function Intro() { return <p className="card">Intro</p>; }`,
    'pages/index.tsx': `import { Link } from '@void/react';
export default function Home() {
  return <nav>
    <Link id="to-named" href="/named" prefetch={false}>Named</Link>
    <Link id="to-intro" href="/docs/intro" prefetch={false}>Intro</Link>
    <Link id="hover-named" href="/named" prefetch="hover">Named</Link>
    <Link id="hover-intro" href="/docs/intro" prefetch="hover">Intro</Link>
  </nav>;
}`,
  },
});
