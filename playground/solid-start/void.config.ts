import { defineConfig } from 'void/config';

export default defineConfig({
  inference: { framework: 'solid-start' },
  worker: {
    compatibility_date: '2026-02-24',
  },
});
