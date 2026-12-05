import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: [
      'src/index.ts',
      'src/plugin.ts',
      'src/client.ts',
      'src/react.ts',
      'src/vue.ts',
      'src/svelte.ts',
      'src/solid.ts',
    ],
    format: 'esm',
    dts: true,
    clean: true,
    deps: { neverBundle: ['vite', 'void', 'react', 'vue', 'svelte', 'solid-js'] },
  },
});
