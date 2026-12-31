import { join } from 'node:path';
import { definePagesDeployRecoveryTests } from '../../../../test/pages-deploy-recovery.ts';

definePagesDeployRecoveryTests({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidSvelte',
  page: {
    extension: 'svelte',
    source: `<script>
  import { Link } from '@void/svelte';
  let count = $state(0);
</script>
<button onclick={() => count++}>RELEASE {count}</button>
<Link href="/">Home</Link> <Link href="/other">Other</Link>
<form method="post"><input name="note" /><button>Order</button></form>`,
  },
  island: {
    component: `<script>
  let count = $state(0);
</script>
<button onclick={() => count++}>RELEASE {count}</button>`,
    page: `<script>
  import Counter from '../src/Counter.svelte' with { island: 'load' };
</script>
<Counter />`,
  },
});
