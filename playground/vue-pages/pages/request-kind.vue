<script setup lang="ts">
import { Link } from '@void/vue';
import type { Props } from './request-kind.server.ts';

defineProps<Props>();
</script>

<template>
  <div>
    <h1>Request Kind</h1>
    <p data-testid="request-kind">{{ kind }}</p>
    <Link href="/request-kind?navigation" prefetch data-testid="navigation-link">
      Client navigation
    </Link>
    <Link href="/request-kind?prefetch" prefetch data-testid="prefetch-link">
      Client navigation that checks for a prefetch
    </Link>
  </div>
</template>
