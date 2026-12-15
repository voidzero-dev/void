import { defineCspStarterContract } from '../../../../test/csp-starter-contract.ts';

defineCspStarterContract({
  framework: 'svelte',
  aboutPage: `<script lang="ts">
  import { Link, useNonce } from '@void/svelte';
  const nonce = useNonce();
  const nonceAttr = nonce ? \` nonce="\${nonce}"\` : '';
</script>

{@html \`<style\${nonceAttr}>.csp-about { color: rgb(0, 128, 0); }</style>\`}
<main>
  <h1 class="csp-about">About</h1>
  <Link href="/" data-testid="csp-home">Home</Link>
</main>
`,
});
