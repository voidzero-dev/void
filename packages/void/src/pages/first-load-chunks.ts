import { isCSSRequest } from 'vite';
import type { Rolldown } from 'vite';

const NODE_MODULES = /[\\/]node_modules[\\/]/;
/** CSS that Vite imports as a string or URL, which adds no stylesheet to the page. */
const CSS_AS_VALUE = /[?&](?:inline|url|raw)\b/;

function isStylesheet(id: string): boolean {
  return isCSSRequest(id) && !CSS_AS_VALUE.test(id);
}

/** The entries of the Pages client. */
export type PagesClientEntries = {
  /** The client entry module, which every hydrated page loads. */
  client: string;
  /** The root layout, when the build adds it as an entry. */
  rootLayout?: string | undefined;
  /**
   * Set when some pages leave the root layout out: the modules the client entry imports lazily
   * that only ever load with the root layout.
   */
  insideRootLayout?: ReadonlySet<string> | undefined;
};

/**
 * The client build's entries and what they load, recorded when the build ends so the chunk
 * groups can read it while Rolldown writes the output.
 */
export type ClientEntryGraph = {
  /** Every entry module of the client build. */
  entries: Set<string>;
  /** Static dependencies of the Pages client and root layout, in the order they run. */
  pagesLoad: Set<string>;
  /** Static dependencies of other entries, such as the islands runtime. */
  otherEntriesLoad: Set<string>;
  /** Modules reached by dynamic imports from those entries. */
  otherEntriesLazy: Set<string>;
  /**
   * When some pages leave the root layout out, what the layout loads that not every page does,
   * with the suffix of the group each module goes in: `-shared` when a page outside the layout
   * loads the module too, now or later, `-layout` when none does. Also has the stylesheets that
   * pages share and the layout doesn't load, as `-pages`. Otherwise empty.
   */
  layoutGroups: Map<string, string>;
  /**
   * The stylesheets of the root layout, and of everything else the browser imports, in the order
   * they apply. Without the layout's, for what loads after it. Recorded with `layoutGroups`.
   */
  styleOrders: Map<string, Array<string>>;
};

type ModuleGraphContext = {
  getModuleIds(): IterableIterator<string>;
  getModuleInfo(id: string): {
    isEntry: boolean;
    importers: ReadonlyArray<string>;
    importedIds: ReadonlyArray<string>;
    dynamicallyImportedIds: ReadonlyArray<string>;
  } | null;
};

/**
 * Adds the static dependencies of `roots` to `seen`, each after what it imports, so `seen` lists
 * modules in the order they run. Collects their dynamic imports in `dynamic`.
 */
function visitStaticImports(
  context: ModuleGraphContext,
  roots: ReadonlyArray<string>,
  seen: Set<string>,
  dynamic?: Array<string>,
): void {
  const entered = new Set(seen);
  const stack = roots.map((id) => ({ id, imported: false })).reverse();
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { id, imported } = next;
    if (imported) {
      seen.add(id);
      continue;
    }
    if (entered.has(id)) {
      continue;
    }
    entered.add(id);
    stack.push({ id, imported: true });
    const info = context.getModuleInfo(id);
    if (info) {
      stack.push(...info.importedIds.map((dep) => ({ id: dep, imported: false })).reverse());
      dynamic?.push(...info.dynamicallyImportedIds);
    }
  }
}

/** Records `graph` from the finished client build. */
export function recordClientEntryGraph(
  context: ModuleGraphContext,
  pages: PagesClientEntries,
  graph: ClientEntryGraph,
): void {
  graph.entries.clear();
  graph.pagesLoad.clear();
  graph.otherEntriesLoad.clear();
  graph.otherEntriesLazy.clear();
  graph.layoutGroups.clear();
  graph.styleOrders.clear();
  for (const id of context.getModuleIds()) {
    if (context.getModuleInfo(id)?.isEntry) {
      graph.entries.add(id);
    }
  }
  const lazy: Array<string> = [];
  const pagesLazy: Array<string> = [];
  visitStaticImports(context, [pages.client], graph.pagesLoad, pagesLazy);
  const everyPageLoads = new Set(graph.pagesLoad);
  if (pages.rootLayout) {
    visitStaticImports(context, [pages.rootLayout], graph.pagesLoad, pagesLazy);
  }
  const otherEntries = [...graph.entries].filter(
    (id) => id !== pages.client && id !== pages.rootLayout,
  );
  visitStaticImports(context, otherEntries, graph.otherEntriesLoad, lazy);
  // A component loaded on visibility can share dependencies with the shell. Keep those
  // separate from both the layout's CSS and the code every island downloads immediately.
  // The walk adds the dynamic imports it finds to `lazy`, so it covers those too.
  for (const id of lazy) {
    visitStaticImports(context, [id], graph.otherEntriesLazy, lazy);
  }
  if (pages.rootLayout && pages.insideRootLayout) {
    graph.styleOrders.set(pages.rootLayout, [...graph.pagesLoad].filter(isStylesheet));
    const outside = (context.getModuleInfo(pages.client)?.dynamicallyImportedIds ?? []).filter(
      (id) => !pages.insideRootLayout?.has(id),
    );
    recordLayoutGroups(context, outside, otherEntries, pagesLazy, everyPageLoads, graph);
  }
}

