import { join } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { USE_NONCE_CSS, definePagesCspContract } from '../../../../test/pages-csp-contract.ts';
import { islandsPlugin } from '../../src/plugin-islands.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

const css = JSON.stringify(USE_NONCE_CSS);
const page = (props: string) => `<script>
  import { useNonce } from '@void/svelte';
  ${props}
  const nonce = useNonce();
  const css = ${css};
</script>
{@html \`<style nonce="\${nonce}">\${css}</style>\`}
<h1 class="csp-use-nonce">{title}</h1>
`;

definePagesCspContract({
  packageDir: join(import.meta.dirname, '../..'),
  extension: 'svelte',
  pagesPlugin,
  islandsPlugin: (pagesDir) => islandsPlugin(pagesDir),
  vitePlugins: () => [svelte()],
  page: page('let { title } = $props();'),
  islandPage: page("const title = 'Island';"),
});
