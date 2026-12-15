import { join } from 'node:path';
import { definePagesStaticRootLayoutTest } from '../../../../test/pages-static-root-layout.ts';

definePagesStaticRootLayoutTest({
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
});
