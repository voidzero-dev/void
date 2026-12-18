import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, toSlash } from 'pathslash';
import { isPathInside } from '../path-inside.ts';

/** `unreadable` is neither a file nor a directory: a link whose target is gone, a socket, a pipe. */
type EntryKind = 'file' | 'directory' | 'linked-directory' | 'unreadable';

/** A directory's entries by name, or null when it doesn't exist. */
type DirectoryEntries = Map<string, EntryKind> | null;

/** The directories under one watched root that have been read, kept current from watcher events. */
type WatchedTree = { root: string; directories: Map<string, DirectoryEntries>; watchers: number };

const watchedTrees: Array<WatchedTree> = [];

/** Package installs and Git's store are never project source. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git']);

function readEntries(dir: string): DirectoryEntries {
  let dirents;
  try {
    dirents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const entries = new Map<string, EntryKind>();
  for (const dirent of dirents) {
    if (dirent.isFile()) {
      entries.set(dirent.name, 'file');
    } else if (dirent.isDirectory()) {
      entries.set(dirent.name, 'directory');
    } else {
      const target = dirent.isSymbolicLink()
        ? statSync(join(dir, dirent.name), { throwIfNoEntry: false })
        : undefined;
      entries.set(
        dirent.name,
        target?.isFile() ? 'file' : target?.isDirectory() ? 'linked-directory' : 'unreadable',
      );
    }
  }
  return entries;
}

/** Where a directory link points, or undefined when its target no longer exists. */
function linkTarget(link: string): string | undefined {
  try {
    return realpathSync(link);
  } catch {
    return undefined;
  }
}

function treeFor(path: string): WatchedTree | undefined {
  return watchedTrees.find((tree) => isPathInside(tree.root, path));
}

function entriesOf(dir: string): DirectoryEntries {
  const tree = treeFor(dir);
  if (!tree) {
    return readEntries(dir);
  }
  let entries = tree.directories.get(dir);
  if (entries === undefined) {
    entries = readEntries(dir);
    tree.directories.set(dir, entries);
  }
  return entries;
}

/**
 * Every file under `dir`, relative to it and sorted, following symbolic links and skipping
 * `node_modules` and `.git`. While a dev server watches the directory, each directory is read
 * once and kept current from the watcher's events, so a save lists files without touching the
 * file system. Otherwise every call reads the directories again.
 */
export function listSourceFiles(dir: string): Array<string> {
  const files: Array<string> = [];
  const linked = new Set<string>();
  const visit = (absolute: string, relative: string): void => {
    const entries = entriesOf(absolute);
    if (!entries) {
      return;
    }
    // In name order, so the cycle guard keeps the same path however the entries were learned.
    const names = [...entries.keys()].sort();
    for (const name of names) {
      const kind = entries.get(name);
      const path = relative ? `${relative}/${name}` : name;
      if (kind === 'file') {
        files.push(path);
        continue;
      }
      if (kind === 'unreadable' || SKIPPED_DIRECTORIES.has(name)) {
        continue;
      }
      const child = join(absolute, name);
      if (kind === 'linked-directory') {
        const real = linkTarget(child);
        // A link back to a directory already on the way down would never end. A link whose
        // target was deleted gets no watcher event of its own, so it dangles until it is fixed.
        if (real === undefined || linked.has(real)) {
          continue;
        }
        linked.add(real);
      }
      visit(child, path);
    }
  };
  visit(toSlash(dir), '');
  return files.sort();
}

/**
 * The files directly inside `dir`, sorted by name. An entry that is neither a file nor a
 * directory, such as a link whose target is gone, is left out, as a convention scan wants. With
 * `includeUnreadable`, it is listed too, so a caller that must read every file fails on it.
 */
export function listDirectoryFiles(
  dir: string,
  options?: { includeUnreadable: boolean },
): Array<string> {
  const files: Array<string> = [];
  for (const [name, kind] of entriesOf(toSlash(dir)) ?? []) {
    if (kind === 'file' || (kind === 'unreadable' && options?.includeUnreadable)) {
      files.push(name);
    }
  }
  return files.sort();
}

/** Whether `dir` is a directory (or a link to one). */
export function isSourceDirectory(dir: string): boolean {
  const normalized = toSlash(dir);
  // Unwatched, one stat is cheaper than listing the directory.
  return treeFor(normalized)
    ? entriesOf(normalized) !== null
    : statSync(normalized, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Whether a glob without `dot: true` would skip `path`: one of its segments starts with `.`. */
export function hasDotSegment(path: string): boolean {
  return path.startsWith('.') || path.includes('/.');
}

/** Whether a dev server keeps the tree that holds `path` current. */
export function isWatchedSource(path: string): boolean {
  return treeFor(toSlash(path)) !== undefined;
}

/** Whether `path` is a file (or a link to one), answered from the watched tree when there is one. */
export function isSourceFile(path: string): boolean {
  const normalized = toSlash(path);
  // Unwatched, one stat is cheaper than listing the directory, which a build does per page.
  return treeFor(normalized)
    ? entriesOf(dirname(normalized))?.get(basename(normalized)) === 'file'
    : statSync(normalized, { throwIfNoEntry: false })?.isFile() === true;
}

/** A link to a directory is followed with a guard against cycles, so tell the two apart. */
function directoryKind(dir: string): EntryKind {
  return lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()
    ? 'linked-directory'
    : 'directory';
}

export type SourceTreeEvent = 'add' | 'unlink' | 'addDir' | 'unlinkDir';

/** Apply a watcher event to the directories already read under the watched root. */
export function applySourceTreeEvent(event: SourceTreeEvent, path: string): void {
  const normalized = toSlash(path);
  const tree = treeFor(normalized);
  if (!tree || normalized === tree.root) {
    return;
  }
  const parent = dirname(normalized);
  const name = basename(normalized);
  const entries = tree.directories.get(parent);
  if (event === 'add' || event === 'addDir') {
    if (entries) {
      entries.set(name, event === 'add' ? 'file' : directoryKind(normalized));
    } else {
      // The parent was missing or never read: read it when it is next listed.
      tree.directories.delete(parent);
    }
    tree.directories.delete(normalized);
    return;
  }
  entries?.delete(name);
  if (event === 'unlinkDir') {
    for (const dir of tree.directories.keys()) {
      if (isPathInside(normalized, dir)) {
        tree.directories.delete(dir);
      }
    }
  }
}

/**
 * Serve directory reads under `root` from memory until the returned function is called. The
 * caller forwards every add and unlink event under `root` to `applySourceTreeEvent`.
 */
export function watchSourceTree(root: string): () => void {
  const normalized = toSlash(root);
  let tree = watchedTrees.find((candidate) => candidate.root === normalized);
  if (tree) {
    tree.watchers++;
  } else {
    tree = { root: normalized, directories: new Map(), watchers: 1 };
    watchedTrees.push(tree);
  }
  const watched = tree;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    watched.watchers--;
    if (watched.watchers === 0) {
      watchedTrees.splice(watchedTrees.indexOf(watched), 1);
    }
  };
}
