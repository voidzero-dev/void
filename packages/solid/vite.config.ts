import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: [
      'src/runtime/PageErrorBoundary.ts',
      'src/plugin.ts',
      'src/runtime/index.ts',
      'src/runtime/context.ts',
      'src/runtime/lazy-render.ts',
      'src/runtime/pages-client.ts',
      'src/runtime/pages-server.ts',
    ],
    format: 'esm',
    dts: true,
    clean: true,
    deps: {
      resolveDepSubpath: true,
      neverBundle: [
        'solid-js',
        'solid-js/web',
        'solid-js/store',
        'vite',
        'void',
        'void/*',
        'vite-plugin-solid',
      ],
    },
  },
});
