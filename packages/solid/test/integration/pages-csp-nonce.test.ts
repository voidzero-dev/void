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
  page: `export default function Home(props: { title: string }) {
  return <h1>{props.title}</h1>;
}
`,
  // Solid's hydration bootstrap.
  frameworkScript: '_$HY',
});
