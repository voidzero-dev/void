import { join } from 'node:path';
import { definePagesDeployRecoveryTests } from '../../../../test/pages-deploy-recovery.ts';

definePagesDeployRecoveryTests({
  packageDir: join(import.meta.dirname, '../..'),
  pluginName: 'voidVue',
  page: {
    extension: 'vue',
    source: `<script setup>
import { ref } from 'vue';
import { Link } from '@void/vue';
const count = ref(0);
</script>
<template><button @click="count++">RELEASE {{ count }}</button>
<Link href="/">Home</Link> <Link href="/other">Other</Link>
<form method="post"><input name="note" /><button>Order</button></form></template>`,
  },
  island: {
    component: `<script setup>
import { ref } from 'vue';
const count = ref(0);
</script>
<template><button @click="count++">RELEASE {{ count }}</button></template>`,
    page: `<script setup>
import Counter from '../src/Counter.vue' with { island: 'load' };
</script>
<template><Counter /></template>`,
  },
});
