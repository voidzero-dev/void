import { join } from 'node:path';
import { definePagesRootLayoutEntryTest } from '../../../../test/pages-root-layout-entry.ts';

definePagesRootLayoutEntryTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidSvelte',
  files: {
    'pages/layout.svelte': `<script>
  import './layout.css';
  let { children } = $props();
</script>
<main class="root-layout">{@render children()}</main>`,
    'pages/index.svelte': '<h1>Home</h1>',
    'pages/about.svelte': '<h1>About</h1>',
  },
  aboutWithoutLayout: {
    'pages/about.svelte': `<script module>
  export const layout = false;
</script>
<h1>About</h1>`,
  },
  errorPage: {
    'pages/_error.svelte': `<script>
  let { error } = $props();
</script>
<h1>{error.message}</h1>`,
  },
});
