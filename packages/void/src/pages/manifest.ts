import { parseRouteSegment, publicRoutePattern } from '../shared/route-segment.ts';
import { createBoundaryManifest } from './boundary-plans.ts';
import { resolveLayoutIds, toLayoutId } from './layout-resolution.ts';
import type { LayoutDefinition, PageScanResult } from './types.ts';

/**
 * Generates the component import map and layout tree as code strings.
 * Used by both SSR renderer and client entry virtual modules.
 *
 * Client entries load this eagerly, so it grows with every page. Each page id
 * is written once, identical layout chains are shared, and static routes are
 * matched by exact lookup instead of a RegExp per page. The emitted bindings
 * (`components`, `layoutTree`, `routeMeta`, `matchRoute`) keep their shape;
 * `matchRoute` takes a decoded pathname (see `decodePagePath`). `__voidMatchRoute`
 * returns the whole match (see `RouteMatch`), and `matchRoute` is its id, so
 * the router and `matchPage()` cannot disagree.
 *
 * `client` marks a browser client entry, which imports the root layout
 * statically when every page it renders uses it (see `staticRootLayout`).
 */
export function generateComponentManifest(
  scan: PageScanResult,
  pagesDir: string,
  options: { client?: boolean } = {},
): string {
  const load = (filePath: string) => `() => import(${JSON.stringify(`${pagesDir}/${filePath}`)})`;
  const rootLayout = options.client ? staticRootLayout(scan) : undefined;

  // A page in a folder named "layout" (layout/index.tsx) has the id of the
  // layout file beside it (layout.tsx). No page path has a segment starting
  // with "_", so that layout is keyed "_layout" instead.
  const pageIds = new Set(scan.pages.map((page) => page.componentId));
  const layoutKey = (id: string): string => {
    if (!pageIds.has(id)) {
      return id;
    }
    const slash = id.lastIndexOf('/');
    return id.slice(0, slash + 1) + '_' + id.slice(slash + 1);
  };

  const chains: Array<string> = [];
  const chainIndexes = new Map<string, number>();
  const staticRows: Array<string> = [];
  const dynamicRows: Array<string> = [];
  // Routes are in precedence order. Static routes ahead of every dynamic route
  // can be looked up exactly without changing which route matches first.
  let inStaticPrefix = true;
  for (const page of scan.pages) {
    const chain = JSON.stringify(
      resolveLayoutIds(page, scan.layouts, scan.namedLayouts).map(layoutKey),
    );
    let chainIndex = chain === '[]' ? -1 : chainIndexes.get(chain);
    if (chainIndex === undefined) {
      chainIndex = chains.push(chain) - 1;
      chainIndexes.set(chain, chainIndex);
    }
    const id = JSON.stringify(page.componentId);
    inStaticPrefix &&= isStaticPattern(page.pattern);
    if (inStaticPrefix) {
      const pattern =
        page.pattern === `/${page.componentId}` ? '' : `, ${JSON.stringify(page.pattern)}`;
      staticRows.push(`  [${id}, ${load(page.componentPath)}, ${chainIndex}${pattern}],`);
    } else {
      dynamicRows.push(
        `  [${patternToRegex(page.pattern)}, ${id}, ${load(page.componentPath)}, ${chainIndex}, ${JSON.stringify(publicRoutePattern(page.pattern))}],`,
      );
    }
  }

  const lines: Array<string> = [];
  lines.push(
    'const components = {};',
    `const __voidLayoutChains = [${chains.join(', ')}];`,
    // [componentId, load, layout chain index (-1 for none), pattern unless "/" + componentId]
    'const __voidStaticRoutes = [',
    ...staticRows,
    '];',
    // [RegExp, componentId, load, layout chain index, public pattern]
    'const __voidDynamicRoutes = [',
    ...dynamicRows,
    '];',
    `const layoutTree = {};
const __voidStaticRouteIds = new Map();
for (const [id, load, chain, pattern = "/" + id] of __voidStaticRoutes) {
  components[id] = load;
  if (chain >= 0) layoutTree[id] = __voidLayoutChains[chain];
  if (!__voidStaticRouteIds.has(pattern)) __voidStaticRouteIds.set(pattern, id);
}
const routes = [];
for (const [regex, id, load, chain, pattern] of __voidDynamicRoutes) {
  components[id] = load;
  if (chain >= 0) layoutTree[id] = __voidLayoutChains[chain];
  routes.push({ regex, id, pattern });
}`,
  );
  for (const layout of [...scan.layouts, ...scan.namedLayouts]) {
    if (layout === rootLayout) {
      const path = JSON.stringify(`${pagesDir}/${layout.filePath}`);
      lines.push(
        `import * as __voidRootLayout from ${path};`,
        `components[${JSON.stringify(layoutKey(toLayoutId(layout)))}] = () => Promise.resolve(__voidRootLayout);`,
      );
      continue;
    }
    lines.push(
      `components[${JSON.stringify(layoutKey(toLayoutId(layout)))}] = ${load(layout.filePath)};`,
    );
  }
  for (const boundary of scan.boundaries ?? []) {
    lines.push(`components[${JSON.stringify(boundary.componentId)}] = ${load(boundary.filePath)};`);
  }
  const boundaryManifest = createBoundaryManifest(scan);
  lines.push(`const boundaryManifest = ${JSON.stringify(boundaryManifest)};`);
  for (const plan of Object.values(boundaryManifest.plans)) {
    lines.push(
      `components[${JSON.stringify(plan.id)}] = ${load(plan.filePath)};`,
      `layoutTree[${JSON.stringify(plan.id)}] = ${JSON.stringify(plan.layouts)};`,
    );
  }

  // Sparse route metadata: only flags that differ from the defaults.
  lines.push('const routeMeta = {');
  for (const page of scan.pages) {
    const flags = [];
    if (page.island) {
      flags.push('island: true');
    }
    if (page.prerender === false) {
      flags.push('prerender: false');
    }
    if (page.clientProps) {
      flags.push('clientProps: true');
    }
    if (flags.length > 0) {
      lines.push(`  ${JSON.stringify(page.componentId)}: { ${flags.join(', ')} },`);
    }
  }
  lines.push('};');
  for (const plan of Object.values(boundaryManifest.plans)) {
    lines.push(`routeMeta[${JSON.stringify(plan.id)}] = { boundary: true };`);
  }

  lines.push(`function __voidMatchRoute(path) {
  const id = __voidStaticRouteIds.get(path);
  if (id !== undefined) return { id, pattern: path, captures: [] };
  for (const r of routes) {
    const match = r.regex.exec(path);
    if (match) return { id: r.id, pattern: r.pattern, captures: match.slice(1) };
  }
  return null;
}
function matchRoute(path) {
  const match = __voidMatchRoute(path);
  return match === null ? null : match.id;
}`);

  return lines.join('\n');
}

