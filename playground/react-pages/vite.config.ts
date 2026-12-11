import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidReact({ prefetch: { context: './src/prefetch-context.ts' } })],
  // stabilize dev server start for tests
  optimizeDeps: { include: ['valibot', 'react-dom', 'react/jsx-dev-runtime'] },
});
