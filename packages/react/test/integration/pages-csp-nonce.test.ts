import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import {
  USE_NONCE_CSS,
  definePagesCspContract,
  loadPagesRenderer,
  requestStreamingCspPage,
} from '../../../../test/pages-csp-contract.ts';
import { islandsPlugin } from '../../src/plugin-islands.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

const css = JSON.stringify(USE_NONCE_CSS);

definePagesCspContract({
  packageDir: join(import.meta.dirname, '../..'),
  extension: 'tsx',
  pagesPlugin,
  islandsPlugin: (pagesDir) => islandsPlugin(pagesDir),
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
  inlineScripts: ['$RX('],
});

// Slow suspends on its first render and resumes on the server in a later task, where it reads
// the nonce: the request store must survive React's suspension.
const STREAMED_PAGE = `import { Suspense, use } from 'react';
import { useNonce } from '@void/react';
let slow: Promise<void> | undefined;
function Slow() {
  slow ??= new Promise((resolve) => setTimeout(resolve, 20));
  use(slow);
  return <style nonce={useNonce()}>{${css}}</style>;
}
export default function Home() {
  return (
    <Suspense fallback={null}>
      <Slow />
    </Suspense>
  );
}
`;

describe('suspended page', () => {
  let root: string;
  let renderer: Awaited<ReturnType<typeof loadPagesRenderer>> | undefined;

  beforeAll(async () => {
    root = await createPackageFixtureDir(join(import.meta.dirname, '../..'), '.tmp-csp-streamed-');
    renderer = await loadPagesRenderer({
      root,
      mode: 'production',
      files: { 'pages/index.tsx': STREAMED_PAGE },
      pagesPlugin,
      vite: { plugins: [react()] },
    });
  });

  afterAll(async () => {
    await renderer?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('gives useNonce() the nonce after the component resumes', async () => {
    const { html, nonce } = await requestStreamingCspPage(renderer!.renderPage);
    expect(html).toContain(`<style nonce="${nonce}">${USE_NONCE_CSS}</style>`);
  });
});
