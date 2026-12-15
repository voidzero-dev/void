import { join } from 'node:path';
import { definePagesBuildIdChunksTest } from '../../../../test/pages-build-id-chunks.ts';

definePagesBuildIdChunksTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidReact',
  files: {
    'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
    'pages/layout.tsx': `import '../src/client-env';
export default function Layout({ children }) { return <main>{children}</main>; }`,
    'pages/index.tsx': 'export default function Home({ greeting }) { return <h1>{greeting}</h1>; }',
  },
});
