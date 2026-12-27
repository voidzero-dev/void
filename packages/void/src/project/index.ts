import { readFileSync, statSync } from 'node:fs';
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

/** Vite's watcher drops changes to a file for 50 ms after it emits one. */
const DROPPED_CHANGE_MS = 60;

/** Larger files are compared by size only, so a database in the project isn't read on every write. */
const COMPARED_FILE_BYTES = 1024 * 1024;

/** Never open special files such as named pipes, where a read can block indefinitely. */
function readFileVersion(file: string) {
  try {
    const stats = statSync(file);
    if (!stats.isFile()) {
      return undefined;
    }
    const contents = stats.size > COMPARED_FILE_BYTES ? '' : readFileSync(file, 'latin1');
    return { stats, version: `${stats.size}:${contents}` };
  } catch {
    return undefined;
  }
}

/**
 * Emits another change when a file's contents differ 60 ms after the watcher emitted one. A write
 * that truncates the file first can emit a change for the empty file and none for the final
 * contents. Contents are compared because a plugin can rewrite the file it was notified about, and
 * comparing the modification time would emit a change for each rewrite.
 */
function droppedChanges(watcher: ViteDevServer['watcher']) {
  const checks = new Map<string, NodeJS.Timeout>();
  const check = (file: string): void => {
    // FSEvents emits a change for the end of a write, more than 50 ms after the first one.
    if (watcher.options.useFsEvents) {
      return;
    }
    const reported = readFileVersion(file)?.version;
    clearTimeout(checks.get(file));
    const timer = setTimeout(() => {
      checks.delete(file);
      const current = readFileVersion(file);
      if (current && current.version !== reported) {
        // The watcher emits both events for every change.
        watcher.emit('change', file, current.stats);
        watcher.emit('all', 'change', file, current.stats);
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
