import { join } from 'node:path';
import { definePagesBuildIdChunksTest } from '../../../../test/pages-build-id-chunks.ts';

definePagesBuildIdChunksTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidSvelte',
  files: {
    'pages/layout.svelte': `<script>
  import '../src/client-env';
  let { children } = $props();
</script>
<main>{@render children()}</main>`,
    'pages/index.svelte': `<script>
  let { greeting } = $props();
</script>
<h1>{greeting}</h1>`,
  },
});
