import { join } from 'node:path';
import solid from 'vite-plugin-solid';
import { definePagesCspContract } from '../../../../test/pages-csp-contract.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

definePagesCspContract({
  packageDir: join(import.meta.dirname, '../..'),
  extension: 'tsx',
  pagesPlugin,
  vitePlugins: () => [solid({ ssr: true })],
  resolve: { alias: { '@void/solid': join(import.meta.dirname, '../../src/runtime/index.ts') } },
  page: `import { useNonce } from '@void/solid';
export default function Home(props: { title: string }) {
  const nonce = useNonce();
  return (
    <>
      <style nonce={nonce}>{'.csp-use-nonce { color: green; }'}</style>
      <h1 class="csp-use-nonce">{props.title}</h1>
    </>
  );
}
`,
  // Solid's hydration bootstrap.
  frameworkScript: '_$HY',
});
