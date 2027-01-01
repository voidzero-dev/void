import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    // `visit-analytics` is its own entry so the dispatch worker can import the
    // parser without the routing and static-asset runtime. `platform-headers` keeps
    // platform-only header names out of the public root, and `void-header-strip` keeps the
    // edge strip that dispatch and the SDK runtime share out of it too, as is `app-call`.
    entry: [
      'src/index.ts',
      'src/visit-analytics.ts',
      'src/platform-headers.ts',
      'src/void-header-strip.ts',
      'src/app-call.ts',
    ],
    format: 'esm',
    dts: true,
    clean: true,
  },
});
