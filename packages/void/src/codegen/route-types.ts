import { readFileSync } from 'node:fs';
import { join, relative } from 'pathslash';
import { getPackageDir } from '../cli/agents.ts';
import type { PageDefinition } from '../pages/types.ts';
import type { RouteDefinition } from '../router/parse-filename.ts';
import type { ScanResult } from '../router/scan.ts';
import type { WebSocketRouteDefinition } from '../router/websocket.ts';

let templateLines: Array<string> | undefined;

export type RouteTypesResult = {
  dts: string;
};

/** Present bracket parameters without changing the router's compiled patterns. */
function publicRoutePattern(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => {
      if (segment === '*') {
        return '[...]';
      }
      const param = segment.match(/^:([^/{}]+)(\{\.\+\})?$/);
      return param ? `[${param[2] ? '...' : ''}${param[1]}]` : segment;
    })
    .join('/');
}

/** Legacy keys stay indexable and carry the exact same contract as the public key. */
function legacyRouteAlias(lines: Array<string>, map: string, pattern: string): void {
  const publicPattern = publicRoutePattern(pattern);
  if (publicPattern !== pattern) {
    // Escape comment delimiters in static segments before writing JSDoc.
    const label = JSON.stringify(publicPattern).replaceAll('*/', String.raw`*\/`);
    lines.push(
      `    /** @deprecated Use ${label} instead. */`,
      `    ${JSON.stringify(pattern)}: ${map}[${JSON.stringify(publicPattern)}];`,
    );
  }
}

/** Percent-encode a pattern's fixed segments the way `routeUrl()` serializes its pathname. */
function encodeRoutePattern(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':') || segment === '*' || /^\[.*\]$/.test(segment)) {
        return segment;
      }
      const url = new URL('https://void.invalid');
      url.pathname = `/${segment}`;
      return url.pathname.slice(1);
    })
    .join('/');
}

/**
 * One PageQueryMap entry per page whose loader could validate its query.
 *
 * The schema is read from the page server's exported `query` value, not from
 * the loader. A page server reaches `void/routes` through `void`, so reading
 * the loader's inferred type from there would make it refer to itself and
 * TypeScript would infer `any` for the handler. A schema value has no such
 * dependency.
 *
 * A `.dev` + `.prod` pair accepts inputs valid in both environments and can
 * return either environment's output.
 */
function pageQueryEntry(importPath: string) {
  const module = `typeof import(${JSON.stringify(importPath)})`;
  return {
    input: `PageQueryInputOf<PageQuerySchema<${module}>>`,
    output: `PageQueryOutputForPage<${module}>`,
  };
}

function pageQueryLines(
  pages: Array<PageDefinition>,
  pagesDir: string | undefined,
  outDir: string,
): Array<string> {
  if (!pagesDir) {
    return [];
  }
  const typedPatterns = new Set(
    pages.flatMap((page) =>
      page.serverPath !== null && page.methods.includes('loader') ? [page.pattern] : [],
    ),
  );
  if (typedPatterns.size === 0) {
    return [];
  }

  const entriesByPattern = new Map<string, Array<ReturnType<typeof pageQueryEntry>>>();
  for (const page of pages) {
    if (!typedPatterns.has(page.pattern)) {
      continue;
    }
    // A side of a `.dev` + `.prod` pair without a loader validates nothing.
    const entry =
      page.serverPath !== null && page.methods.includes('loader')
        ? pageQueryEntry(relative(outDir, `${pagesDir}/${page.serverPath}`))
        : { input: 'unknown', output: 'RawPageQuery' };
    const entries = entriesByPattern.get(page.pattern);
    if (entries) {
      entries.push(entry);
    } else {
      entriesByPattern.set(page.pattern, [entry]);
    }
  }

  const lines: Array<string> = ['  export interface PageQueryMap {'];
  for (const [pattern, entries] of entriesByPattern) {
    const input = entries
      .map((entry) => entry.input)
      .reduce((left, right) => `SharedPageQueryInput<${left}, ${right}>`);
    lines.push(
      `    ${JSON.stringify(publicRoutePattern(pattern))}: {`,
      `      input: PageQueryInputFallback<${input}>;`,
      `      output: ${entries.map(({ output }) => output).join(' | ')};`,
      '    };',
    );
    legacyRouteAlias(lines, 'PageQueryMap', pattern);
  }
  lines.push('  }');
  return lines;
}
function collectPaths(routes: Array<{ pattern: string; params: Array<string> }>) {
  const paths = new Map<string, Set<string>>();
  for (const route of routes) {
    const params = paths.get(route.pattern) ?? new Set<string>();
    for (const name of route.params) {
      params.add(name);
    }
    if (route.pattern.split('/').includes('*')) {
      params.add('*');
    }
    paths.set(route.pattern, params);
  }
  return paths;
}

