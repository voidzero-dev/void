import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { USE_NONCE_CSS, definePagesCspContract } from '../../../../test/pages-csp-contract.ts';
import { islandsPlugin } from '../../src/plugin-islands.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

const css = JSON.stringify(USE_NONCE_CSS);

definePagesCspContract({
  packageDir: join(import.meta.dirname, '../..'),
  extension: 'tsx',
  pagesPlugin,
  islandsPlugin: (pagesDir) => islandsPlugin(pagesDir),
  vitePlugins: () => [react()],
  frameworkScript: "window.__later = 1",
  // The deferred prop suspends, so React streams the boundary and its client render script.
  page: `import { Suspense, use } from 'react';
import { useNonce } from '@void/react';
// It reads the nonce after resuming, so the request store must survive React's suspension.
function Later({ later }: { later: Promise<string> }) {
  const text = use(later);
  return (
    <>
      <p>{text}</p>
      <script nonce={useNonce()}>{"window.__later = 1"}</script>
    </>
  );
}
export default function Home({ title, later }: { title: string; later: Promise<string> }) {
  return (
    <main>
      <style href="use-nonce" precedence="page" nonce={useNonce()}>{${css}}</style>
      <h1 className="csp-use-nonce">{title}</h1>
      <Suspense fallback={<p>Loading</p>}>
        <Later later={later} />
      </Suspense>
    </main>
  );
}
`,
  // React hoists the precedence style; the legacy string renderer would drop its nonce.
  islandPage: `import { useNonce } from '@void/react';
export default function Home() {
  return (
    <main>
      <style href="use-nonce" precedence="page" nonce={useNonce()}>{${css}}</style>
      <h1 className="csp-use-nonce">Island</h1>
    </main>
  );
}
`,
  // Nothing resolves the promise on the server, as with data only the browser has.
  islandPendingPage: `import { Suspense, use } from 'react';
const never = new Promise<string>(() => {});
function Never() {
  return <p>{use(never)}</p>;
}
export default function Pending() {
  return (
    <main>
      <Suspense fallback={<p>Pending fallback</p>}>
        <Never />
      </Suspense>
    </main>
  );
}
`,
  frameworkScript: '$RX(',
});
