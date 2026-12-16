import { defineCspStarterContract } from '../../../../test/csp-starter-contract.ts';

defineCspStarterContract({
  framework: 'vue',
  aboutPage: `<script setup lang="ts">
import { Link, useNonce } from '@void/vue';
const nonce = useNonce();
</script>

<template>
  <main>
    <component is="style" :nonce="nonce">.csp-about { color: rgb(0, 128, 0); }</component>
    <h1 class="csp-about">About</h1>
    <Link href="/" data-testid="csp-home">Home</Link>
  </main>
</template>
`,
});
