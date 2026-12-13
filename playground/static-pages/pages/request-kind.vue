<script setup lang="ts">
import type { Props } from './request-kind.server.ts';

defineProps<Props>();
</script>

<template>
  <p data-testid="request-kind">{{ kind }}</p>
</template>
