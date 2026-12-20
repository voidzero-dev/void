import { describe, expect, it } from 'vite-plus/test';
import {
  appSetsCodeSplitting,
  firstLoadChunkGroups,
  recordClientEntryGraph,
} from '../../src/pages/first-load-chunks.ts';
import type { ClientEntryGraph } from '../../src/pages/first-load-chunks.ts';

describe('appSetsCodeSplitting', () => {
  it.each([
    [{}, false],
    [{ codeSplitting: true }, true],
    [{ codeSplitting: false }, true],
    [{ codeSplitting: { groups: [] } }, true],
    [{ advancedChunks: { groups: [] } }, true],
    [{ manualChunks: () => undefined }, true],
  ])('%j → %s', (output, expected) => {
    expect(appSetsCodeSplitting(output)).toBe(expected);
  });
});

describe('firstLoadChunkGroups', () => {
  const PAGES = '\0virtual:void-pages-client';
  const ISLANDS = '\0virtual:void-islands-client';
  const LAYOUT = '/app/pages/layout.tsx';
  const modules: Record<
    string,
    { isEntry?: boolean; importedIds: Array<string>; dynamicallyImportedIds?: Array<string> }
  > = {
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
  const graph: ClientEntryGraph = {
    entries: new Set(),
    pagesLoad: new Set(),
    otherEntriesLoad: new Set(),
    otherEntriesLazy: new Set(),
  };
  recordClientEntryGraph(
    {
      getModuleIds: () => Object.keys(modules).values(),
      getModuleInfo: (id) =>
        modules[id]
          ? {
              isEntry: Boolean(modules[id].isEntry),
              importedIds: modules[id].importedIds,
              dynamicallyImportedIds: modules[id].dynamicallyImportedIds ?? [],
            }
          : null,
    },
    new Set([PAGES, LAYOUT]),
    graph,
  );
  const groups = firstLoadChunkGroups(graph).groups!;
  const groupOf = (id: string) => {
    const name = groups
      .filter((group) => typeof group.test === 'function' && group.test(id))
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0]?.name;
    return typeof name === 'function' ? name(id, { getModuleInfo: () => null }) : name;
  };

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
    for (const group of groups) {
      expect(group.tags).toEqual(['$initial']);
    }
  });

  it('labels every group for the bundler timing report', () => {
    for (const group of groups) {
      expect(group.debugName ?? group.name).toEqual(expect.any(String));
    }
  });
});