function pathLines(map: 'RoutePathMap' | 'PagePathMap', paths: Map<string, Set<string>>) {
  const lines: Array<string> = [];
  for (const [pattern, params] of paths) {
    const names = [...params].map((name) => JSON.stringify(name)).join(' | ') || 'never';
    lines.push(`    ${JSON.stringify(publicRoutePattern(pattern))}: ${names};`);
    legacyRouteAlias(lines, map, pattern);
  }
  return lines;
}

function encodedPathLines(paths: Map<string, Set<string>>) {
  const lines: Array<string> = [];
  for (const pattern of paths.keys()) {
    const publicPattern = publicRoutePattern(pattern);
    const encoded = encodeRoutePattern(publicPattern);
    if (encoded !== publicPattern) {
      lines.push(`    ${JSON.stringify(publicPattern)}: ${JSON.stringify(encoded)};`);
      // Preserve the original encoded map's keys and values too.
      if (publicPattern !== pattern) {
        lines.push(
          `    ${JSON.stringify(pattern)}: ${JSON.stringify(encodeRoutePattern(pattern))};`,
        );
      }
    }
  }
  return lines;
}

function httpRouteLines(routes: Array<RouteDefinition>, routesDir: string, outDir: string) {
  const lines: Array<string> = [];
  const routesByPattern = new Map<string, Map<string, Array<RouteDefinition>>>();
  for (const route of routes) {
    for (const method of route.methods) {
      let methods = routesByPattern.get(route.pattern);
      if (!methods) {
        methods = new Map();
        routesByPattern.set(route.pattern, methods);
      }
      let sources = methods.get(method);
      if (!sources) {
        sources = [];
        methods.set(method, sources);
      }
      sources.push(route);
    }
  }

  for (const [pattern, methods] of routesByPattern) {
    lines.push(`    ${JSON.stringify(publicRoutePattern(pattern))}: {`);

    for (const [method, sources] of methods) {
      const imports = sources.map((route) => {
        const importPath = relative(outDir, `${routesDir}/${route.filePath}`);
        return `(typeof import(${JSON.stringify(importPath)}))["${method}"]`;
      });
      lines.push(
        `      ${method}: {`,
        `        input: ${imports.map((source) => `ExtractInput<${source}["__validators"]>`).join(' & ')};`,
        `        output: ${imports.map((source) => `Serialize<Awaited<${source}["__output"]>>`).join(' | ')};`,
        '      };',
      );
    }

    lines.push('    };');
    legacyRouteAlias(lines, 'RouteMap', pattern);
  }
  return lines;
}

function websocketRouteLines(
  routes: Array<WebSocketRouteDefinition>,
  routesDir: string,
  outDir: string,
) {
  const lines: Array<string> = [];
  const websocketsByPattern = new Map<string, Array<WebSocketRouteDefinition>>();
  for (const route of routes) {
    const sources = websocketsByPattern.get(route.pattern) ?? [];
    sources.push(route);
    websocketsByPattern.set(route.pattern, sources);
  }

  for (const [pattern, sources] of websocketsByPattern) {
    const imports = sources.map((route) => {
      const importPath = relative(outDir, `${routesDir}/${route.filePath}`);
      return `(typeof import(${JSON.stringify(importPath)}))["default"]["messages"]`;
    });
    lines.push(
      `    ${JSON.stringify(publicRoutePattern(pattern))}: {`,
      `      params: RouteParams<${JSON.stringify(sources[0].params)}>;`,
      `      client: ${imports.map((source) => `ExtractInput<${source}["client"]>`).join(' & ')};`,
      `      server: ${imports.map((source) => `ExtractOutput<${source}["server"]>`).join(' | ')};`,
    );
    const roomSources = sources.filter((route) => route.mode === 'room');
    if (roomSources.length > 0) {
      const actions = roomSources.map((route) => {
        const importPath = relative(outDir, `${routesDir}/${route.filePath}`);
        return `NonNullable<(typeof import(${JSON.stringify(importPath)}))["default"]["actions"]>`;
      });
      lines.push(`      actions: ${actions.join(' | ')};`);
    }
    lines.push('    };');
    legacyRouteAlias(lines, 'WebSocketRouteMap', pattern);
  }
  return lines;
}

