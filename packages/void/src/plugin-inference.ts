import { existsSync, readFileSync } from 'node:fs';
import { join, relative, toSlash } from 'pathslash';
import { globSync } from 'tinyglobby';
import { applyBindingOverrides, applyImageOptimizerRequirement } from './application-features.ts';
import { inferBindingsFromSource, mergeBindings } from './inference/walk.ts';
import type { InferredBindings } from './inference/walk.ts';
import { scriptBlocks } from './pages/island-imports.ts';
import { pageFileEnvironment } from './pages/scan.ts';
import { readProjectPaths } from './project-paths.ts';
import type { ProjectPaths } from './project-paths.ts';
import {
  isRouteEnabledForEnvironment,
  parseRouteFilename,
  parseWebSocketFilename,
} from './router/parse-filename.ts';
import type { RouteEnvironment } from './router/parse-filename.ts';
import { isWebSocketPatternFile } from './router/websocket.ts';
import { conventionFileGlobs, isRouteFile } from './shared/convention-files.ts';
import {
  COMMONJS_EXTENSIONS,
  DECLARATION_GLOB,
  ROUTE_EXTENSIONS,
} from './shared/file-extensions.ts';
import { deriveFromSource } from './shared/source-analysis-cache.ts';
import { getSsrServerEntryPath } from './ssr/entry.ts';
import { scanWorkflowModules } from './workflows/scan.ts';

const SOURCE_GLOB = `**/*.{${ROUTE_EXTENSIONS.join(',')},astro,vue,svelte}`;

/** Framework class determines integration depth. */
export type FrameworkClass = 'a' | 'b' | 'c';

export type DetectedFramework = {
  name: string;
  class: FrameworkClass;
};

/** Class A framework names (used for entry point lookup). */
export type Framework = 'tanstack-start' | 'react-router' | 'vinext-app' | 'vinext-pages';

/** Directories to scan for binding inference in framework mode. */
export const FRAMEWORK_SCAN_DIRS = [
  'src',
  'app',
  'pages',
  'routes',
  'server',
  'crons',
  'queues',
  'durable-objects',
] as const;

/**
 * Directories to scan for binding inference in Void app mode.
 *
 * `email` is included so a `sendEmail()` call from inside an inbound handler
 * (`email/<addr>.ts`) registers `needsEmail = true`. Otherwise the manifest
 * flag and the dev-inbox plugin would miss those callsites.
 */
export const DEFAULT_SCAN_DIRS = [
  'routes',
  'middleware',
  'queues',
  'pages',
  'crons',
  'email',
  'durable-objects',
  'src',
] as const;

/**
 * Map from npm package name to framework identifier.
 * Only packages that unambiguously indicate framework mode are listed.
 * For example, `react-router` alone is a client-side router — only
 * `@react-router/dev` signals the framework (Vite plugin) mode.
 */
const FRAMEWORK_PACKAGES = {
  '@tanstack/react-start': { name: 'tanstack-start', class: 'a' },
  '@tanstack/solid-start': { name: 'tanstack-start', class: 'a' },
  '@react-router/dev': { name: 'react-router', class: 'a' },
  vinext: { name: 'vinext-pages', class: 'a' },
  '@sveltejs/kit': { name: 'sveltekit', class: 'b' },
  nuxt: { name: 'nuxt', class: 'c' },
  '@analogjs/platform': { name: 'analog', class: 'c' },
  astro: { name: 'astro', class: 'c' },
} satisfies Record<string, DetectedFramework>;

/** The first of `FRAMEWORK_PACKAGES` that package.json depends on, with its framework. */
function findFrameworkPackage(root: string): [string, DetectedFramework] | undefined {
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const deps = {
    ...(pkg.dependencies as Record<string, string> | undefined),
    ...(pkg.devDependencies as Record<string, string> | undefined),
  };
  return Object.entries(FRAMEWORK_PACKAGES).find(([pkgName]) => pkgName in deps);
}

/**
 * Detect a meta-framework by checking package.json dependencies.
 * Returns the detected framework with class info, or `undefined`.
 */
export function detectFramework(root: string): DetectedFramework | undefined {
  const framework = findFrameworkPackage(root)?.[1];
  // vinext has two modes: App Router (app/ exists) vs Pages Router
  if (framework?.name === 'vinext-pages' && existsSync(join(root, 'app'))) {
    return { name: 'vinext-app', class: 'a' };
  }
  return framework;
}

