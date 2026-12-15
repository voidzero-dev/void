import { join } from 'node:path';
import { definePagesBuildIdChunksTest } from '../../../../test/pages-build-id-chunks.ts';

definePagesBuildIdChunksTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidSolid',
  files: {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { jsx: 'preserve', jsxImportSource: 'solid-js' },
    }),
    'pages/layout.tsx': `import '../src/client-env';
export default function Layout(props) { return <main>{props.children}</main>; }`,
    'pages/index.tsx': 'export default function Home(props) { return <h1>{props.greeting}</h1>; }',
  },
});
