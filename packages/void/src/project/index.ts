import { statSync } from 'node:fs';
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

/** Longer than the 50 ms in which Vite's watcher drops a file's further changes. */
const DROPPED_CHANGE_MS = 60;

function fileVersion(file: string): string | undefined {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat && `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

/**
 * Report a change that Vite's watcher dropped. It reports the first of several quick changes and
 * nothing for the last, so a save that empties a file before filling it can leave everyone with
 * the empty file. Call `check` with each file the watcher reports, before anything reads it.
 */
function droppedChanges(watcher: ViteDevServer['watcher']) {
  const checks = new Map<string, NodeJS.Timeout>();
  const check = (file: string): void => {
    const reported = fileVersion(file);
    clearTimeout(checks.get(file));
    const timer = setTimeout(() => {
      checks.delete(file);
      const current = fileVersion(file);
      if (current !== undefined && current !== reported) {
        watcher.emit('change', file);
      }
    }, DROPPED_CHANGE_MS);
    timer.unref();
    checks.set(file, timer);
  };
  const stop = (): void => {
    for (const timer of checks.values()) {
      clearTimeout(timer);
    }
    checks.clear();
  };
  return { check, stop };
}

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
  const dropped = droppedChanges(watcher);
  // Settles once every listener has; the watcher ignores it, but callers driving events can wait.
  const notify = async (change: ProjectChange): Promise<void> => {
    const pending: Array<Promise<void>> = [];
    for (const listener of watch.listeners) {
      try {
        const result = listener(change);
        if (result) {
          pending.push(result.catch((error: unknown) => logListenerError(server, error)));
        }
      } catch (error) {
        logListenerError(server, error);
      }
    }
    await Promise.all(pending);
  };
  // The project's caches are updated before any listener runs, so each one reads current files.
  for (const event of ['add', 'change', 'unlink'] as const) {
    watcher.on(event, (file: string) => {
      if (event !== 'unlink') {
        dropped.check(file);
      }
      const path = normalizePath(file);
      if (event !== 'change') {
        applySourceTreeEvent(event, path);
      }
      invalidateSourceAnalysis(path);
      invalidateProjectPages(path);
      return notify({ event, path });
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
    dropped.stop();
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
