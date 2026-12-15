import { isCSSRequest } from 'vite';
import type { Rolldown } from 'vite';

/**
 * The client build's entries and what the other entries load, recorded when the build ends
 * so the chunk groups can read it while Rolldown writes the output.
 */
export type ClientEntryGraph = {
  /** Every entry module of the client build. */
  entries: Set<string>;
  /** Modules that an entry outside the Pages client, such as the islands runtime, imports statically. */
  otherEntriesLoad: Set<string>;
};

type ModuleGraphContext = {
  getModuleIds(): IterableIterator<string>;
  getModuleInfo(id: string): { isEntry: boolean; importedIds: ReadonlyArray<string> } | null;
};

/**
 * Records `graph` from the finished client build. `pagesEntries` are the entries of the Pages
 * client: its entry module and, when the build adds one, the root layout entry.
 */
export function recordClientEntryGraph(
  context: ModuleGraphContext,
  pagesEntries: ReadonlySet<string>,
  graph: ClientEntryGraph,
): void {
  graph.entries.clear();
  graph.otherEntriesLoad.clear();
  for (const id of context.getModuleIds()) {
    if (context.getModuleInfo(id)?.isEntry) {
      graph.entries.add(id);
    }
  }
  const pending = [...graph.entries].filter((id) => !pagesEntries.has(id));
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (!graph.otherEntriesLoad.has(id)) {
      graph.otherEntriesLoad.add(id);
      pending.push(...(context.getModuleInfo(id)?.importedIds ?? []));
    }
  }
}

/** Whether the app chose how its client output splits, so Void adds no groups. */
export function appSetsCodeSplitting(output: Rolldown.OutputOptions): boolean {
  return (
    output.codeSplitting !== undefined ||
    output.advancedChunks !== undefined ||
    output.manualChunks !== undefined
  );
}

const NODE_MODULES = /[\\/]node_modules[\\/]/;
/** CSS that Vite imports as a string or URL, which adds no stylesheet to the page. */
const CSS_AS_VALUE = /[?&](?:inline|url|raw)\b/;

/**
 * Default chunk groups for the Pages client build. Rolldown's default splitting makes one chunk
 * per combination of pages that share a module, so an app's shell (the entry and the root
 * layout's imports) arrives as hundreds of small files the first page must all preload. These
 * groups put what the first page loads (`$initial`) in a few files; pages and later `import()`s
 * keep Rolldown's splitting.
 *
 * Entries stay out of every group. The Pages client entry awaits its first page at the top level,
 * and the page's chunk imports the shell, so an entry inside the shell would wait on itself and
 * the page would never hydrate.
 */
export function firstLoadChunkGroups(graph: ClientEntryGraph): Rolldown.CodeSplittingOptions {
  return {
    groups: [
      // Every stylesheet the first page loads, in one file. A page links its stylesheets one file
      // after another, so styles split across files keep their order only in one direction: a
      // package's styles could override the layout's, or a reset could override a package's.
      // One file keeps them in the order their imports run, as in dev. The highest priority claims
      // them before another group pulls them in with the module that imports them.
      {
        name: 'styles',
        tags: ['$initial'],
        test: (id) => isCSSRequest(id) && !CSS_AS_VALUE.test(id),
        priority: 4,
      },
      // What the islands runtime also loads. Rolldown pulls a grouped module's dependencies into
      // its group, so without this the shell would take them and island pages would load it. The
      // highest priority claims these modules before vendor and shell can.
      {
        name: 'common',
        tags: ['$initial'],
        test: (id) => graph.otherEntriesLoad.has(id) && !graph.entries.has(id),
        priority: 3,
      },
      // Packages change when dependencies do, not on every deploy, so returning visitors keep
      // this file cached.
      {
        name: 'vendor',
        tags: ['$initial'],
        test: (id) => NODE_MODULES.test(id),
        priority: 2,
      },
      // The app's own modules that the entry and the root layout import.
      {
        name: 'shell',
        tags: ['$initial'],
        test: (id) => !graph.entries.has(id),
        priority: 1,
      },
    ],
  };
}
