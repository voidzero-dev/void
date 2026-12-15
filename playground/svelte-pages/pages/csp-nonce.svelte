<script lang="ts">
  import { Link, useNonce } from '@void/svelte';

  const nonce = useNonce();
  let added = $state(false);
  // Without a policy there is no nonce, so leave the attribute out.
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';
  // {@html} writes the CSS raw; Svelte would escape `&` in a text child.
  const serverCss = '.csp-nonce-page { & > .csp-server-styled { color: rgb(0, 128, 0); } }';
  const clientCss = '.csp-nonce-page { & > .csp-client-styled { color: rgb(0, 0, 255); } }';
</script>

<div class="csp-nonce-page">
  <h1>CSP Nonce</h1>
  {@html `<style${nonceAttr}>${serverCss}</style>`}
  <p class="csp-server-styled">Styled on the server</p>
  <button type="button" onclick={() => (added = true)}>Add a style</button>
  {#if added}
    {@html `<style${nonceAttr}>${clientCss}</style>`}
    <p class="csp-client-styled">Styled in the browser</p>
  {/if}
  <Link href="/" data-testid="csp-home">Home</Link>
</div>