/**
 * The package that `detectFramework()` found. TanStack Start has one package per UI library,
 * and each exports its own server entry.
 */
export function detectFrameworkPackage(root: string): string | undefined {
  return findFrameworkPackage(root)?.[0];
}

/** The packages that identify the `name` framework, in detection order. */
export function getFrameworkPackages(name: string): Array<string> {
  return Object.entries(FRAMEWORK_PACKAGES)
    .filter(([, framework]) => framework.name === name)
    .map(([pkgName]) => pkgName);
}

export type InferenceOptions = {
  /** Explicit binding overrides — takes precedence over inference */
  bindings?: {
    db?: boolean | string;
    kv?: boolean | string;
    storage?: boolean | string;
    ai?: boolean | string;
    email?: boolean;
    images?: boolean | string;
  };
  /**
   * The default `/_void/image` optimizer serves this app, so `Image` and
   * `getImageProps` usage requires the Images binding.
   */
  imageOptimizer?: boolean;
  paths?: ProjectPaths;
  /** Filter route files for a Vite serve/build environment. Other source files are always scanned. */
  environment?: RouteEnvironment;
  /** Also filter Void page files and their `.server` companions by environment. Off for framework apps. */
  filterPages?: boolean;
  /** Whether the application has a Workflow definition and its convention directory is active. */
  hasWorkflows?: boolean;
};

