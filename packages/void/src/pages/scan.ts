import { join, dirname, basename, extname, toSlash } from 'pathslash';
import { parseSync } from 'vite';
import { readConfig } from '../config.ts';
import { voidWarn } from '../log.ts';
import { readProjectPaths } from '../project-paths.ts';
import type { ProjectPaths } from '../project-paths.ts';
import {
  hasDotSegment,
  isSourceDirectory,
  isSourceFile,
  listSourceFiles,
} from '../project/source-tree.ts';
import { isRouteEnabledForEnvironment, parseRouteFilename } from '../router/parse-filename.ts';
import type { RouteEnvironment } from '../router/parse-filename.ts';
import { compareRouteSpecificity } from '../router/route-order.ts';
import { bindingNames } from '../shared/ast-bindings.ts';
import { asAstProgram, isIdentifier, isLiteral, moduleExportName } from '../shared/ast.ts';
import type {
  AstExportNamedDeclaration,
  AstFunctionDeclaration,
  AstLiteral,
  AstNode,
  AstProgram,
  AstVariableDeclaration,
} from '../shared/ast.ts';
import { DIRECTORY_MIDDLEWARE_FILES } from '../shared/convention-files.ts';
import { ROUTE_EXTENSIONS, ROUTE_EXTENSIONS_SET } from '../shared/file-extensions.ts';
import { deriveFromSource } from '../shared/source-analysis-cache.ts';
import {
  mayExportAll,
  readStaticExports,
  staticExports,
  staticLiteral,
} from '../shared/static-exports.ts';
import { MARKDOWN_SCRIPT_RE, scriptBlocks } from './island-imports.ts';
import { resolveNamedLayout } from './layout-resolution.ts';
import { patternToRegex } from './manifest.ts';
import type {
  ExplicitBoolean,
  PageDefinition,
  PageRenderMode,
  PrerenderMode,
  LayoutDefinition,
  NamedLayoutDefinition,
  PageScanResult,
  PageBoundaryDefinition,
  SsrMode,
} from './types.ts';

const BOUNDARY_COMPONENT_EXTENSIONS = ['vue', 'tsx', 'jsx', 'svelte'];
const COMPONENT_EXTENSIONS = [...BOUNDARY_COMPONENT_EXTENSIONS, 'md'];
const PAGE_METHODS = new Set(['loader', 'action', 'actions']);
export const MAX_REVALIDATE = 31_536_000; // 1 year in seconds

/** Layout paths already reported; a dev server rescans pages on every file change. */
const warnedLayoutPaths = new Set<string>();
/** Unreachable pages already reported, for the same reason. */
const warnedShadowedPages = new Set<string>();
/** Ignored page settings already reported, for the same reason. */
const warnedPageSettings = new Set<string>();

/**
 * Page settings (layout, revalidate, prerender, ssr) are read from the source
 * without running it. One the source does not show keeps its default, as
 * before, with a warning: a hard error would break builds that already ship it.
 */
function warnPageSettings(pagesDir: string, warnings: ReadonlyArray<string>): void {
  for (const warning of warnings) {
    const key = `${pagesDir}\0${warning}`;
    if (!warnedPageSettings.has(key)) {
      warnedPageSettings.add(key);
      voidWarn(warning);
    }
  }
}

type PageRenderingSource = {
  componentPath: string;
  island?: boolean;
  ssr?: ExplicitBoolean;
  prerender?: ExplicitBoolean;
  methods: Array<string>;
  params: Array<string>;
  catchAll: boolean;
  hasGetPrerenderPaths?: boolean;
};

type PageScanOptions = {
  trailingSlash?: boolean | undefined;
  output?: 'server' | 'static' | undefined;
  paths?: ProjectPaths | undefined;
  pagesDir?: string | undefined;
  /** Check Void Pages conventions. Off when another framework owns pages/. */
  checkRoutes?: boolean | undefined;
  /** Keep only pages for this environment (`.dev` / `.prod` suffix). Unset keeps every page. */
  environment?: RouteEnvironment | undefined;
};

type ResolvedPageRendering = {
  ssrMode: SsrMode;
  prerenderMode: PrerenderMode;
  renderMode: PageRenderMode;
  shouldPrerender: boolean;
};

