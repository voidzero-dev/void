import { defineConfig } from 'void/config';

export default defineConfig({
  target: 'workerd',
  worker: {
    compatibility_date: '2026-03-24',
  },
});
