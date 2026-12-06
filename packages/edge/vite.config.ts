import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    // `visit-analytics` is its own entry so the dispatch worker can import the
    // parser without the routing and static-asset runtime.
    entry: ['src/index.ts', 'src/visit-analytics.ts'],
    format: 'esm',
    dts: true,
    clean: true,
  },
});
