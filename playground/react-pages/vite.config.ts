import { voidReact } from '@void/react/plugin';
import { voidWebMcp } from '@void/webmcp/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidReact(), voidWebMcp()],
  // stabilize dev server start for tests
  optimizeDeps: { include: ['valibot', 'react-dom', 'react/jsx-dev-runtime'] },
});