function pageActionLines(
  pages: Array<PageDefinition>,
  pagesDir: string | undefined,
  outDir: string,
) {
  const actionPages = pages.filter(
    (p) => p.methods.includes('action') || p.methods.includes('actions'),
  );
  if (!pagesDir || actionPages.length === 0) {
    return [];
  }
  const lines = ['  interface PageActionMap {'];

  // A .dev + .prod page pair shares one pattern: write one key and join the shapes
  // with |. The page at that URL is one environment's page or the other's, so each
  // page's own action body must type-check.
  const bodiesByPattern = new Map<string, Array<Array<string>>>();
  for (const page of actionPages) {
    const hasAction = page.methods.includes('action');
    const hasActions = page.methods.includes('actions');

    if (hasAction && hasActions) {
      throw new Error(
        `pages: Page '${page.pattern}' exports both "action" and "actions". Use one or the other.`,
      );
    }

    const body: Array<string> = [];

    // Page actions are only detected in a companion .server file.
    // oxlint-disable-next-line typescript/no-non-null-assertion -- The page scanner only reports actions from a companion .server file.
    const importPath = relative(outDir, `${pagesDir}/${page.serverPath!}`);
    if (hasActions) {
      const actionsImport = `(typeof import(${JSON.stringify(importPath)}))["actions"]`;
      body.push(
        `      actions: { [K in keyof ${actionsImport}]: {`,
        `        body: ExtractInput<${actionsImport}[K]["__validators"]> extends { body: infer B } ? B : Record<string, unknown>;`,
        `        result: PageActionValueOf<${actionsImport}[K]>;`,
        '      } };',
      );
    } else {
      const importExpr = `(typeof import(${JSON.stringify(importPath)}))["action"]`;
      body.push(
        `      body: ExtractInput<${importExpr}["__validators"]> extends { body: infer B } ? B : Record<string, unknown>;`,
        `      result: PageActionValueOf<${importExpr}>;`,
      );
    }

    if (page.params.length > 0) {
      const paramsType = page.params.map((p) => `${p}: string`).join('; ');
      body.push(`      params: { ${paramsType} };`);
    }

    const bodies = bodiesByPattern.get(page.pattern);
    if (bodies) {
      bodies.push(body);
    } else {
      bodiesByPattern.set(page.pattern, [body]);
    }
  }

  for (const [pattern, bodies] of bodiesByPattern) {
    lines.push(`    ${JSON.stringify(publicRoutePattern(pattern))}: {`);
    bodies.forEach((body, index) => {
      if (index > 0) {
        lines.push('    } | {');
      }
      lines.push(...body);
    });
    lines.push('    };');
    legacyRouteAlias(lines, 'PageActionMap', pattern);
  }

  lines.push('  }');
  return lines;
}

/**
 * Generate .void/routes.d.ts content.
 *
 * Uses `typeof import(...)` so TypeScript resolves all types.
 * The codegen generates scaffolding only — never analyzes types itself.
 */
export function generateRouteTypes(
  scan: ScanResult,
  routesDir: string,
  outDir: string,
  pagesDir?: string,
  options: { typedRoutes?: boolean } = {},
): RouteTypesResult {
  const pages = scan.pages.pages;
  const websockets = scan.websockets ?? [];
  const paths = collectPaths([...scan.routes, ...pages, ...websockets]);
  const sections = {
    RouteTypesConfig: options.typedRoutes ? ['    typedRoutes: true;'] : [],
    RoutePathMap: pathLines('RoutePathMap', paths),
    PagePathMap: pathLines('PagePathMap', collectPaths(pages)),
    PageQueryMap: pageQueryLines(pages, pagesDir, outDir),
    EncodedRoutePathMap: encodedPathLines(paths),
    RouteMap: httpRouteLines(scan.routes, routesDir, outDir),
    WebSocketRouteMap: websocketRouteLines(websockets, routesDir, outDir),
    PageActionMap: pageActionLines(pages, pagesDir, outDir),
  };

  // Template notes start with //-. Only @generate lines receive application data.
  templateLines ??= readFileSync(
    join(getPackageDir(), 'templates/routes.d.ts.template'),
    'utf8',
  ).split(/\r?\n/);
  const lines = templateLines.flatMap((line) => {
    const text = line.trimStart();
    if (text.startsWith('// @generate ')) {
      const name = text.slice('// @generate '.length);
      if (!Object.hasOwn(sections, name)) {
        throw new Error(`Unknown route declaration section: ${name}`);
      }
      return sections[name as keyof typeof sections];
    }
    return text.startsWith('//-') ? [] : line;
  });
  return { dts: lines.join('\n') };
}