/**
 * Splits what the root layout loads for an app where some pages leave the layout out. The pages
 * inside still load all of it in a few files. The rest load only the `-shared` files that hold
 * something they import, so the layout's own code and styles stay off them.
 *
 * This follows the import graph, not what tree shaking keeps. A page that imports one component
 * through a package's index counts as loading the whole package, as it does in dev, so it can
 * download the components of that package that the layout uses.
 */
function recordLayoutGroups(
  context: ModuleGraphContext,
  outside: ReadonlyArray<string>,
  otherEntries: ReadonlyArray<string>,
  inside: ReadonlyArray<string>,
  everyPageLoads: ReadonlySet<string>,
  graph: ClientEntryGraph,
): void {
  const layoutLoads = [...graph.pagesLoad].filter((id) => !everyPageLoads.has(id));
  // What else loads each module. The browser imports pages outside the layout, their layouts and
  // error pages one by one, and what those import lazily when they ask for it. Each import counts
  // on its own, so a page doesn't load the styles of what it only opens later.
  const loadedBy = new Map(layoutLoads.map((id): [string, Array<number>] => [id, []]));
  let loader = 0;
  const recordImports = (roots: Array<string>, isAfterLayout: boolean) => {
    for (const root of roots) {
      if (graph.styleOrders.has(root)) {
        continue;
      }
      const visited = new Set<string>();
      visitStaticImports(context, [root], visited, roots);
      const loads = [...visited].filter((id) => !isAfterLayout || !graph.pagesLoad.has(id));
      const styles = loads.filter(isStylesheet);
      for (const id of styles) {
        loadedBy.set(id, loadedBy.get(id) ?? []);
      }
      for (const id of loads) {
        loadedBy.get(id)?.push(loader);
      }
      graph.styleOrders.set(root, styles);
      loader++;
    }
  };
  recordImports([...outside], false);
  // The islands runtime and an app's own entries load without the layout too, each on its own.
  recordImports([...otherEntries], false);
  // Pages inside, and what they and the layout open later, share stylesheets with pages outside.
  recordImports([...inside], true);
  const loadersOf = (id: string) => loadedBy.get(id) ?? [];

  // A script brings along the stylesheets it imports. Those scripts only share a file with
  // scripts that the same imports load, so no page gets a stylesheet it doesn't import. The rest
  // go in one file, or two with those no page needs right away: keeping each combination of pages
  // apart would bring back the many small files. So a page can download a script early that it only
  // opens later, when another page needs it right away. It doesn't run until something imports it.
  const bringsStyles = new Set<string>();
  const importers = layoutLoads.filter((id) => isStylesheet(id) && loadersOf(id).length > 0);
  for (const id of importers) {
    if (!bringsStyles.has(id)) {
      bringsStyles.add(id);
      importers.push(...(context.getModuleInfo(id)?.importers ?? []));
    }
  }
  // Rolldown pulls a module's dependencies into its group and fills groups by name, so the names
  // sort what more imports load first: a module's dependencies load wherever it does.
  const loaderSets = new Set(
    layoutLoads
      .filter((id) => bringsStyles.has(id))
      .sort((a, b) => loadersOf(b).length - loadersOf(a).length)
      .map((id) => String(loadersOf(id))),
  );
  const loaderSetNumbers = new Map(
    [...loaderSets].map((set, index) => [set, String(index + 1).padStart(3, '0')]),
  );

  // Stylesheets apply in the order their files load. A file only holds stylesheets that follow one
  // another wherever either of them loads, so everything that loads the file keeps its own order.
  const followers = [...graph.styleOrders.values()].map(
    (styles) => new Map(styles.map((id, index) => [id, styles[index + 1]])),
  );
  let styleFile = 0;
  let previous = '';
  for (const [id, loaders] of loadedBy) {
    const isLayouts = graph.pagesLoad.has(id);
    const isShared = loaders.length > 0;
    if (isStylesheet(id)) {
      // One that a single import loads is in that import's own file.
      if (!isLayouts && loaders.length === 1) {
        continue;
      }
      const joinsPrevious = followers.every(
        (next) => next.get(previous) === id || !(next.has(previous) || next.has(id)),
      );
      if (!joinsPrevious) {
        styleFile++;
      }
      previous = id;
      const suffix = isLayouts ? (isShared ? '-shared' : '-layout') : '-pages';
      graph.layoutGroups.set(id, `${suffix}-${styleFile}`);
    } else if (!isShared) {
      graph.layoutGroups.set(id, '-layout');
    } else if (bringsStyles.has(id)) {
      graph.layoutGroups.set(id, `-shared-styled-${loaderSetNumbers.get(String(loaders))}`);
    } else {
      const isNeededNow = loaders.some((index) => index < outside.length);
      graph.layoutGroups.set(id, isNeededNow ? '-shared' : '-shared-lazy');
    }
  }
}

