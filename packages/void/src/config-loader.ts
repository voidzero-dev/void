import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { walk } from 'estree-walker';
import { createJiti } from 'jiti';
import type { Jiti } from 'jiti';
import { dirname, isAbsolute, join, resolve, toSlash } from 'pathslash';
import { parseSync } from 'vite';
import { aliasHint } from './host/alias-hint.ts';
import { isCallExpression, isIdentifier } from './shared/ast.ts';
import type { AstNode } from './shared/ast.ts';
import { staticModuleReferences } from './shared/module-references.ts';
import { staticLiteral } from './shared/static-exports.ts';
import { withoutUnsetConfigKeys } from './shared/unset-options.ts';

export const LEGACY_CONFIG_FILE = 'void.json';
export const TYPED_CONFIG_FILE = 'void.config.ts';

export type LoadedVoidConfig = { source: string; value: unknown };
export type VoidConfigLoadOptions = { fsCache?: boolean };

/** The file to name in messages about a project's settings. Only legacy projects use JSON. */
export function getConfigFileName(root: string): string {
  return existsSync(join(root, LEGACY_CONFIG_FILE)) ? LEGACY_CONFIG_FILE : TYPED_CONFIG_FILE;
}

/** Evaluate a TypeScript config without requiring Void to be installed in the target project. */
// oxlint-disable-next-line quality/no-unknown-returns -- Callers validate the project's default export after loading it.
export function loadTypedVoidConfigFile(path: string, options?: VoidConfigLoadOptions): unknown {
  const sourceEntry = fileURLToPath(new URL('./config-entry.ts', import.meta.url));
  const configEntry = existsSync(sourceEntry)
    ? sourceEntry
    : fileURLToPath(import.meta.resolve('void/config'));
  // Transpiling costs about 50ms the first time in a process. The cache holds only the transpiled
  // source, keyed by the content of each file, so a new process skips it. It lives in the
  // project's own node_modules, never in a shared temporary directory.
  const nodeModules = join(dirname(path), 'node_modules');
  const jiti = createJiti(import.meta.url, {
    fsCache:
      options?.fsCache !== false && existsSync(nodeModules)
        ? join(nodeModules, '.cache', 'void', 'config')
        : false,
    moduleCache: false,
    interopDefault: false,
    alias: { 'void/config': configEntry },
  });
  const module = jiti(path) as { default?: unknown };
  if (!Object.hasOwn(module, 'default')) {
    throw new Error('expected a default export');
  }
  // Every reader of the config, validation and `void prepare` included, loads it here, and only a
  // TypeScript config can hold `undefined`. Dropping those keys once makes each one a missing key.
  return withoutUnsetConfigKeys(module.default);
}

/**
 * What a config evaluation read: each file with its content when it exists, and each relative
 * import with the file it resolved to, so a new file that the import would now load counts as a
 * change too.
 */
type ConfigInputs = {
  files: Map<string, string | undefined>;
  imports: Array<{ specifier: string; parentURL: string; resolved: string | undefined }>;
};

/** The config each project in this process loaded last, and the files it was loaded from. */
const loadedConfigs = new Map<string, { inputs: ConfigInputs; loaded: LoadedVoidConfig | null }>();

/**
 * Evaluate every config again on its next load. A config can read more than its files, such as
 * `process.env` or a file it opens itself, so a dev server that restarts or closes drops what it
 * loaded: Vite restarts when an env file changes.
 */
export function forgetLoadedVoidConfigs(): void {
  loadedConfigs.clear();
}

/** The local files the project's config was loaded from, with the content it was loaded with. */
export function loadedVoidConfigFiles(root: string): Map<string, string | undefined> {
  return new Map(loadedConfigs.get(toSlash(resolve(root)))?.inputs.files);
}

/** Whether the project has a config file now. */
export function hasVoidConfig(root: string): boolean {
  return [...readVoidConfigFiles(root).values()].some((content) => content !== undefined);
}

/** The current content of `void.config.ts` and `void.json`. */
export function readVoidConfigFiles(root: string): Map<string, string | undefined> {
  return new Map(
    [TYPED_CONFIG_FILE, LEGACY_CONFIG_FILE].map((name) => {
      const path = join(toSlash(resolve(root)), name);
      return [path, readInput(path)];
    }),
  );
}

let importResolver: Jiti | undefined;

/** The file jiti loads for a relative import, resolved the way it resolves it. */
function resolveImport(specifier: string, parentURL: string): string | undefined {
  importResolver ??= createJiti(import.meta.url, { moduleCache: false, fsCache: false });
  const url = importResolver.esmResolve(specifier, { parentURL, try: true });
  return url === undefined ? undefined : toSlash(fileURLToPath(url));
}

