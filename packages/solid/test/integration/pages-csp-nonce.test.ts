import { join } from 'node:path';
import solid from 'vite-plugin-solid';
import { USE_NONCE_CSS, definePagesCspContract } from '../../../../test/pages-csp-contract.ts';
import { islandsPlugin } from '../../src/plugin-islands.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

const css = JSON.stringify(USE_NONCE_CSS);
const page = `import { useNonce } from '@void/solid';
export default function Home(props: { title?: string }) {
  const nonce = useNonce();
  return (
    <>
      <style nonce={nonce}>{${css}}</style>
      <h1 class="csp-use-nonce">{props.title ?? 'Island'}</h1>
    </>
  );
}
`;

definePagesCspContract({
  packageDir: join(import.meta.dirname, '../..'),
  extension: 'tsx',
  pagesPlugin,
  islandsPlugin: (pagesDir) => islandsPlugin(pagesDir),
  vitePlugins: () => [solid({ ssr: true })],
  resolve: {
    alias: [
      {
        find: /^@void\/solid$/,
        replacement: join(import.meta.dirname, '../../src/runtime/index.ts'),
      },
    ],
  },
  page,
  islandPage: page,
  // Solid's hydration bootstrap.
  inlineScripts: ['_$HY'],
});
