import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { definePagesCspContract } from '../../../../test/pages-csp-contract.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

definePagesCspContract({
  packageDir: join(import.meta.dirname, '../..'),
  extension: 'tsx',
  pagesPlugin,
  vitePlugins: () => [react()],
  // The deferred prop suspends, so React streams the boundary's client render script.
  page: `import { Suspense, use } from 'react';
import { useNonce } from '@void/react';
function Later({ later }: { later: Promise<string> }) {
  return <p>{use(later)}</p>;
}
export default function Home({ title, later }: { title: string; later: Promise<string> }) {
  return (
    <main>
      <style href="use-nonce" precedence="page" nonce={useNonce()}>{'.csp-use-nonce { color: green; }'}</style>
      <h1 className="csp-use-nonce">{title}</h1>
      <Suspense fallback={<p>Loading</p>}>
        <Later later={later} />
      </Suspense>
    </main>
  );
}
`,
  frameworkScript: '$RX(',
});
