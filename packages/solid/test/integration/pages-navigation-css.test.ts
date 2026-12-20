import { join } from 'node:path';
import { definePagesNavigationCssTest } from '../../../../test/pages-navigation-css.ts';

definePagesNavigationCssTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidSolid',
  files: {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { jsx: 'preserve', jsxImportSource: 'solid-js' },
    }),
    'pages/layout.tsx': `import '../src/root.css';
export default function Layout(props) { return <main>{props.children}</main>; }`,
    'pages/_layouts/plain.tsx': `import '../../src/plain.css';
import '../../src/chain-1';
export default function Plain(props) { return <section>{props.children}</section>; }`,
    'pages/docs/layout.tsx': `import '../../src/docs.css';
import '../../src/chain-1';
export default function Docs(props) { return <article>{props.children}</article>; }`,
    'pages/named.tsx': `import '../src/named.css';
export const layout = 'plain';
export default function Named() { return <p class="card">Named</p>; }`,
    'pages/docs/intro.tsx': `import '../../src/intro.css';
export default function Intro() { return <p class="card">Intro</p>; }`,
    'pages/index.tsx': `import { Link } from '@void/solid';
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