type PageServerMetadata = {
  methods: Array<string>;
  revalidate?: number;
  prerender?: ExplicitBoolean;
  ssr?: ExplicitBoolean;
  hasGetPrerenderPaths?: boolean;
  /** Settings the scan ignores, reported once by scanPages. */
  warnings: Array<string>;
};

type ComponentExports = {
  layout: string | false | undefined;
  /**
   * Whether the page exports `clientProps` in any form. The client router reads this
   * before it loads the page, to skip the page-data request without waiting for the import.
   */
  clientProps: boolean;
  /** Exports the scan ignores, reported once by scanPages. */
  warnings: Array<string>;
  /** A script block that mentions `layout`, `clientProps` or `export *` does not parse, so the exports may be missing. */
  parseErrors: boolean;
};

/**
 * Reads a page component's `layout` and, unless it is an island, `clientProps`
 * exports. The first script block that declares a readable layout wins.
 */
export function componentExports(
  source: string,
  filename: string,
  readClientProps = true,
): ComponentExports {
  const names = new Set(readClientProps ? ['layout', 'clientProps'] : ['layout']);
  const mayExport = (code: string) =>
    [...names].some((name) => code.includes(name)) || mayExportAll(code);
  let layout: string | false | undefined;
  let clientProps = false;
  let ignored: string | undefined;
  let exportsAll = false;
  let parseErrors = false;
  for (const script of scriptBlocks(source, filename)) {
    if (!mayExport(script.source)) {
      continue;
    }
    const exports = readStaticExports(script.filename, script.source, names);
    parseErrors ||= exports.parseErrors;
    const initializer = exports.initializers.get('layout');
    const value = staticLiteral(initializer);
    const readable = typeof value === 'string' || value === false;
    if (layout === undefined && readable) {
      layout = value;
    }
    // An export in a Svelte instance script declares a prop of that name.
    if (script.instance) {
      continue;
    }
    clientProps ||=
      exports.initializers.has('clientProps') || exports.unreadable.has('clientProps');
    exportsAll ||= exports.exportsAll;
    if (exports.unreadable.has('layout')) {
      ignored ??= `pages: layout in '${filename}' is ignored. Declare it in that file as \`export const layout = '<name>'\`; re-exported layouts and other export forms are not read.`;
    } else if (initializer && !readable) {
      ignored ??= `pages: layout in '${filename}' is ignored. It must be a string literal or \`false\`, such as \`export const layout = 'landing'\`.`;
    }
  }
  if (layout === undefined && ignored) {
    return { layout, clientProps, warnings: [ignored], parseErrors };
  }
  const hidden = [...names].filter((name) =>
    name === 'layout' ? layout === undefined : !clientProps,
  );
  const warnings =
    exportsAll && hidden.length > 0
      ? [
          `pages: '${filename}' uses \`export * from\`. Void does not read a ${hidden.join(' or ')} export through it, so declare ${hidden.join(' and ')} in that file instead.`,
        ]
      : [];
  return { layout, clientProps, warnings, parseErrors };
}

const TRANSPARENT_EXPRESSION_TYPES = new Set([
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);

function readLiteral(node: AstNode | null | undefined): AstLiteral['value'] | undefined {
  while (node && TRANSPARENT_EXPRESSION_TYPES.has(node.type)) {
    node = node.expression as AstNode | undefined;
  }
  return isLiteral(node) ? node.value : undefined;
}

const PAGE_SETTINGS = ['revalidate', 'prerender', 'ssr'] as const;
const PAGE_SETTING_SET: ReadonlySet<string> = new Set(PAGE_SETTINGS);
const PAGE_SETTING_PLACEHOLDERS = {
  revalidate: '<seconds>',
  prerender: '<boolean>',
  ssr: '<boolean>',
} as const;

/** Read revalidate, prerender and ssr from a page's server file, collecting warnings for values it cannot read. */
function readPageSettings(
  program: AstProgram,
  filename: string,
  metadata: PageServerMetadata,
): void {
  const settings = staticExports(program, PAGE_SETTING_SET);
  for (const name of PAGE_SETTINGS) {
    if (settings.unreadable.has(name)) {
      metadata.warnings.push(
        `pages: ${name} in '${filename}' is ignored. Declare it in that file as \`export const ${name} = ${PAGE_SETTING_PLACEHOLDERS[name]}\`; re-exported settings and other export forms are not read.`,
      );
      continue;
    }
    const initializer = settings.initializers.get(name);
    if (!initializer) {
      continue;
    }
    const value = readLiteral(initializer);
    if (name === 'revalidate') {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
        metadata.revalidate = value;
      } else {
        metadata.warnings.push(
          `pages: revalidate in '${filename}' is ignored. It must be a nonnegative integer literal, such as \`export const revalidate = 3600\`.`,
        );
      }
    } else if (typeof value === 'boolean') {
      metadata[name] = value;
    } else {
      metadata.warnings.push(
        `pages: ${name} in '${filename}' is ignored. It must be \`true\` or \`false\`.`,
      );
    }
  }
  if (settings.exportsAll) {
    metadata.warnings.push(
      `pages: '${filename}' uses \`export * from\`. Void does not see page exports through it, so export loader, action, actions and getPrerenderPaths by name, and declare revalidate, prerender and ssr in that file with \`export const\`.`,
    );
  }
}

