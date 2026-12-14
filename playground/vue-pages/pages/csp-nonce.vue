<script setup lang="ts">
import { Link, useNonce } from '@void/vue';
import { ref } from 'vue';

const nonce = useNonce();
const added = ref(false);
</script>

<template>
  <div>
    <h1>CSP Nonce</h1>
    <component is="style" :nonce="nonce">.csp-server-styled { color: rgb(0, 128, 0); }</component>
    <p class="csp-server-styled">Styled on the server</p>
    <button type="button" @click="added = true">Add a style</button>
    <template v-if="added">
      <component is="style" :nonce="nonce">.csp-client-styled { color: rgb(0, 0, 255); }</component>
      <p class="csp-client-styled">Styled in the browser</p>
    </template>
    <Link href="/" data-testid="csp-home">Home</Link>
  </div>
</template>
