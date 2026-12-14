<script setup lang="ts">
import { Link, useNonce } from '@void/vue';
import { ref } from 'vue';

const nonce = useNonce();
const added = ref(false);
// :innerHTML writes the CSS raw; Vue would escape `&` and `>` in a text child.
const serverCss = '.csp-nonce-page { & > .csp-server-styled { color: rgb(0, 128, 0); } }';
const clientCss = '.csp-nonce-page { & > .csp-client-styled { color: rgb(0, 0, 255); } }';
</script>

<template>
  <div class="csp-nonce-page">
    <h1>CSP Nonce</h1>
    <component is="style" :nonce="nonce" :innerHTML="serverCss" />
    <p class="csp-server-styled">Styled on the server</p>
    <button type="button" @click="added = true">Add a style</button>
    <template v-if="added">
      <component is="style" :nonce="nonce" :innerHTML="clientCss" />
      <p class="csp-client-styled">Styled in the browser</p>
    </template>
    <Link href="/" data-testid="csp-home">Home</Link>
  </div>
</template>
