import { join } from 'node:path';
import { definePagesRootLayoutEntryTest } from '../../../../test/pages-root-layout-entry.ts';

definePagesRootLayoutEntryTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidReact',
  files: {
    'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
    'pages/layout.tsx': `import './layout.css';
export default function Layout({ children }) { return <main className="root-layout">{children}</main>; }`,
    'pages/index.tsx': 'export default function Home() { return <h1>Home</h1>; }',
    'pages/about.tsx': 'export default function About() { return <h1>About</h1>; }',
  },
  aboutWithoutLayout: {
    'pages/about.tsx': `export const layout = false;
export default function About() { return <h1>About</h1>; }`,
  },
  errorPage: {
    'pages/_error.tsx':
      'export default function RootError(props) { return <h1>{props.error.message}</h1>; }',
  },
});