/**
 * Lists the files that hold stylesheets first among the imports of the root layout and everything
 * else the browser imports, in the order they apply. The page's HTML and Vite's preload both
 * link stylesheets in the order they meet them on a walk of these imports, and a script file can
 * bring in a later one early.
 */
export function orderStyles(bundle: Rolldown.OutputBundle, graph: ClientEntryGraph): void {
  const chunks = Object.values(bundle).filter((output) => output.type === 'chunk');
  const fileOf = new Map(
    chunks.flatMap((chunk) =>
      chunk.moduleIds.filter(isStylesheet).map((id): [string, string] => [id, chunk.fileName]),
    ),
  );
  for (const chunk of chunks) {
    const styles = chunk.facadeModuleId && graph.styleOrders.get(chunk.facadeModuleId);
    if (!styles) {
      continue;
    }
    // The recorded order follows the import graph. Only list what the build kept and loads with
    // this chunk, not a stylesheet that tree shaking dropped or a lazy component brings later.
    const loads = new Set(chunk.imports);
    for (const file of loads) {
      const output = bundle[file];
      if (output?.type === 'chunk') {
        for (const imported of output.imports) {
          loads.add(imported);
        }
      }
    }
    const files = styles.flatMap((id) => fileOf.get(id) ?? []).filter((file) => loads.has(file));
    chunk.imports = [...new Set([...files, ...chunk.imports])];
  }
}

/**
 * The `codeSplitting` options that work alongside Void's groups. They copy small chunks that are in
 * no group. The other options are defaults for every group, so they would change Void's.
 */
const INLINE_CHUNKS_OPTIONS = new Set(['inlineChunks', 'experimentalInlineCommonChunks']);

/** Whether the app chose how its client output splits, so Void adds no groups. */
export function appSetsCodeSplitting(output: Rolldown.OutputOptions): boolean {
  const { codeSplitting } = output;
  const setsSplitting =
    typeof codeSplitting === 'object'
      ? Object.entries(codeSplitting).some(
          ([name, value]) => value !== undefined && !INLINE_CHUNKS_OPTIONS.has(name),
        )
      : codeSplitting !== undefined;
  return setsSplitting || output.advancedChunks !== undefined || output.manualChunks !== undefined;
}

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
  const suffix = (id: string) => graph.layoutGroups.get(id) ?? '';
  const isEntry = (id: string) => graph.entries.has(id);
  // Rolldown pulls a grouped module's dependencies into its group, so what more pages load is
  // claimed first. `-shared` and `-layout` stay empty unless a page leaves the root layout out.
  const audiences = ['', '-shared', '-layout'];
  const groups = audiences.flatMap((audience, index) => {
    const group = (
      groupName: string,
      test: (id: string) => boolean,
      priority: number,
      name = (_id: string) => groupName,
    ): Rolldown.CodeSplittingGroup => ({
      // `name` is a function, so Rolldown needs `debugName` to label this group in its timing report.
      debugName: groupName + audience,
      name: (id) => name(id) + suffix(id),
      tags: ['$initial'],
      test: (id) =>
        test(id) && (audience === '' ? suffix(id) === '' : suffix(id).startsWith(audience)),
      priority: priority + 5 * (audiences.length - 1 - index),
    });
    return [
      // Preserve import order within each set of consumers. Merging unrelated styles would
      // apply the root layout's rules to an island that opted out, or island rules to Pages.
      group('styles', isStylesheet, 5, (id) => {
        if (!graph.otherEntriesLoad.has(id)) {
          return 'styles';
        }
        return graph.pagesLoad.has(id) ? 'styles-common' : 'styles-other';
      }),
      // What the islands runtime also loads. Without this the shell would take these modules
      // and island pages would load it. Claim them before vendor and shell can.
      group('common', (id) => !isEntry(id) && graph.otherEntriesLoad.has(id), 4),
      group('shared-lazy', (id) => !isEntry(id) && graph.otherEntriesLazy.has(id), 3),
      // Packages change when dependencies do, not on every deploy, so returning visitors keep
      // this file cached.
      group('vendor', (id) => NODE_MODULES.test(id), 2),
      // The app's own modules that the entry and the root layout import.
      group('shell', (id) => !isEntry(id), 1),
    ];
  });
  // Stylesheets that pages share and the layout doesn't load. No entry loads them, so they aren't
  // `$initial`.
  groups.push({
    debugName: 'styles-pages',
    name: (id) => 'styles' + suffix(id),
    test: (id) => suffix(id).startsWith('-pages'),
  });
  return { groups };
}
