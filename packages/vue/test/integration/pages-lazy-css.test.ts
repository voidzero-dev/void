import { definePagesLazyCssContract } from '../../../../test/pages-lazy-css-contract.ts';

definePagesLazyCssContract({
  playground: 'playground/vue-pages',
  plugin: { name: 'voidVue', module: '@void/vue/plugin' },
  pages: {
    'pages/index.vue': `<template>
  <main>index</main>
</template>
`,
    'pages/lazy.vue': `<script setup lang="ts">
import { defineAsyncComponent } from 'vue';

const components = {
  lazy: defineAsyncComponent(() => import('../src/Lazy.vue')),
  unused: defineAsyncComponent(() => import('../src/Unused.vue')),
};
</script>

<template>
  <main>
    <component :is="components.lazy" />
  </main>
</template>
`,
    'src/Lazy.vue': `<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import './lazy.css';

const Nested = defineAsyncComponent(() => import('./Nested.vue'));
</script>

<template>
  <section class="lazy-marker">
    <p>lazy content</p>
    <Nested />
  </section>
</template>
`,
    'src/Nested.vue': `<script setup lang="ts">
import './nested.css';
</script>

<template>
  <p class="nested-marker">nested content</p>
</template>
`,
    'src/Unused.vue': `<script setup lang="ts">
import './unused.css';
</script>

<template>
  <p class="unused-marker">unused content</p>
</template>
`,
  },
  rendersLazy: true,
  nested: true,
});
