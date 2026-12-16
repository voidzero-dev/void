import { definePagesAsyncContextContract } from '../../../../test/pages-async-context-contract.ts';

// Svelte's server render is synchronous, so only `defer()` runs after the shell.
definePagesAsyncContextContract({
  playground: 'playground/svelte-pages',
  plugin: { name: 'voidSvelte', module: '@void/svelte/plugin' },
  pages: {
    'pages/locale.svelte': `<script lang="ts">
  import { scope } from '../src/locale.ts';
  import type { Props } from './locale.server.ts';

  let { loaded, later }: Props = $props();
  const shell = scope();
</script>

<main>
  <p>{loaded}</p>
  <p>shell={shell}</p>
  {#if later.loading}
    <p>waiting</p>
  {:else}
    <p>{later.value}</p>
  {/if}
</main>
`,
  },
});
