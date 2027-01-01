import { describe, expect, it } from 'vite-plus/test';
import {
  appSetsCodeSplitting,
  firstLoadChunkGroups,
  recordClientEntryGraph,
} from '../../src/pages/first-load-chunks.ts';
import type { ClientEntryGraph, PagesClientEntries } from '../../src/pages/first-load-chunks.ts';

describe('appSetsCodeSplitting', () => {
  it.each([
    [{}, false],
    [{ codeSplitting: true }, true],
    [{ codeSplitting: false }, true],
    [{ codeSplitting: { groups: [] } }, true],
    [{ codeSplitting: { inlineChunks: { maxSize: 1024 } } }, false],
    [{ codeSplitting: { experimentalInlineCommonChunks: { maxSize: 1024 } } }, false],
    [{ codeSplitting: { inlineChunks: { maxSize: 1024 }, minSize: undefined } }, false],
    [{ codeSplitting: {} }, false],
    [{ codeSplitting: { inlineChunks: { maxSize: 1024 }, groups: [] } }, true],
    // Rolldown applies this to every group that doesn't set its own.
    [{ codeSplitting: { inlineChunks: { maxSize: 1024 }, maxSize: 1024 } }, true],
    [{ advancedChunks: { groups: [] } }, true],
    [{ manualChunks: () => undefined }, true],
  ])('%j → %s', (output, expected) => {
    expect(appSetsCodeSplitting(output)).toBe(expected);
  });
});

type TestModule = {
  isEntry?: boolean;
  importedIds: Array<string>;
  dynamicallyImportedIds?: Array<string>;
};

function recordGraph(
  modules: Record<string, TestModule>,
  pages: PagesClientEntries,
): ClientEntryGraph {
  const graph: ClientEntryGraph = {
    entries: new Set(),
    pagesLoad: new Set(),
    otherEntriesLoad: new Set(),
    otherEntriesLazy: new Set(),
    layoutGroups: new Map(),
    styleOrders: new Map(),
  };
  recordClientEntryGraph(
    {
      getModuleIds: () => Object.keys(modules).values(),
      // A module that isn't listed, such as a stylesheet, imports nothing.
      getModuleInfo: (id) => ({
        isEntry: Boolean(modules[id]?.isEntry),
        importers: Object.keys(modules).filter((other) => modules[other].importedIds.includes(id)),
        importedIds: modules[id]?.importedIds ?? [],
        dynamicallyImportedIds: modules[id]?.dynamicallyImportedIds ?? [],
      }),
    },
    pages,
    graph,
  );
  return graph;
}

/** The name of the group that takes a module. */
function groupNames(graph: ClientEntryGraph) {
  const groups = firstLoadChunkGroups(graph).groups!;
  return (id: string) => {
    const name = groups
      .filter((group) => typeof group.test === 'function' && group.test(id))
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0]?.name;
    return typeof name === 'function' ? name(id, { getModuleInfo: () => null }) : name;
  };
}

describe('firstLoadChunkGroups', () => {
  const PAGES = '\0virtual:void-pages-client';
  const ISLANDS = '\0virtual:void-islands-client';
  const LAYOUT = '/app/pages/layout.tsx';
  const modules: Record<string, TestModule> = {
    [PAGES]: { isEntry: true, importedIds: ['/nm/node_modules/react/index.js'] },
    [ISLANDS]: {
      isEntry: true,
      importedIds: ['/nm/node_modules/react-dom/client.js', '/island.css', '/shared.css'],
      dynamicallyImportedIds: ['/app/src/Counter.tsx'],
    },
    '/app/src/Counter.tsx': { importedIds: ['/app/src/state.ts'] },
    // The root layout entry, which belongs to the Pages client like its entry module.
    [LAYOUT]: {
      isEntry: true,
      importedIds: [
        '/app/src/nav.ts',
        '/nm/node_modules/icons/index.js',
        '/shared.css',
        '/app/src/state.ts',
      ],
    },
    '/app/src/nav.ts': { importedIds: [] },
    '/nm/node_modules/react/index.js': { importedIds: [] },
    '/nm/node_modules/react-dom/client.js': { importedIds: ['/nm/node_modules/react/index.js'] },
    '/nm/node_modules/icons/index.js': { importedIds: [] },
  };
  const graph = recordGraph(modules, { client: PAGES, rootLayout: LAYOUT });
  const groupOf = groupNames(graph);

  it('puts what the islands runtime loads in common, other packages in vendor, app modules in shell', () => {
    expect(groupOf('/nm/node_modules/react/index.js')).toBe('common');
    expect(groupOf('/nm/node_modules/icons/index.js')).toBe('vendor');
    expect(groupOf('/app/src/nav.ts')).toBe('shell');
    expect(groupOf('/app/src/state.ts')).toBe('shared-lazy');
  });

  it('keeps shared styles separate from the styles only one entry needs', () => {
    expect(groupOf('/island.css')).toBe('styles-other');
    expect(groupOf('/shared.css')).toBe('styles-common');
    expect(groupOf('/app/src/reset.css')).toBe('styles');
    expect(groupOf('/nm/node_modules/icons/style.css')).toBe('styles');
    expect(groupOf('/app/src/Nav.vue?vue&type=style&index=0&lang.css')).toBe('styles');
    expect(groupOf('/app/src/code.css?inline')).not.toBe('styles');
  });

  it('keeps entries out of every group', () => {
    expect(groupOf(PAGES)).toBeUndefined();
    expect(groupOf(ISLANDS)).toBeUndefined();
    expect(groupOf(LAYOUT)).toBeUndefined();
  });

  it('only groups what the first page loads', () => {
    const groups = firstLoadChunkGroups(graph).groups!;
    // The one group without the tag takes nothing when every page is inside the root layout.
    expect(groups.filter((group) => !group.tags).map((group) => group.debugName)).toEqual([
      'styles-pages',
    ]);
    expect(graph.layoutGroups.size).toBe(0);
  });

  it('labels every group for the bundler timing report', () => {
    for (const group of firstLoadChunkGroups(graph).groups!) {
      expect(group.debugName ?? group.name).toEqual(expect.any(String));
    }
  });
});

