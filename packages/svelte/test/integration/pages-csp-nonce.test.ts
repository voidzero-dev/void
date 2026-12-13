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
  let { title } = $props();
</script>
<h1>{title}</h1>
`,
});