export function readInput(path: string): string | undefined {
  return statSync(path, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(path, 'utf8')
    : undefined;
}

/**
 * Record the local modules `file` imports or requires, and theirs. Package imports are left out: their files
 * don't change while a dev server or build runs.
 */
function addImportedModules(file: string, source: string, inputs: ConfigInputs): void {
  const parsed = parseSync(file, source);
  const specifiers = staticModuleReferences(parsed, source).map((reference) => reference.source);
  for (const dynamicImport of parsed.module.dynamicImports) {
    const literal = /^(['"])(.*)\1$/.exec(
      source.slice(dynamicImport.moduleRequest.start, dynamicImport.moduleRequest.end),
    );
    if (literal) {
      specifiers.push(literal[2]);
    }
  }
  // jiti runs the config as CommonJS, so it can also `require()` a local file.
  if (/\brequire\b/.test(source)) {
    walk(parsed.program as Parameters<typeof walk>[0], {
      enter(node) {
        const current = node as AstNode;
        if (
          isCallExpression(current) &&
          isIdentifier(current.callee) &&
          current.callee.name === 'require'
        ) {
          const required = staticLiteral(current.arguments?.[0]);
          if (typeof required === 'string') {
            specifiers.push(required);
          }
        }
      },
    });
  }
  const parentURL = pathToFileURL(file).href;
  for (const specifier of specifiers) {
    if (!specifier.startsWith('.') && !isAbsolute(specifier)) {
      continue;
    }
    const resolved = resolveImport(specifier, parentURL);
    inputs.imports.push({ specifier, parentURL, resolved });
    if (resolved === undefined || inputs.files.has(resolved)) {
      continue;
    }
    const content = readInput(resolved);
    inputs.files.set(resolved, content);
    if (content !== undefined && !resolved.endsWith('.json')) {
      addImportedModules(resolved, content, inputs);
    }
  }
}

/** Discover local imports even if evaluating the config would throw. */
export function readVoidConfigInputs(root: string): ConfigInputs {
  const inputs: ConfigInputs = { files: readVoidConfigFiles(root), imports: [] };
  const typedPath = join(toSlash(resolve(root)), TYPED_CONFIG_FILE);
  const source = inputs.files.get(typedPath);
  if (source !== undefined) {
    addImportedModules(typedPath, source, inputs);
  }
  return inputs;
}

function inputsUnchanged(inputs: ConfigInputs): boolean {
  for (const [path, content] of inputs.files) {
    if (readInput(path) !== content) {
      return false;
    }
  }
  return inputs.imports.every(
    ({ specifier, parentURL, resolved }) => resolveImport(specifier, parentURL) === resolved,
  );
}

/**
 * Load project-authored configuration before runtime validation.
 *
 * One build loads the config from every plugin and from each of Vite's per-environment config
 * passes, which all run in one process, and a dev server loads it on every rescan. Evaluating it
 * once per process, until the config or a local module it imports changes, keeps each of those
 * loads to a few file reads. Callers share the returned value and must not change it.
 */
export function loadVoidConfig(
  root: string,
  options?: VoidConfigLoadOptions,
): LoadedVoidConfig | null {
  if (options?.fsCache === false) {
    return evaluateVoidConfig(root, options);
  }
  const key = toSlash(resolve(root));
  const cached = loadedConfigs.get(key);
  if (cached && inputsUnchanged(cached.inputs)) {
    return cached.loaded;
  }
  // Read before evaluating: a file written meanwhile then reads as changed on the next load.
  const inputs = readVoidConfigInputs(key);
  const loaded = evaluateVoidConfig(root, options);
  loadedConfigs.set(key, { inputs, loaded });
  return loaded;
}

function evaluateVoidConfig(
  root: string,
  options?: VoidConfigLoadOptions,
): LoadedVoidConfig | null {
  const typedPath = join(root, TYPED_CONFIG_FILE);
  const jsonPath = join(root, LEGACY_CONFIG_FILE);
  const hasTyped = existsSync(typedPath);
  const hasJson = existsSync(jsonPath);
  if (hasTyped && hasJson) {
    throw new Error(
      `config: Found both ${TYPED_CONFIG_FILE} and ${LEGACY_CONFIG_FILE}. Move the settings from ${LEGACY_CONFIG_FILE} into ${TYPED_CONFIG_FILE}, then delete ${LEGACY_CONFIG_FILE}.`,
    );
  }
  if (!hasTyped && !hasJson) {
    return null;
  }

  if (hasTyped) {
    try {
      return { source: TYPED_CONFIG_FILE, value: loadTypedVoidConfigFile(typedPath, options) };
    } catch (error) {
      const base = `config: Could not load ${TYPED_CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}`;
      const hint = aliasHint(error, TYPED_CONFIG_FILE);
      throw new Error(hint ? `${base}\n\n${hint}` : base, { cause: error });
    }
  }

  try {
    return { source: LEGACY_CONFIG_FILE, value: JSON.parse(readFileSync(jsonPath, 'utf8')) };
  } catch (error) {
    throw new Error(`config: Invalid JSON in ${LEGACY_CONFIG_FILE}.`, { cause: error });
  }
}
