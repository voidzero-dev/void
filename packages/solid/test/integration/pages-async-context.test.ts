import { definePagesAsyncContextContract } from '../../../../test/pages-async-context-contract.ts';

definePagesAsyncContextContract({
  playground: 'playground/solid-pages',
  plugin: { name: 'voidSolid', module: '@void/solid/plugin' },
  pages: {
    'pages/locale.tsx': `import { scope } from '../src/locale.ts';
import type { Props } from './locale.server.ts';

export default function LocalePage(props: Props) {
  return (
    <main>
      <p>{props.loaded}</p>
      <p>{'shell=' + scope()}</p>
      {props.later.loading ? <p>waiting</p> : <p>{props.later.value}</p>}
    </main>
  );
}
`,
    // renderToStringAsync waits for the resource, then renders the boundary's content.
    'pages/suspended.tsx': `import { createResource, Suspense } from 'solid-js';
import { scope, tick } from '../src/locale.ts';

function Suspended() {
  const [ready] = createResource(async () => {
    await tick(50);
    return true;
  });
  return <p>{ready() ? 'suspended=' + scope() : 'pending'}</p>;
}

export default function SuspendedPage() {
  return (
    <main>
      <p>{'shell=' + scope()}</p>
      <Suspense fallback={<p>waiting</p>}>
        <Suspended />
      </Suspense>
    </main>
  );
}
`,
  },
  suspended: { streamed: false },
});
