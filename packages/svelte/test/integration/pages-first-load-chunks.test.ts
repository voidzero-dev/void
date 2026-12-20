import { join } from 'node:path';
import { definePagesFirstLoadChunksTest } from '../../../../test/pages-first-load-chunks.ts';

definePagesFirstLoadChunksTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidSvelte',
  extension: 'svelte',
  component: (
    code,
    layout,
  ) => `${layout ? `<script module>\nexport const layout = ${layout};\n</script>` : ''}
<script>
${code}
  let { children } = $props();
</script>
<div>{text}{@render children?.()}</div>`,
  files: {
    'src/Counter.svelte': `<script>
  import './counter-state';
  let count = $state(0);
</script>
<button onclick={() => count++}>{count}</button>`,
    'pages/layout.svelte': `<script>
  import './layout.css';
  import { shellName } from '../src/shell';
  let { children } = $props();
</script>
<main class={shellName}>{@render children()}</main>`,
    'pages/index.svelte': `<script>
  import './index.css';
  import { shared } from '../src/shared';
</script>
<h1>{shared('home')}</h1>`,
    'pages/about.svelte': `<script>
  import { shared } from '../src/shared';
</script>
<h1>{shared('about')}</h1>`,
    'pages/counter.island.svelte': `<script module>
  export const layout = false;
</script>
<script>
  import './counter.css';
  import Counter from '../src/Counter.svelte' with { island: 'visible' };
</script>
<Counter />`,
  },
});
