import { join } from 'node:path';
import { definePagesNavigationCssTest } from '../../../../test/pages-navigation-css.ts';

definePagesNavigationCssTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidSvelte',
  files: {
    'pages/layout.svelte': `<script>
  import '../src/root.css';
  let { children } = $props();
</script>
<main>{@render children()}</main>`,
    'pages/_layouts/plain.svelte': `<script>
  import '../../src/plain.css';
  import '../../src/chain-1';
  let { children } = $props();
</script>
<section>{@render children()}</section>`,
    'pages/docs/layout.svelte': `<script>
  import '../../src/docs.css';
  import '../../src/chain-1';
  let { children } = $props();
</script>
<article>{@render children()}</article>`,
    'pages/named.svelte': `<script module>
  export const layout = 'plain';
</script>
<script>
  import '../src/named.css';
</script>
<p class="card">Named</p>`,
    'pages/docs/intro.svelte': `<script>
  import '../../src/intro.css';
</script>
<p class="card">Intro</p>`,
    'pages/index.svelte': `<script>
  import { Link } from '@void/svelte';
</script>
<nav>
  <Link id="to-named" href="/named" prefetch={false}>Named</Link>
  <Link id="to-intro" href="/docs/intro" prefetch={false}>Intro</Link>
  <Link id="hover-named" href="/named" prefetch="hover">Named</Link>
  <Link id="hover-intro" href="/docs/intro" prefetch="hover">Intro</Link>
</nav>`,
  },
});
