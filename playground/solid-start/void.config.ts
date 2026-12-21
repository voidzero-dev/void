import { defineConfig } from 'void/config';

export default defineConfig({
  // Solid's start mode has no package of its own, so the app names it.
  inference: { framework: 'solid-start' },
  worker: {
    compatibility_date: '2026-02-24',
  },
});
