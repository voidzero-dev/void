import { definePagesAsyncContextContract } from '../../../../test/pages-async-context-contract.ts';

definePagesAsyncContextContract({
  playground: 'playground/vue-pages',
  plugin: { name: 'voidVue', module: '@void/vue/plugin' },
  pages: {
    'pages/locale.vue': `<script setup lang="ts">
import { scope } from '../src/locale.ts';
import type { Props } from './locale.server.ts';

defineProps<Props>();
const shell = scope();
</script>

<template>
  <main>
    <p>{{ loaded }}</p>
    <p>shell={{ shell }}</p>
    <p v-if="later.loading">waiting</p>
    <p v-else>{{ later.value }}</p>
  </main>
</template>
`,
    // Vue's server renderer waits for the async setup before it sends the page.
    'src/Suspended.vue': `<script setup lang="ts">
import { scope, tick } from './locale.ts';

await tick(50);
const suspended = scope();
</script>

<template>
  <p>suspended={{ suspended }}</p>
</template>
`,
    'pages/suspended.vue': `<script setup lang="ts">
import Suspended from '../src/Suspended.vue';
import { scope } from '../src/locale.ts';

const shell = scope();
</script>

<template>
  <main>
    <p>shell={{ shell }}</p>
    <Suspense>
      <Suspended />
      <template #fallback><p>waiting</p></template>
    </Suspense>
  </main>
</template>
`,
  },
  suspended: { streamed: false },
});
