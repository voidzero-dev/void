import solid from '@solidjs/vite-plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin(), solid({ start: true, ssr: true, serverFunctions: true, env: false })],
});