function detectPageServerMetadata(source: string, filename: string): PageServerMetadata {
  const metadata: PageServerMetadata = { methods: [], warnings: [] };
  let parsed: ReturnType<typeof parseSync>;
  try {
    parsed = parseSync(filename, source);
  } catch {
    return metadata;
  }

  const program = asAstProgram(parsed.program);
  for (const node of program.body ?? []) {
    if (node.type !== 'ExportNamedDeclaration') {
      continue;
    }
    const exported = node as AstExportNamedDeclaration;
    if (exported.exportKind === 'type') {
      continue;
    }
    const declaration = exported.declaration;
    if (declaration?.type === 'VariableDeclaration') {
      const variables = declaration as AstVariableDeclaration;
      for (const variable of variables.declarations ?? []) {
        for (const name of bindingNames(variable.id)) {
          if (PAGE_METHODS.has(name)) {
            metadata.methods.push(name);
          } else if (name === 'getPrerenderPaths') {
            metadata.hasGetPrerenderPaths = true;
          }
        }
      }
    } else if (declaration?.type === 'FunctionDeclaration') {
      const functionName = (declaration as AstFunctionDeclaration).id;
      if (isIdentifier(functionName)) {
        if (PAGE_METHODS.has(functionName.name)) {
          metadata.methods.push(functionName.name);
        } else if (functionName.name === 'getPrerenderPaths') {
          metadata.hasGetPrerenderPaths = true;
        }
      }
    }
    for (const specifier of exported.specifiers ?? []) {
      const name = moduleExportName(specifier.exported);
      if (specifier.exportKind === 'type' || name === undefined) {
        continue;
      }
      if (PAGE_METHODS.has(name)) {
        metadata.methods.push(name);
      } else if (name === 'getPrerenderPaths') {
        metadata.hasGetPrerenderPaths = true;
      }
    }
  }
  readPageSettings(program, filename, metadata);
  return metadata;
}

function inferAutoPrerender(page: PageRenderingSource, options?: PageScanOptions): boolean {
  const isDynamic = page.params.length > 0 || page.catchAll;

  if (options?.output === 'static') {
    return !isDynamic || page.hasGetPrerenderPaths === true;
  }

  return page.island === true && !page.methods.includes('loader') && !isDynamic;
}

function resolvePageRendering(
  page: PageRenderingSource,
  options?: PageScanOptions,
): ResolvedPageRendering {
  if (page.island && page.ssr === false) {
    throw new Error(`pages: ssr = false is not valid for island page '${page.componentPath}'.`);
  }

  const ssrMode: SsrMode = page.ssr === true ? 'server' : page.ssr === false ? 'client' : 'auto';
  const prerenderMode: PrerenderMode =
    page.prerender === true ? 'force' : page.prerender === false ? 'disabled' : 'auto';
  const renderMode: PageRenderMode =
    page.island === true ? 'island' : ssrMode === 'client' ? 'client' : 'server';
  const shouldPrerender =
    prerenderMode === 'force' || (prerenderMode === 'auto' && inferAutoPrerender(page, options));

  return { ssrMode, prerenderMode, renderMode, shouldPrerender };
}

