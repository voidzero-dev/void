import { join } from 'node:path';
import { definePagesFirstLoadChunksTest } from '../../../../test/pages-first-load-chunks.ts';

definePagesFirstLoadChunksTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidVue',
  extension: 'vue',
  component: (
    code,
    layout,
  ) => `${layout ? `<script>\nexport const layout = ${layout};\n</script>` : ''}
<script setup>
${code}
</script>
<template><div>{{ text }}<slot /></div></template>`,
  files: {
    'src/Counter.vue': `<script setup>
import './counter-state';
import { ref } from 'vue';
const count = ref(0);
</script>
<template><button @click="count++">{{ count }}</button></template>`,
    'pages/layout.vue': `<script setup>
import './layout.css';
import { shellName } from '../src/shell';
</script>
<template><main :class="shellName"><slot /></main></template>`,
    'pages/index.vue': `<script setup>
import './index.css';
import { shared } from '../src/shared';
</script>
<template><h1>{{ shared('home') }}</h1></template>`,
    'pages/about.vue': `<script setup>
import { shared } from '../src/shared';
</script>
<template><h1>{{ shared('about') }}</h1></template>`,
    'pages/counter.island.vue': `<script>
export const layout = false;
</script>
<script setup>
import './counter.css';
import Counter from '../src/Counter.vue' with { island: 'visible' };
</script>
<template><Counter /></template>`,
  },
});
