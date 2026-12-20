import { join } from 'node:path';
import { definePagesNavigationCssTest } from '../../../../test/pages-navigation-css.ts';

definePagesNavigationCssTest({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidVue',
  files: {
    'pages/layout.vue': `<script setup>
import '../src/root.css';
</script>
<template><main><slot /></main></template>`,
    'pages/_layouts/plain.vue': `<script setup>
import '../../src/plain.css';
import '../../src/chain-1';
</script>
<template><section><slot /></section></template>`,
    'pages/docs/layout.vue': `<script setup>
import '../../src/docs.css';
import '../../src/chain-1';
</script>
<template><article><slot /></article></template>`,
    'pages/named.vue': `<script>
export const layout = 'plain';
</script>
<script setup>
import '../src/named.css';
</script>
<template><p class="card">Named</p></template>`,
    'pages/docs/intro.vue': `<script setup>
import '../../src/intro.css';
</script>
<template><p class="card">Intro</p></template>`,
    'pages/index.vue': `<script setup>
import { Link } from '@void/vue';
</script>
<template>
  <nav>
    <Link id="to-named" href="/named" :prefetch="false">Named</Link>
    <Link id="to-intro" href="/docs/intro" :prefetch="false">Intro</Link>
    <Link id="hover-named" href="/named" prefetch="hover">Named</Link>
    <Link id="hover-intro" href="/docs/intro" prefetch="hover">Intro</Link>
  </nav>
</template>`,
  },
});
