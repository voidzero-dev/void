import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: ['src/index.ts', 'src/async.ts'],
    format: 'esm',
    dts: true,
    clean: true,
  },
});
