import type { LayoutDefinition, NamedLayoutDefinition, PageScanResult } from './types.ts';

type ResolvedLayoutEntry = {
  id: string;
  directory: string;
  definition: LayoutDefinition | NamedLayoutDefinition;
};

function isNamedLayout(
  layout: LayoutDefinition | NamedLayoutDefinition,
): layout is NamedLayoutDefinition {
  return 'name' in layout;
}

export function toLayoutId(layout: LayoutDefinition | NamedLayoutDefinition): string {
  if (isNamedLayout(layout)) {
    return layout.directory
      ? `${layout.directory}/_layouts/${layout.name}`
      : `_layouts/${layout.name}`;
  }
  return layout.directory ? `${layout.directory}/layout` : 'layout';
}

function resolveLayoutDirectories(componentId: string, componentPath?: string): Array<string> {
  if (componentPath) {
    const segments = componentPath.split('/');
    segments.pop();
    return segments.map((_, index) => segments.slice(0, index + 1).join('/'));
  }

  const parts = componentId.split('/');
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

/** Resolve the layout chain for a component (innermost last) */
export function resolveLayoutChain(
  componentId: string,
  layouts: Array<LayoutDefinition>,
  componentPath?: string,
): Array<LayoutDefinition> {
  const chain: Array<LayoutDefinition> = [];

  const root = layouts.find((layout) => layout.directory === '');
  if (root) {
    chain.push(root);
  }

  for (const dir of resolveLayoutDirectories(componentId, componentPath)) {
    const layout = layouts.find((candidate) => candidate.directory === dir);
    if (layout) {
      chain.push(layout);
    }
  }

  return chain;
}

/** Walk up directory tree to find closest _layouts/<name> */
export function resolveNamedLayout(
  name: string,
  componentId: string,
  namedLayouts: Array<NamedLayoutDefinition>,
  componentPath?: string,
): NamedLayoutDefinition | null {
  const dirs = resolveLayoutDirectories(componentId, componentPath).reverse();
  dirs.push(''); // root last
  for (const directory of dirs) {
    const found = namedLayouts.find(
      (namedLayout) => namedLayout.name === name && namedLayout.directory === directory,
    );
    if (found) {
      return found;
    }
  }
  return null;
}

export function resolveEffectiveLayoutEntries(
  page: { componentId: string; componentPath?: string; layout?: string | false },
  layouts: Array<LayoutDefinition>,
  namedLayouts: Array<NamedLayoutDefinition>,
): Array<ResolvedLayoutEntry> {
  if (page.layout === false) {
    return [];
  }

  const defaultChain = resolveLayoutChain(page.componentId, layouts, page.componentPath).map(
    (layout) => ({
      id: toLayoutId(layout),
      directory: layout.directory,
      definition: layout,
    }),
  );

  if (page.layout === undefined) {
    return defaultChain;
  }

  const isExclusive = page.layout.startsWith('!');
  const name = isExclusive ? page.layout.slice(1) : page.layout;
  const resolved = resolveNamedLayout(name, page.componentId, namedLayouts, page.componentPath);
  if (!resolved) {
    return defaultChain;
  }

  const namedEntry = {
    id: toLayoutId(resolved),
    directory:
      defaultChain.at(-1)?.directory ??
      (page.componentPath ?? page.componentId).split('/').slice(0, -1).join('/'),
    definition: resolved,
  };

  if (isExclusive || defaultChain.length === 0) {
    namedEntry.directory = (page.componentPath ?? page.componentId)
      .split('/')
      .slice(0, -1)
      .join('/');
    return [namedEntry];
  }

  const chain = [...defaultChain];
  chain[chain.length - 1] = namedEntry;
  return chain;
}

/** Resolve effective layout chain accounting for named layout selection */
export function resolveEffectiveLayoutChain(
  page: {
    componentId: string;
    componentPath?: string | undefined;
    layout?: string | false | undefined;
  },
  layouts: Array<LayoutDefinition>,
  namedLayouts: Array<NamedLayoutDefinition>,
): Array<LayoutDefinition | NamedLayoutDefinition> {
  return resolveEffectiveLayoutEntries(page, layouts, namedLayouts).map(
    (layout) => layout.definition,
  );
}

export function resolveLayoutIds(
  page: { componentId: string; componentPath?: string; layout?: string | false },
  layouts: Array<LayoutDefinition>,
  namedLayouts: Array<NamedLayoutDefinition>,
): Array<string> {
  return resolveEffectiveLayoutEntries(page, layouts, namedLayouts).map((layout) => layout.id);
}

/**
 * The root layout as the client build sees it. The build adds it as an entry of its own, so
 * Rolldown counts what it imports as loaded up front (`$initial`) rather than splitting it by
 * which pages share each module. The client entry still imports it dynamically, so a layout that
 * throws as it loads reaches the adapter's error recovery.
 *
 * A page with `layout = false`, an exclusive named layout or a named layout that replaces the root
 * doesn't render it. `inside` tells the build which files only load together with the root layout,
 * so what it shares with the rest stays apart and its styles stay off those pages.
 *
 * An island root layout (`layout.island.*`) only wraps island pages, which don't load the Pages
 * client.
 */
export function clientEntryRootLayout(scan: PageScanResult):
  | {
      layout: LayoutDefinition;
      /** The files, relative to pages/, that only load with the root layout: itself, and its pages and their layouts. */
      inside: Set<string>;
      /** Whether a page the client renders leaves the root layout out. */
      optedOut: boolean;
    }
  | undefined {
  const root = scan.layouts.find((layout) => layout.directory === '');
  if (!root || root.island) {
    return undefined;
  }
  const inside = new Set<string>();
  const outside = new Set<string>();
  let optedOut = false;
  let rendered = false;
  for (const page of scan.pages) {
    const layouts = resolveEffectiveLayoutChain(page, scan.layouts, scan.namedLayouts);
    const isInside = layouts[0] === root;
    if (!page.island) {
      rendered ||= isInside;
      optedOut ||= !isInside;
    }
    for (const file of [page.componentPath, ...layouts.map((layout) => layout.filePath)]) {
      (isInside ? inside : outside).add(file);
    }
  }
  for (const file of outside) {
    inside.delete(file);
  }
  return rendered ? { layout: root, inside, optedOut } : undefined;
}
