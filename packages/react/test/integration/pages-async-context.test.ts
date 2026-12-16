import { definePagesAsyncContextContract } from '../../../../test/pages-async-context-contract.ts';

definePagesAsyncContextContract({
  playground: 'playground/react-pages',
  plugin: { name: 'voidReact', module: '@void/react/plugin' },
  pages: {
    'pages/locale.tsx': `import { Suspense, use } from 'react';
import { scope } from '../src/locale.ts';
import type { Props } from './locale.server.ts';

function Later({ later }: Pick<Props, 'later'>) {
  return <p>{use(later)}</p>;
}

export default function LocalePage({ loaded, later }: Props) {
  return (
    <main>
      <p>{loaded}</p>
      <p>{'shell=' + scope()}</p>
      <Suspense fallback={<p>waiting</p>}>
        <Later later={later} />
      </Suspense>
    </main>
  );
}
`,
    // No deferred props, so React itself streams the boundary once the timer fires.
    'pages/suspended.tsx': `import { Suspense, use } from 'react';
import { scope, tick } from '../src/locale.ts';

function Suspended({ ready }: { ready: Promise<void> }) {
  use(ready);
  return <p>{'suspended=' + scope()}</p>;
}

export default function SuspendedPage() {
  return (
    <main>
      <p>{'shell=' + scope()}</p>
      <Suspense fallback={<p>waiting</p>}>
        <Suspended ready={tick(50)} />
      </Suspense>
    </main>
  );
}
`,
  },
  suspended: { streamed: true },
});
