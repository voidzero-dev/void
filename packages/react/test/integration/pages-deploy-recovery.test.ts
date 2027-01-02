import { join } from 'node:path';
import { definePagesDeployRecoveryTests } from '../../../../test/pages-deploy-recovery.ts';

definePagesDeployRecoveryTests({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidReact',
  page: {
    extension: 'tsx',
    source: `import { useState } from 'react';
import { Link } from '@void/react';
export default function Page() {
  const [count, setCount] = useState(0);
  return <><button onClick={() => setCount(count + 1)}>{\`RELEASE \${count}\`}</button>
    <Link href="/">Home</Link> <Link href="/other">Other</Link>
    <form method="post"><input name="note" /><button>Order</button></form></>;
}`,
  },
  island: {
    component: `import { useState } from 'react';
export default function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{\`RELEASE \${count}\`}</button>;
}`,
    page: `import Counter from '../src/Counter' with { island: 'load' };
export default function Page() { return <Counter />; }`,
  },
});