/**
 * The environment a file under pages/ is limited to, read from its name the way
 * scanPages does: `home.dev.tsx`, `home.dev.island.vue` and `home.dev.server.ts`
 * give 'dev'. Boundary files count too: `_error.dev.tsx` and `_error.dev.server.ts`
 * give 'dev'. Files the scanner skips (other `_` names, other extensions) give null.
 */
export function pageFileEnvironment(relativePath: string): RouteEnvironment | null {
  const segments = toSlash(relativePath).split('/');
  if (segments.slice(0, -1).some((segment) => segment.startsWith('_'))) {
    return null;
  }
  const file = segments.at(-1) ?? '';
  const ext = extname(file);
  let base = basename(file, ext);
  const server = ROUTE_EXTENSIONS_SET.has(ext) && base.endsWith('.server');
  if (server) {
    base = base.slice(0, -'.server'.length);
  } else if (COMPONENT_EXTENSIONS.includes(ext.slice(1))) {
    if (base.endsWith('.island')) {
      base = base.slice(0, -'.island'.length);
    }
  } else {
    return null;
  }
  const env = base.endsWith('.dev') ? 'dev' : base.endsWith('.prod') ? 'prod' : null;
  if (base.startsWith('_')) {
    // Only the exact boundary names are scanned: `_error[.dev|.prod].{tsx,jsx,vue,svelte}`
    // and their `.server` companions. Any other `_` file is an ignored helper.
    const name = env ? base.slice(0, -env.length - 1) : base;
    const boundaryFile =
      (name === '_error' || name === '_not-found') &&
      (server ||
        (BOUNDARY_COMPONENT_EXTENSIONS.includes(ext.slice(1)) && !file.includes('.island.')));
    return boundaryFile ? env : null;
  }
  return env;
}

export function scanMisplacedPageMiddleware(pagesDir: string): Array<string> {
  return listSourceFiles(pagesDir).filter(
    (file) =>
      DIRECTORY_MIDDLEWARE_FILES.has(basename(file)) &&
      !hasDotSegment(file) &&
      !file
        .split('/')
        .slice(0, -1)
        .some((segment) => segment.startsWith('_')),
  );
}

