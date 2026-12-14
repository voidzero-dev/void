import { join } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { definePagesCspContract } from '../../../../test/pages-csp-contract.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

definePagesCspContract({
  packageDir: join(import.meta.dirname, '../..'),
  extension: 'svelte',
  pagesPlugin,
  vitePlugins: () => [svelte()],
  page: `<script>
  import { useNonce } from '@void/svelte';
  let { title } = $props();
  const nonce = useNonce();
</script>
<svelte:element this="style" {nonce}>{'.csp-use-nonce { color: green; }'}</svelte:element>
<h1 class="csp-use-nonce">{title}</h1>
`,
});
