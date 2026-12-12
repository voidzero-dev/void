<script lang="ts">
import type { PageClientProps } from 'void/routes';
import { clientVisits } from './_helper.ts';

// Client navigations render at once from the URL. `/client-props/loader` runs the loader.
export const clientProps: PageClientProps<'/client-props/[name]'> = ({ params }) =>
  params.name === 'loader'
    ? undefined
    : { name: params.name, source: 'client', visits: Promise.resolve(clientVisits) };
</script>

<script setup lang="ts">
import { Link, useHead, useRouter } from '@void/vue';
import type { Props } from './[name].server.ts';

const props = defineProps<Props>();
const router = useRouter();
useHead(() => ({ title: `Profile ${props.name}` }));
</script>

<template>
  <div>
    <h1>Profile {{ name }}</h1>
    <p data-testid="client-props-source">{{ source }}</p>
    <p v-if="visits.loading">Loading visits</p>
    <p v-else data-testid="client-props-visits">Visits: {{ visits.value }}</p>
    <Link href="/client-props/bob">Bob</Link>
    <button type="button" @click="router.refresh()">Refresh</button>
  </div>
</template>
