import { join } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { USE_NONCE_CSS, definePagesCspContract } from '../../../../test/pages-csp-contract.ts';
import { islandsPlugin } from '../../src/plugin-islands.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

const css = JSON.stringify(USE_NONCE_CSS);
const page = (props: string) => `<script setup lang="ts">
import { useNonce } from '@void/vue';
${props}
const nonce = useNonce();
const css = ${css};
</script>
<template>
  <component is="style" :nonce="nonce" :innerHTML="css" />
  <h1 class="csp-use-nonce">{{ title }}</h1>
</template>
`;

definePagesCspContract({
  packageDir: join(import.meta.dirname, '../..'),
  extension: 'vue',
  pagesPlugin: (pagesDir) =>
    pagesPlugin(pagesDir).find((plugin) => plugin.name === 'void-vue:pages'),
  islandsPlugin: (pagesDir) => islandsPlugin(pagesDir),
  vitePlugins: () => [vue()],
  page: page('defineProps<{ title: string }>();\n'),
  islandPage: page('const title = "Island";\n'),
});