/**
 * The root layout, when every page the client renders is inside it. The client entry imports it
 * statically: the first page needs it anyway, and Rolldown then counts what it imports as part of
 * the entry (`$initial`) rather than splitting it by which pages share each module. A page with
 * `layout = false` or an exclusive named layout keeps it dynamic, so its stylesheets stay off
 * that page. An island layout (`layout.island.*`) stays dynamic: it renders on the server.
 */
function staticRootLayout(scan: PageScanResult): LayoutDefinition | undefined {
  const root = scan.layouts.find((layout) => layout.directory === '');
  if (!root || root.island) {
    return undefined;
  }
  const rootId = toLayoutId(root);
  const everyPage = scan.pages.every(
    (page) => page.island || resolveLayoutIds(page, scan.layouts, scan.namedLayouts)[0] === rootId,
  );
  return everyPage ? root : undefined;
}

const REGEX_SYNTAX = '.*+?^${}()|[]\\';

export function escapeRegex(text: string): string {
  let literal = '';
  for (const char of text) {
    literal += REGEX_SYNTAX.includes(char) ? '\\' + char : char;
  }
  return literal;
}

/** The RegExp source for one pattern segment; fixed text matches as written. */
function segmentRegex(segment: string): string {
  const parsed = parseRouteSegment(segment);
  switch (parsed.kind) {
    case 'rest':
      return parsed.name === undefined ? '(.*)' : '(.+)';
    case 'param':
      return String.raw`([^\/]+)`;
    case 'mixed':
      return escapeRegex(parsed.prefix) + String.raw`([^\/]+)` + escapeRegex(parsed.suffix);
    case 'static':
      return escapeRegex(segment);
  }
}

/** Whether `patternToRegex` matches only the pattern's own text. */
function isStaticPattern(pattern: string): boolean {
  return pattern.split('/').every((segment) => parseRouteSegment(segment).kind === 'static');
}

/** The RegExp literal a page pattern matches with, the same on the client and the server. */
export function patternToRegex(pattern: string): string {
  // An empty anonymous catch-all uses the prefix's slash as its final separator.
  const trailingWildcard = pattern.endsWith('/*/');
  const regexSource = (trailingWildcard ? pattern.slice(0, -2) : pattern)
    .split('/')
    .map(segmentRegex)
    .join(String.raw`\/`);
  return `/^${regexSource}${trailingWildcard ? String.raw`(?:(.*)\/)?` : ''}$/`;
}
