import { voidSvelte } from '@void/svelte/plugin';
import { voidWebMcp } from '@void/webmcp/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), voidSvelte(), voidWebMcp()],
  // stabilize dev server start for tests
  optimizeDeps: { include: ['valibot'] },
});
