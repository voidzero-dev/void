import { join } from 'node:path';
import { definePagesBuildIdChunksTest } from '../../../../test/pages-build-id-chunks.ts';

definePagesBuildIdChunksTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidVue',
  files: {
    'pages/layout.vue': `<script setup>
import '../src/client-env';
</script>
<template><main><slot /></main></template>`,
    'pages/index.vue': `<script setup>
defineProps(['greeting']);
</script>
<template><h1>{{ greeting }}</h1></template>`,
  },
});
