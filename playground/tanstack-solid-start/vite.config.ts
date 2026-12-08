import { tanstackStart } from '@tanstack/solid-start/plugin/vite';
import solid from 'vite-plugin-solid';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [
    // voidPlugin wraps @cloudflare/vite-plugin — must come before tanstackStart
    voidPlugin(),
    tanstackStart(),
    solid({ ssr: true }),
  ],
});
