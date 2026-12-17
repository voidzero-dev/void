import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { dirname, isAbsolute, join, resolve, toSlash } from 'pathslash';
import { parseSync } from 'vite';
import { aliasHint } from './host/alias-hint.ts';
import { staticModuleReferences } from './shared/module-references.ts';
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

/** Each config file and module it imports, with its content when it exists. */
type ConfigInputs = Map<string, string | undefined>;

/** The config each project in this process loaded last, and the files it was loaded from. */
const loadedConfigs = new Map<string, { inputs: ConfigInputs; loaded: LoadedVoidConfig | null }>();

function readInput(path: string): string | undefined {
  return statSync(path, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(path, 'utf8')
    : undefined;
}

const IMPORT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
const TS_COUNTERPARTS = [
  ['.js', ['.ts', '.tsx']],
  ['.jsx', ['.tsx']],
  ['.mjs', ['.mts']],
  ['.cjs', ['.cts']],
] as const;

/** The files a relative import can load, in the order the loader tries them. */
function importCandidates(path: string): Array<string> {
  const [extension, counterparts] = TS_COUNTERPARTS.find(([js]) => path.endsWith(js)) ?? ['', []];
  return [
    path,
    ...counterparts.map((ts) => path.slice(0, -extension.length) + ts),
    ...IMPORT_EXTENSIONS.map((candidate) => path + candidate),
    ...IMPORT_EXTENSIONS.map((candidate) => `${path}/index${candidate}`),
  ];
}

/**
 * Record the local modules `file` imports, and theirs. Each candidate the loader would try before
 * the one it finds is recorded as missing, so creating it also counts as a change. Package imports
 * are left out: their files don't change while a dev server or build runs.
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
  for (const specifier of specifiers) {
    if (!specifier.startsWith('.') && !isAbsolute(specifier)) {
      continue;
    }
    for (const candidate of importCandidates(resolve(dirname(file), specifier))) {
      if (inputs.has(candidate)) {
        if (inputs.get(candidate) !== undefined) {
          break;
        }
        continue;
      }
      const content = readInput(candidate);
      inputs.set(candidate, content);
      if (content !== undefined) {
        if (!candidate.endsWith('.json')) {
          addImportedModules(candidate, content, inputs);
        }
        break;
      }
    }
  }
}

function inputsUnchanged(inputs: ConfigInputs): boolean {
  for (const [path, content] of inputs) {
    if (readInput(path) !== content) {
      return false;
    }
  }
  return true;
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
  const typedPath = join(key, TYPED_CONFIG_FILE);
  const inputs: ConfigInputs = new Map([
    [typedPath, readInput(typedPath)],
    [join(key, LEGACY_CONFIG_FILE), readInput(join(key, LEGACY_CONFIG_FILE))],
  ]);
  const loaded = evaluateVoidConfig(root, options);
  const typedSource = inputs.get(typedPath);
  if (typedSource !== undefined) {
    addImportedModules(typedPath, typedSource, inputs);
  }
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
