import { join } from 'node:path';
import { definePagesRootLayoutEntryTest } from '../../../../test/pages-root-layout-entry.ts';

definePagesRootLayoutEntryTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidVue',
  files: {
    'pages/layout.vue': `<script setup>
import './layout.css';
</script>
<template><main class="root-layout"><slot /></main></template>`,
    'pages/index.vue': '<template><h1>Home</h1></template>',
    'pages/about.vue': '<template><h1>About</h1></template>',
  },
  aboutWithoutLayout: {
    'pages/about.vue': `<script>
export const layout = false;
</script>
<template><h1>About</h1></template>`,
  },
  errorPage: {
    'pages/_error.vue': `<script setup>
defineProps(['error']);
</script>
<template><h1>{{ error.message }}</h1></template>`,
  },
});
