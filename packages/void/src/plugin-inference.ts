import { existsSync, readFileSync } from 'node:fs';
import { join, relative, toSlash } from 'pathslash';
import { applyBindingOverrides } from './application-features.ts';
import { loadVoidConfig } from './config-loader.ts';
import { inferBindingsFromSource, mergeBindings } from './inference/walk.ts';
import type { InferredBindings } from './inference/walk.ts';
import { pageFileEnvironment } from './pages/scan.ts';
import { isPathInside } from './path-inside.ts';
import { readProjectPaths } from './project-paths.ts';
import type { ProjectPaths } from './project-paths.ts';
import { hasDotSegment, listSourceFiles } from './project/source-tree.ts';
import {
  isRouteEnabledForEnvironment,
  parseRouteFilename,
  parseWebSocketFilename,
} from './router/parse-filename.ts';
import type { RouteEnvironment } from './router/parse-filename.ts';
import { isWebSocketPatternFile } from './router/websocket.ts';
import { isRouteFile } from './shared/convention-files.ts';
import {
  COMMONJS_EXTENSIONS,
  isDeclarationFile,
  ROUTE_EXTENSIONS,
} from './shared/file-extensions.ts';
import { deriveFromSource } from './shared/source-analysis-cache.ts';
import { getSsrServerEntryPath } from './ssr/entry.ts';
import { scanWorkflowModules } from './workflows/scan.ts';

const SOURCE_EXTENSIONS = [...ROUTE_EXTENSIONS, 'astro'];

/** Whether `file` is under `prefix` and a glob `<prefix>**\/*.{extensions}` would match it. */
function isConventionSource(
  file: string,
  prefix: string,
  extensions: ReadonlyArray<string>,
): boolean {
  return (
    file.startsWith(prefix) &&
    !hasDotSegment(file.slice(prefix.length)) &&
    extensions.some((extension) => file.endsWith(`.${extension}`))
  );
}

/** Framework class determines integration depth. */
type FrameworkClass = 'a' | 'b' | 'c';

export type DetectedFramework = {
  name: string;
  class: FrameworkClass;
};

/** Class A framework names (used for entry point lookup). */
export type Framework =
  | 'tanstack-start'
  | 'react-router'
  | 'vinext-app'
  | 'vinext-pages'
  | 'solid-start';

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
 * The framework that `inference.framework` in void.config.ts names. Solid's start mode has no
 * package of its own: `@solidjs/vite-plugin` also builds SPAs and client-only start mode.
 */
function configuredFramework(root: string): DetectedFramework | undefined {
  let config: unknown;
  try {
    config = loadVoidConfig(root)?.value;
  } catch {
    // Every command that reads the config reports the load error itself.
    return undefined;
  }
  const inference = (config as { inference?: { framework?: unknown } } | null)?.inference;
  return inference?.framework === 'solid-start' ? { name: 'solid-start', class: 'a' } : undefined;
}

/**
 * Detect a meta-framework from `inference.framework` in void.config.ts, then from package.json
 * dependencies. Returns the detected framework with class info, or `undefined`.
 */
export function detectFramework(root: string): DetectedFramework | undefined {
  const configured = configuredFramework(root);
  if (configured) {
    return configured;
  }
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
  };
  paths?: ProjectPaths;
  /** Filter route files for a Vite serve/build environment. Other source files are always scanned. */
  environment?: RouteEnvironment;
  /** Also filter Void page files and their `.server` companions by environment. Off for framework apps. */
  filterPages?: boolean;
  /** Whether the application has a Workflow definition and its convention directory is active. */
  hasWorkflows?: boolean;
};

function extractAstroFrontmatter(code: string): string {
  const match = code.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return match?.[1] ?? '';
}

function inferBindingsFromFile(file: string, code: string): InferredBindings {
  const filename = file.split('/').pop() ?? 'unknown.ts';
  if (!filename.endsWith('.astro')) {
    return inferBindingsFromSource(code, filename);
  }

  const frontmatter = extractAstroFrontmatter(code);
  const virtualFilename = filename.replace(/\.astro$/, '.ts');
  return inferBindingsFromSource(frontmatter, virtualFilename);
}

/** The bindings one source file uses, kept until the file changes. */
export function inferFileBindings(file: string): InferredBindings {
  return deriveFromSource(file, 'bindings', (code) => inferBindingsFromFile(file, code));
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
  // Source files in `dirPath`, with the routes' .well-known files and, when workflows/ is
  // active and inside it, CommonJS Workflow modules.
  const scanSourceFiles = (dirPath: string): Array<string> => {
    const routesPrefix = relative(dirPath, paths.routesDir);
    const wellKnown = isPathInside(dirPath, paths.routesDir)
      ? join(routesPrefix, '.well-known') + '/'
      : undefined;
    const withinWorkflows = isPathInside(workflowsDir, dirPath);
    const workflowsPrefix = withinWorkflows ? '' : relative(dirPath, workflowsDir);
    const commonJsPrefix =
      hasWorkflows && (withinWorkflows || isPathInside(dirPath, workflowsDir))
        ? workflowsPrefix && `${workflowsPrefix}/`
        : undefined;
    return listSourceFiles(dirPath).flatMap((file) =>
      !isDeclarationFile(file) &&
      (isConventionSource(file, '', SOURCE_EXTENSIONS) ||
        (wellKnown !== undefined && isConventionSource(file, wellKnown, SOURCE_EXTENSIONS)) ||
        (commonJsPrefix !== undefined &&
          isConventionSource(file, commonJsPrefix, COMMONJS_EXTENSIONS)))
        ? [join(dirPath, file)]
        : [],
    );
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

    allBindings.push(inferFileBindings(file));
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

  if (!scanDirs && paths.workerExports) {
    addFile(paths.workerExports);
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
  return applyBindingOverrides(mergeBindings(allBindings), options?.bindings);
}
