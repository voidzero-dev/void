import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: { index: 'src/index.ts', api: 'src/api/index.ts', flags: 'src/flags.ts' },
    format: 'esm',
    dts: true,
    clean: true,
  },
});