function isInDirectory(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`);
}

function extractAstroFrontmatter(code: string): string {
  const match = code.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return match?.[1] ?? '';
}

/**
 * Infer one source file. `.astro` files are read from their frontmatter.
 * Vue and Svelte `<script>` blocks are read for image usage only, so other
 * bindings are still inferred from `.ts`/`.js` modules alone. A namespace
 * import there counts when the file uses one of its image exports anywhere,
 * such as `<UI.Image>` in the template. The leading `<script>` of a Markdown
 * page runs only in the browser, so it is read for `Image` and
 * `getImageProps` usage alone, and a namespace import counts only when the
 * script itself uses it.
 */
export function inferBindingsFromFile(file: string, code: string): InferredBindings {
  const filename = file.split('/').pop() ?? 'unknown.ts';
  if (filename.endsWith('.md')) {
    if (!/image/i.test(code)) {
      return mergeBindings([]);
    }
    const blocks = scriptBlocks(code, filename).map((block) =>
      inferBindingsFromSource(block.source, block.filename),
    );
    return {
      ...mergeBindings([]),
      usesImageOptimizer: mergeBindings(blocks).usesImageOptimizer,
    };
  }
  if (/\.(?:vue|svelte)$/.test(filename)) {
    // Every image signal (`Image`, `getImageProps`, `*/image`, `IMAGES`) contains "image".
    if (!/image/i.test(code)) {
      return mergeBindings([]);
    }
    const blocks = scriptBlocks(code, filename).map((block) =>
      inferBindingsFromSource(block.source, block.filename, code),
    );
    const merged = mergeBindings(blocks);
    return {
      ...mergeBindings([]),
      needsImages: merged.needsImages,
      usesImageOptimizer: merged.usesImageOptimizer,
    };
  }
  if (!filename.endsWith('.astro')) {
    return inferBindingsFromSource(code, filename);
  }

  const frontmatter = extractAstroFrontmatter(code);
  const virtualFilename = filename.replace(/\.astro$/, '.ts');
  return inferBindingsFromSource(frontmatter, virtualFilename);
}

/**
 * Synchronously infer which Cloudflare bindings the project needs
 * by scanning route/middleware files and optional src/main.ssr.ts with oxc-parser.
 *
 * Without an environment this scans the full source superset, which is used
 * during plugin construction for binding-name reservation and plugin setup.
 *
 * @param scanDirs - Override the default scan directories (e.g., for framework mode)
 */
export function inferProjectBindings(
  root: string,
  options?: InferenceOptions,
  scanDirs?: ReadonlyArray<string>,
): InferredBindings {
  const paths = options?.paths ?? readProjectPaths(root);
  const hasWorkflows = options?.hasWorkflows ?? scanWorkflowModules(root).length > 0;
  const dirs = scanDirs ?? [
    ...(paths.sourceDir ? [paths.sourceDir, 'durable-objects'] : DEFAULT_SCAN_DIRS),
    ...(hasWorkflows ? ['workflows'] : []),
  ];
  const allBindings: Array<InferredBindings> = [];
  const scannedFiles = new Set<string>();
  const routesPrefix = `${toSlash(paths.routesDir).replace(/\/$/, '')}/`;
  const pagesDir = toSlash(paths.pagesDir);
  const pagesPrefix = pagesDir.endsWith('/') ? pagesDir : `${pagesDir}/`;
  const workflowsDir = join(root, 'workflows');
  const scanSourceFiles = (dirPath: string): Array<string> => {
    const patterns = conventionFileGlobs(dirPath, SOURCE_GLOB, paths.routesDir);
    const withinWorkflows = dirPath === workflowsDir || dirPath.startsWith(`${workflowsDir}/`);
    const prefix = withinWorkflows ? '' : relative(dirPath, workflowsDir);
    if (hasWorkflows && prefix !== '..' && !prefix.startsWith('../')) {
      patterns.push(join(prefix, `**/*.{${COMMONJS_EXTENSIONS.join(',')}}`));
    }
    // Only a Markdown page has a client script, so `.md` files elsewhere are not read.
    const pagesRelative = relative(dirPath, pagesDir);
    if (isInDirectory(dirPath, pagesDir)) {
      patterns.push('**/*.md');
    } else if (pagesRelative !== '..' && !pagesRelative.startsWith('../')) {
      patterns.push(join(pagesRelative, '**/*.md'));
    }
    return globSync(patterns, {
      cwd: dirPath,
      absolute: true,
      ignore: [join(prefix, '**/node_modules/**'), DECLARATION_GLOB],
    });
  };
  const addFile = (file: string): void => {
    const normalizedFile = toSlash(file);
    if (scannedFiles.has(normalizedFile)) {
      return;
    }
    scannedFiles.add(normalizedFile);
    const routePath = normalizedFile.startsWith(routesPrefix)
      ? normalizedFile.slice(routesPrefix.length)
      : undefined;
    if (options?.environment && routePath !== undefined && isRouteFile(routePath)) {
      const route = isWebSocketPatternFile(routePath)
        ? parseWebSocketFilename(routePath)
        : parseRouteFilename(routePath);
      if (!isRouteEnabledForEnvironment(route, options.environment)) {
        return;
      }
    }
    if (options?.environment && options.filterPages && normalizedFile.startsWith(pagesPrefix)) {
      const env = pageFileEnvironment(normalizedFile.slice(pagesPrefix.length));
      if (!isRouteEnabledForEnvironment({ env }, options.environment)) {
        return;
      }
    }

    allBindings.push(
      deriveFromSource(file, 'bindings', (code) => inferBindingsFromFile(file, code)),
    );
  };

  for (const dir of dirs) {
    const dirPath = join(root, dir);
    let files: Array<string>;
    try {
      files = scanSourceFiles(dirPath);
    } catch {
      continue;
    }

    for (const file of files) {
      addFile(file);
    }
  }

  const ssrEntry = getSsrServerEntryPath(root, paths);
  if (ssrEntry) {
    addFile(ssrEntry);
  }

  // Custom scan directories should still see client/auth helpers and colocated
  // server-only modules under src/.
  const dirsSet = new Set(dirs);
  const srcRel = paths.sourceDir ? paths.sourceDir : 'src';
  if (!dirsSet.has(srcRel)) {
    const srcPath = paths.sourceDir ? paths.sourceRoot : join(root, 'src');
    let srcFiles: Array<string>;
    try {
      srcFiles = scanSourceFiles(srcPath);
    } catch {
      srcFiles = [];
    }
    for (const file of srcFiles) {
      addFile(file);
    }
  }

  // Overrides apply to their named binding only. Setting KV must not suppress
  // auth, Sandbox, queues, or any other feature found in the same application.
  // `inference.bindings.images` also wins over the optimizer requirement.
  return applyBindingOverrides(
    applyImageOptimizerRequirement(mergeBindings(allBindings), options?.imageOptimizer === true),
    options?.bindings,
  );
}
