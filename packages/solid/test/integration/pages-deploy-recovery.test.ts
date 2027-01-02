import { join } from 'node:path';
import { definePagesDeployRecoveryTests } from '../../../../test/pages-deploy-recovery.ts';

definePagesDeployRecoveryTests({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidSolid',
  files: {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { jsx: 'preserve', jsxImportSource: 'solid-js' },
    }),
  },
  page: {
    extension: 'tsx',
    source: `import { createSignal } from 'solid-js';
import { Link } from '@void/solid';
export default function Page() {
  const [count, setCount] = createSignal(0);
  return <><button onClick={() => setCount(count() + 1)}>{\`RELEASE \${count()}\`}</button>
    <Link href="/">Home</Link> <Link href="/other">Other</Link>
    <form method="post"><input name="note" /><button>Order</button></form></>;
}`,
  },
  island: {
    component: `import { createSignal } from 'solid-js';
export default function Counter() {
  const [count, setCount] = createSignal(0);
  return <button onClick={() => setCount(count() + 1)}>{\`RELEASE \${count()}\`}</button>;
}`,
    page: `import Counter from '../src/Counter' with { island: 'load' };
export default function Page() { return <Counter />; }`,
  },
});