export async function scanPages(root: string, options?: PageScanOptions): Promise<PageScanResult> {
  const trailingSlash = options?.trailingSlash ?? readConfig(root).routing?.trailingSlash;
  const pagesDir = options?.pagesDir ?? options?.paths?.pagesDir ?? readProjectPaths(root).pagesDir;
  if (!isSourceDirectory(pagesDir)) {
    return { pages: [], layouts: [], namedLayouts: [] };
  }

  const files = listSourceFiles(pagesDir).filter(
    (file) =>
      !hasDotSegment(file) &&
      COMPONENT_EXTENSIONS.some((extension) => file.endsWith(`.${extension}`)),
  );

  const pages: Array<PageDefinition> = [];
  const layouts: Array<LayoutDefinition> = [];
  const namedLayouts: Array<NamedLayoutDefinition> = [];
  const boundaries: Array<PageBoundaryDefinition> = [];

  // Glob traversal order can vary between identical scans. Keep layout inventories stable too.
  for (const file of files.sort()) {
    const segments = file.split('/');
    const ext = extname(file);
    let base = basename(file, ext);
    const boundary =
      BOUNDARY_COMPONENT_EXTENSIONS.includes(ext.slice(1)) &&
      /^_(error|not-found)(?:\.(dev|prod))?(\.island)?$/.exec(base);
    if (boundary && !segments.slice(0, -1).some((segment) => segment.startsWith('_'))) {
      const env = boundary[2] as RouteEnvironment | undefined;
      if (options?.environment && env && env !== options.environment) {
        continue;
      }
      const componentId = file.slice(0, -ext.length);
      const serverPath = ROUTE_EXTENSIONS.map((ext) => `${componentId}.server.${ext}`).find(
        (candidate) => isSourceFile(join(pagesDir, candidate)),
      );
      if (
        boundary[3] ||
        deriveFromSource(join(pagesDir, file), 'page-boundary-layout', (source) =>
          scriptBlocks(source, file).some((script) =>
            readStaticExports(script.filename, script.source, new Set(['layout'])).initializers.has(
              'layout',
            ),
          ),
        )
      ) {
        throw new Error(`pages: Boundary '${file}' cannot be an island or select a layout.`);
      }
      const directory = segments.slice(0, -1).join('/');
      for (const prior of boundaries) {
        const priorEnv = /^_(?:error|not-found)\.(dev|prod)\./.exec(basename(prior.filePath))?.[1];
        if (
          prior.directory === directory &&
          prior.kind === boundary[1] &&
          (!env || !priorEnv || env === priorEnv)
        ) {
          throw new Error(`pages: Ambiguous boundary files '${prior.filePath}' and '${file}'.`);
        }
      }
      if (serverPath) {
        const { methods } = deriveFromSource(join(pagesDir, serverPath), 'page-server', (source) =>
          detectPageServerMetadata(source, serverPath),
        );
        if (methods.length > 0) {
          throw new Error(
            `pages: '${serverPath}' can only export head(). Boundaries have no loader or actions, so remove ${methods.join(', ')}.`,
          );
        }
      }
      boundaries.push({
        kind: boundary[1] as PageBoundaryDefinition['kind'],
        directory,
        componentId,
        filePath: file,
        ...(serverPath && { serverPath }),
      });
      continue;
    }
    // Skip files starting with _ in any segment (except _layouts/)
    if (segments.some((s) => s.startsWith('_') && s !== '_layouts')) {
      continue;
    }

    if (base.endsWith('.server') && ROUTE_EXTENSIONS_SET.has(ext)) {
      continue;
    }

    // Detect island suffix (.island.tsx, .island.vue, etc.)
    let island: boolean | undefined;
    let hasIslandSuffix = false;
    if (base.endsWith('.island')) {
      island = true;
      hasIslandSuffix = true;
      base = base.slice(0, -'.island'.length);
    }
    // .md files are implicitly island (static HTML, zero client JS)
    if (ext === '.md') {
      island = true;
    }

    // Named layout files: _layouts/name.vue, dir/_layouts/name.vue
    const layoutsDirIdx = segments.indexOf('_layouts');
    if (layoutsDirIdx !== -1) {
      // Only files directly inside _layouts/ (not nested deeper)
      if (layoutsDirIdx === segments.length - 2) {
        namedLayouts.push({
          name: base,
          directory: segments.slice(0, layoutsDirIdx).join('/'),
          filePath: file,
          island,
        });
      }
      continue;
    }

    if (base === 'layout') {
      const dir = dirname(file);
      layouts.push({
        directory: dir === '.' ? '' : dir,
        filePath: file,
        island,
      });
      continue;
    }

    // Page files — parse as route
    // Convert component extensions to .ts so the route parser handles them uniformly.
    // Strip .island suffix before parsing so route patterns are clean.
    const parseName = hasIslandSuffix
      ? file.replace(`.island${ext}`, '.ts')
      : file.replace(ext, '.ts');
    const route = parseRouteFilename(parseName);
    // Skip pages for the other environment before reading their companion.
    if (!isRouteEnabledForEnvironment(route, options?.environment)) {
      continue;
    }
    const componentId =
      file
        .replace(ext, '')
        .replace(/\.island$/, '')
        .replace(/\/index$/, '')
        .replace(/^index$/, '') || 'index';

    // Check for a server companion — server files never have .island suffix
    let serverPath: string | null = null;
    const methods: Array<string> = [];
    let revalidate: number | undefined;
    let prerender: ExplicitBoolean;
    let ssr: ExplicitBoolean;
    let hasGetPrerenderPaths: boolean | undefined;
    const serverBase = hasIslandSuffix ? file.replace(`.island${ext}`, '') : file.replace(ext, '');
    for (const serverExt of ROUTE_EXTENSIONS) {
      const candidate = `${serverBase}.server.${serverExt}`;
      if (isSourceFile(join(pagesDir, candidate))) {
        serverPath = candidate;

        const metadata = deriveFromSource(join(pagesDir, candidate), 'page-server', (source) =>
          detectPageServerMetadata(source, candidate),
        );

        methods.push(...metadata.methods);
        revalidate = metadata.revalidate;
        prerender = metadata.prerender;
        ssr = metadata.ssr;
        hasGetPrerenderPaths = metadata.hasGetPrerenderPaths;
        warnPageSettings(pagesDir, metadata.warnings);
        break;
      }
    }

    const rendering = resolvePageRendering(
      {
        componentPath: file,
        island,
        ssr,
        prerender,
        methods,
        params: route.params,
        catchAll: route.catchAll,
        hasGetPrerenderPaths,
      },
      options,
    );

    // Prerender → max revalidate (applies to all pages)
    if (rendering.shouldPrerender && revalidate === undefined) {
      revalidate = MAX_REVALIDATE;
    }

    // Extract frontmatter metadata and layout from .md files, or layout from component files
    let metadata: { title?: string; description?: string } | undefined;
    let layout: string | false | undefined;
    let clientProps = false;

    if (ext === '.md') {
      // Imported here because most apps have no Markdown pages.
      const { default: matter } = await import('gray-matter');
      ({ metadata, layout } = deriveFromSource(join(pagesDir, file), 'page-markdown', (source) => ({
        metadata: extractFrontmatterMeta(source),
        layout: extractFrontmatterLayout(source, matter),
      })));
    } else {
      const component = deriveFromSource(join(pagesDir, file), 'page-exports', (source) =>
        componentExports(source, file, !island),
      );
      layout = component.layout;
      clientProps = component.clientProps;
      warnPageSettings(pagesDir, component.warnings);
    }

    pages.push({
      pattern: trailingSlash && route.pattern !== '/' ? `${route.pattern}/` : route.pattern,
      params: route.params,
      catchAll: route.catchAll,
      componentPath: file,
      serverPath,
      methods,
      componentId,
      revalidate,
      prerender,
      ssr,
      ...rendering,
      hasGetPrerenderPaths,
      island,
      metadata: metadata ? { ...metadata } : undefined,
      layout,
      ...(clientProps && { clientProps }),
      ...(route.env ? { env: route.env } : {}),
    });
  }

  pages.sort(compareRouteSpecificity);

  if (options?.checkRoutes !== false) {
    // At most one page per route in each environment. A scan for every
    // environment checks dev and prod on their own, so a .dev + .prod pair is fine.
    const environments = options?.environment ? [options.environment] : (['dev', 'prod'] as const);
    for (const environment of environments) {
      const live = pages.filter((page) =>
        isRouteEnabledForEnvironment({ env: page.env ?? null }, environment),
      );
      assertOnePagePerRoute(live);
      warnShadowedPages(pagesDir, live);
    }
  }

  // Validate: throw when regular pages are under island layouts
  for (const page of pages) {
    if (page.island) {
      continue;
    }
    const dir = dirname(page.componentPath);
    const segments = dir === '.' ? [] : dir.split('/');
    const ancestors = new Set([
      '',
      ...segments.map((_, index) => segments.slice(0, index + 1).join('/')),
    ]);
    if (layouts.some((l) => l.island && ancestors.has(l.directory))) {
      throw new Error(
        `pages: Regular page '${page.componentPath}' is under an island layout. Add a .island suffix.`,
      );
    }
  }

  // Validate named layout references
  for (const page of pages) {
    if (page.layout === undefined || page.layout === false) {
      continue;
    }
    const isExclusive = page.layout.startsWith('!');
    const name = isExclusive ? page.layout.slice(1) : page.layout;
    if (name.startsWith('.') || name.startsWith('/')) {
      const key = `${pagesDir}\0${page.componentPath}\0${page.layout}`;
      if (!warnedLayoutPaths.has(key)) {
        warnedLayoutPaths.add(key);
        voidWarn(
          `pages: Page '${page.componentPath}' specifies layout '${page.layout}'. Layout paths are not supported, so the default layouts are used. Use the name of a file in a _layouts/ directory, such as 'landing'.`,
        );
      }
      continue;
    }
    if (!resolveNamedLayout(name, page.componentId, namedLayouts, page.componentPath)) {
      throw new Error(
        `pages: Page '${page.componentPath}' specifies layout '${page.layout}', but no matching '_layouts/${name}' component was found in the page's directory or its ancestors.`,
      );
    }
  }

  const misplacedMiddleware =
    options?.checkRoutes === false ? [] : scanMisplacedPageMiddleware(pagesDir);
  return {
    pages,
    layouts,
    namedLayouts,
    ...(boundaries.length ? { boundaries } : {}),
    ...(misplacedMiddleware.length ? { misplacedMiddleware } : {}),
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Group sorted pages by `key`, keeping only groups with more than one page. */
function pagesSharing(
  pages: Array<PageDefinition>,
  key: (page: PageDefinition) => string,
): Array<Array<PageDefinition>> {
  const groups = new Map<string, Array<PageDefinition>>();
  for (const page of pages) {
    const group = groups.get(key(page));
    if (group) {
      group.push(page);
    } else {
      groups.set(key(page), [page]);
    }
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

/**
 * Two files for one path have no stable winner: the server and the client can
 * each pick a different one, and the order can change between runs.
 */
function assertOnePagePerRoute(pages: Array<PageDefinition>): void {
  assertNoneShare(
    pages,
    (page) => page.pattern,
    'pages: Multiple page files resolve to the same route:',
    'Keep one page file per route and rename or remove the others.',
  );
  // index.tsx and index/index.tsx have different routes but the same page id.
  assertNoneShare(
    pages,
    (page) => page.componentId,
    'pages: Multiple page files resolve to the same page id:',
    'Rename or remove one of them.',
  );
}

function assertNoneShare(
  pages: Array<PageDefinition>,
  key: (page: PageDefinition) => string,
  title: string,
  hint: string,
): void {
  const clashes = pagesSharing(pages, key)
    .map((group) => ({
      key: key(group[0]),
      files: group.map((page) => page.componentPath).sort(compareText),
    }))
    .sort((left, right) => compareText(left.key, right.key))
    .map(
      (clash) =>
        `  ${JSON.stringify(clash.key)}: ${clash.files.map((file) => JSON.stringify(file)).join(', ')}`,
    );
  if (clashes.length > 0) {
    throw new Error([title, ...clashes, hint].join('\n'));
  }
}

/** Dynamic routes that match the same URLs, such as [id] and [slug]: only the first is ever used. */
function warnShadowedPages(pagesDir: string, pages: Array<PageDefinition>): void {
  for (const [used, ...shadowed] of pagesSharing(pages, (page) => patternToRegex(page.pattern))) {
    for (const page of shadowed) {
      const key = `${pagesDir}\0${used.componentPath}\0${page.componentPath}`;
      if (warnedShadowedPages.has(key)) {
        continue;
      }
      warnedShadowedPages.add(key);
      voidWarn(
        `pages: Page '${page.componentPath}' (${page.pattern}) is never used: '${used.componentPath}' (${used.pattern}) matches the same URLs first. Remove one of them.`,
      );
    }
  }
}

/** Return the raw YAML frontmatter of markdown source, after any leading <script> block. */
function markdownFrontmatter(source: string): string | undefined {
  const body = source.replace(MARKDOWN_SCRIPT_RE, '');
  return body.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
}

/** Read a single-line `key: value` field, stripping surrounding quotes. */
function frontmatterField(yaml: string, key: string): string | undefined {
  return yaml
    .match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]
    ?.trim()
    .replaceAll(/^["']|["']$/g, '');
}

/** Extract title and description from YAML frontmatter in markdown source. */
function extractFrontmatterMeta(
  source: string,
): { title?: string; description?: string } | undefined {
  const yaml = markdownFrontmatter(source);
  if (yaml === undefined) {
    return undefined;
  }
  const title = frontmatterField(yaml, 'title');
  const description = frontmatterField(yaml, 'description');
  if (!title && !description) {
    return undefined;
  }
  return { title, description };
}

/** Extract layout field from YAML frontmatter in markdown source. */
function extractFrontmatterLayout(
  source: string,
  matter: typeof import('gray-matter'),
): string | false | undefined {
  const yaml = markdownFrontmatter(source);
  if (yaml === undefined) {
    return undefined;
  }
  let frontmatter: { layout?: unknown };
  try {
    // The parser @void/md uses, so that both agree on what a page's frontmatter says.
    // Passing options skips gray-matter's cache of every source it has seen.
    frontmatter = matter(`---\n${yaml}\n---`, {}).data;
  } catch {
    // It names no layout. @void/md reports the error on the page or fails the build.
    return undefined;
  }
  const value = frontmatter.layout;
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (value === false || value === 'false') {
    return false;
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export {
  resolveLayoutChain,
  resolveNamedLayout,
  resolveEffectiveLayoutChain,
} from './layout-resolution.ts';
