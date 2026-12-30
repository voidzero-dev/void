import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: ['src/index.ts', 'src/core.ts', 'src/runtime.ts'],
    format: 'esm',
    dts: true,
    clean: true,
  },
});
