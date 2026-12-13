import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

// Stands in for a data integration that provides its client to page prefetches.
const playgroundData = {
  name: 'playground-data',
  api: { voidPrefetchContext: './src/data-context.ts' },
};

export default defineConfig({
  plugins: [
    voidPlugin(),
    voidReact({ prefetch: { context: './src/prefetch-context.ts' } }),
    playgroundData,
  ],
  // stabilize dev server start for tests
  optimizeDeps: { include: ['valibot', 'react-dom', 'react/jsx-dev-runtime'] },
});
