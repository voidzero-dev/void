import { definePagesLazyCssContract } from '../../../../test/pages-lazy-css-contract.ts';

// Svelte's server render is synchronous: an `{#await}` block renders its pending branch, so the
// lazy component renders in the browser. The import the server started still adds its CSS, so
// the component is styled when it appears.
definePagesLazyCssContract({
  playground: 'playground/svelte-pages',
  plugin: { name: 'voidSvelte', module: '@void/svelte/plugin' },
  pages: {
    'pages/index.svelte': `<main>index</main>
`,
    'pages/lazy.svelte': `<script lang="ts">
  const components = {
    lazy: () => import('../src/Lazy.svelte'),
    unused: () => import('../src/Unused.svelte'),
  };
</script>

<main>
  {#await components.lazy()}
    <p>loading</p>
  {:then { default: Lazy }}
    <Lazy />
  {/await}
</main>
`,
    'src/Lazy.svelte': `<script lang="ts">
  import './lazy.css';
</script>

<section class="lazy-marker"><p>lazy content</p></section>
`,
    'src/Unused.svelte': `<script lang="ts">
  import './unused.css';
</script>

<p class="unused-marker">unused content</p>
`,
  },
  rendersLazy: false,
  nested: false,
});
