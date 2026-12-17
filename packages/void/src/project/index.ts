import { normalizePath } from 'vite';
import type { ViteDevServer } from 'vite';
import {
  forgetWatchedSourceAnalyses,
  invalidateSourceAnalysis,
} from '../shared/source-analysis-cache.ts';
import { invalidateProjectPages } from './pages.ts';
import { applySourceTreeEvent, watchSourceTree } from './source-tree.ts';

/** A file a dev server's watcher saw added, changed or removed, with a normalized path. */
export type ProjectChange = { event: 'add' | 'change' | 'unlink'; path: string };

type ProjectChangeListener = (change: ProjectChange) => void | Promise<void>;

type ProjectWatch = { listeners: Set<ProjectChangeListener> };

const watches = new WeakMap<ViteDevServer['watcher'], ProjectWatch>();

function attach(server: ViteDevServer): ProjectWatch {
  const watch: ProjectWatch = { listeners: new Set() };
  const { watcher, config } = server;
  // Without watching, Vite's watcher never emits, so directory reads must stay live.
  const releaseTree = config.server.watch === null ? () => {} : watchSourceTree(config.root);
  // No watcher saw what changed before this one started or after it stops.
  const forget = () => {
    forgetWatchedSourceAnalyses(config.root);
    invalidateProjectPages(normalizePath(config.root));
  };
  forget();
  const notify = (change: ProjectChange) => {
    for (const listener of watch.listeners) {
      try {
        listener(change)?.catch((error: unknown) => logListenerError(server, error));
      } catch (error) {
        logListenerError(server, error);
      }
    }
  };
  // The project's caches are updated before any listener runs, so each one reads current files.
  for (const event of ['add', 'change', 'unlink'] as const) {
    watcher.on(event, (file: string) => {
      const path = normalizePath(file);
      if (event !== 'change') {
        applySourceTreeEvent(event, path);
      }
      invalidateSourceAnalysis(path);
      invalidateProjectPages(path);
      notify({ event, path });
    });
  }
  for (const event of ['addDir', 'unlinkDir'] as const) {
    watcher.on(event, (dir: string) => {
      const path = normalizePath(dir);
      applySourceTreeEvent(event, path);
      invalidateProjectPages(path);
    });
  }
  // The server closes its watcher on close and on restart; reads go back to the file system.
  const close = watcher.close.bind(watcher);
  watcher.close = () => {
    releaseTree();
    forget();
    return close();
  };
  return watch;
}

function logListenerError(server: ViteDevServer, error: unknown): void {
  server.config.logger.error(error instanceof Error ? error.message : String(error), {
    error: error instanceof Error ? error : undefined,
    timestamp: true,
  });
}

/**
 * Run `listener` for each file the dev server's watcher adds, changes or removes. Every Void
 * plugin and adapter on one server shares a single watcher subscription, which first updates the
 * project's directory listings, file analyses and page scans, then calls listeners in the order
 * they were added. Returns a function that removes the listener.
 */
export function onProjectChange(
  server: ViteDevServer,
  listener: ProjectChangeListener,
): () => void {
  let watch = watches.get(server.watcher);
  if (!watch) {
    watch = attach(server);
    watches.set(server.watcher, watch);
  }
  const listeners = watch.listeners;
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