describe('firstLoadChunkGroups when pages leave the root layout out', () => {
  const CLIENT = '\0virtual:void-pages-client';
  const LAYOUT = '/app/pages/layout.tsx';
  const groupOf = groupNames(
    recordGraph(
      {
        [CLIENT]: {
          isEntry: true,
          importedIds: ['/nm/node_modules/react/index.js'],
          dynamicallyImportedIds: [
            LAYOUT,
            '/app/pages/index.tsx',
            '/app/pages/login.tsx',
            '/app/pages/help.tsx',
          ],
        },
        [LAYOUT]: {
          isEntry: true,
          importedIds: [
            '/app/src/reset.css',
            '/app/src/Nav.tsx',
            '/app/src/Button.tsx',
            '/app/src/Badge.tsx',
            '/app/src/cn.ts',
            '/app/src/editor.ts',
            '/nm/node_modules/menu/index.js',
            '/app/src/last.css',
          ],
        },
        '/app/src/Nav.tsx': {
          importedIds: ['/app/src/nav.css', '/nm/node_modules/react/index.js'],
        },
        '/app/src/Button.tsx': { importedIds: ['/app/src/button.css', '/app/src/focus.ts'] },
        '/app/src/focus.ts': { importedIds: ['/app/src/focus.css'] },
        '/app/src/Badge.tsx': { importedIds: ['/app/src/badge.css'] },
        '/app/src/cn.ts': { importedIds: [] },
        '/app/src/editor.ts': { importedIds: ['/app/src/cn.ts'] },
        '/nm/node_modules/menu/index.js': { importedIds: [] },
        '/nm/node_modules/react/index.js': { importedIds: [] },
        '/app/pages/index.tsx': {
          importedIds: ['/app/src/Nav.tsx', '/app/src/Badge.tsx', '/app/src/quote.css'],
        },
        '/app/pages/login.tsx': {
          importedIds: [
            '/app/src/Button.tsx',
            '/app/src/cn.ts',
            '/app/src/quote.css',
            '/app/src/note.css',
            '/app/src/login.css',
          ],
        },
        '/app/pages/help.tsx': {
          importedIds: ['/app/src/focus.ts', '/app/src/note.css'],
          dynamicallyImportedIds: ['/app/src/Badge.tsx', '/app/src/editor.ts'],
        },
      },
      {
        client: CLIENT,
        rootLayout: LAYOUT,
        insideRootLayout: new Set([LAYOUT, '/app/pages/index.tsx']),
      },
    ),
  );

  it('keeps what every page loads apart from what only the layout loads', () => {
    expect(groupOf('/nm/node_modules/react/index.js')).toBe('vendor');
    expect(groupOf('/nm/node_modules/menu/index.js')).toBe('vendor-layout');
    expect(groupOf('/app/src/Nav.tsx')).toBe('shell-layout');
    expect(groupOf(LAYOUT)).toBeUndefined();
  });

  it('shares scripts without styles in one file, and scripts with styles by who loads them', () => {
    expect(groupOf('/app/src/cn.ts')).toBe('shell-shared');
    // login and help load focus.ts, which more pages load than Button, so it is claimed first.
    expect(groupOf('/app/src/focus.ts')).toBe('shell-shared-styled-001');
    expect(groupOf('/app/src/Button.tsx')).toBe('shell-shared-styled-002');
    // help loads these two lazily, so they stay out of what it loads right away.
    expect(groupOf('/app/src/editor.ts')).toBe('shell-shared-lazy');
    expect(groupOf('/app/src/Badge.tsx')).toBe('shell-shared-styled-003');
  });

  it('starts a new stylesheet file wherever the pages that load the stylesheets change', () => {
    expect(
      ['reset', 'nav', 'focus', 'button', 'badge', 'last'].map((name) =>
        groupOf(`/app/src/${name}.css`),
      ),
    ).toEqual([
      'styles-layout-1',
      'styles-layout-1',
      'styles-shared-3',
      'styles-shared-2',
      'styles-shared-4',
      'styles-layout-5',
    ]);
  });

  it('groups the stylesheets pages share that the layout does not load', () => {
    // login loads both, index only quote.css and help only note.css.
    expect(groupOf('/app/src/quote.css')).toBe('styles-pages-6');
    expect(groupOf('/app/src/note.css')).toBe('styles-pages-7');
    // Only login loads this one. Just the `$initial` group matches, which skips what no entry loads.
    expect(groupOf('/app/src/login.css')).toBe('styles');
  });
});
