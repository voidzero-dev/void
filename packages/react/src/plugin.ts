import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { createLazyRenderPlugin, resolvePagesDir } from 'void/pages';
import { islandsPlugin } from './plugin-islands.ts';
import { pagesPlugin } from './plugin-pages.ts';
import type { PrefetchConfig } from './plugin-pages.ts';
import { streamingServerRendererPlugin } from './plugin-ssr-renderer.ts';

export type VoidReactOptions = Readonly<{
  react?: Parameters<typeof react>[0];
  viewTransitions?: boolean | undefined;
  prefetch?: PrefetchConfig | undefined;
  scrollRestoration?: boolean | undefined;
  deployRecovery?: boolean | undefined;
  /**
   * React's `progressiveChunkSize`: once the page passes this many bytes, finished
   * `<Suspense>` boundaries over 500 bytes stream after the shell instead of inline.
   * Defaults to `Infinity`, so only boundaries still waiting on data stream later.
   */
  progressiveChunkSize?: number | undefined;
}>;

export function voidReact(options?: VoidReactOptions): Array<Plugin> {
  const root = process.cwd();
  const pagesDir = resolvePagesDir(root);
  return [
    ...react(options?.react),
    // Spread so adapter options the pages plugin owns reach it without per-option glue.
    pagesPlugin(pagesDir, { ...options, root }),
    ...islandsPlugin(pagesDir, { root }),
    createLazyRenderPlugin({
      name: 'void:react:lazy-render',
      pagesDir,
      source: 'react',
      recordFrom: '@void/react/pages-render',
    }),
    streamingServerRendererPlugin(),
  ];
}
