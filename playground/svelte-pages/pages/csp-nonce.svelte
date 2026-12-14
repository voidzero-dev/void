<script lang="ts">
  import { Link, useNonce } from '@void/svelte';

  const nonce = useNonce();
  let added = $state(false);
</script>

<div>
  <h1>CSP Nonce</h1>
  <svelte:element this="style" {nonce}>{'.csp-server-styled { color: rgb(0, 128, 0); }'}</svelte:element>
  <p class="csp-server-styled">Styled on the server</p>
  <button type="button" onclick={() => (added = true)}>Add a style</button>
  {#if added}
    <svelte:element this="style" {nonce}>{'.csp-client-styled { color: rgb(0, 0, 255); }'}</svelte:element>
    <p class="csp-client-styled">Styled in the browser</p>
  {/if}
  <Link href="/" data-testid="csp-home">Home</Link>
</div>
