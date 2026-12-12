import { join } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { definePagesCspContract } from '../../../../test/pages-csp-contract.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

definePagesCspContract({
  packageDir: join(import.meta.dirname, '../..'),
  extension: 'vue',
  pagesPlugin: (pagesDir) =>
    pagesPlugin(pagesDir).find((plugin) => plugin.name === 'void-vue:pages'),
  vitePlugins: () => [vue()],
  page: `<script setup lang="ts">
defineProps<{ title: string }>();
</script>
<template><h1>{{ title }}</h1></template>
`,
});
