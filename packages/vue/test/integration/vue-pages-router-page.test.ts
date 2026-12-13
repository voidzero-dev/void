import {
  defineRouterPageContract,
  PROBE_LINKS,
} from '../../../../test/pages-router-page-contract.ts';

const links = Object.entries(PROBE_LINKS)
  .map(([id, href]) => `<Link href="${href}" data-testid="${id}">${id}</Link>`)
  .join('\n    ');

defineRouterPageContract({
  playground: 'playground/vue-pages',
  extension: 'vue',
  probe: `<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { Link, useNavigation, useRouter } from '@void/vue';

const router = useRouter();
const navigation = useNavigation();
const text = computed(() =>
  JSON.stringify({ page: router.page, navigation: navigation.page ?? null, state: navigation.state }),
);
onMounted(() => {
  (window as Window & { __routerProbeReady?: boolean }).__routerProbeReady = true;
});
</script>

<template>
  <div>
    <pre id="router-page">{{ text }}</pre>
    ${links}
    <button data-testid="visit-settings" @click="router.visit('/@jdoe/settings')">settings</button>
  </div>
</template>
`,
  page: (probe) => `<script setup lang="ts">
import RouterProbe from '${probe}.vue';
</script>

<template>
  <RouterProbe />
</template>
`,
});
