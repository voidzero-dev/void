import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { dirname, join, relative } from 'pathslash';
import { aliasHint } from './host/alias-hint.ts';

export const LEGACY_CONFIG_FILE = 'void.json';
export const TYPED_CONFIG_FILE = 'void.config.ts';

export type LoadedVoidConfig = { source: string; value: unknown };

type EvaluatedConfig = {
  env: string;
  sources: Array<readonly [file: string, source: string | null]>;
  value: unknown;
};

const DEPENDENCY_PATH = /(?:^|\/)node_modules\//;
const requireCache = createRequire(import.meta.url).cache;

// Vite resolves the config once per environment during a build, and each resolution reads
// void.config.ts about twenty times, so evaluating it every time costs tens of milliseconds.
const evaluatedConfigs = new Map<string, EvaluatedConfig>();

/** The file to name in messages about a project's settings. Only legacy projects use JSON. */
export function getConfigFileName(root: string): string {
  return existsSync(join(root, LEGACY_CONFIG_FILE)) ? LEGACY_CONFIG_FILE : TYPED_CONFIG_FILE;
}

/** Evaluate a TypeScript config without requiring Void to be installed in the target project. */
// oxlint-disable-next-line quality/no-unknown-returns -- Callers validate the project's default export after loading it.
export function loadTypedVoidConfigFile(path: string): unknown {
  return evaluateTypedConfig(path, false);
}

// oxlint-disable-next-line quality/no-unknown-returns -- Callers validate the project's default export after loading it.
function evaluateTypedConfig(path: string, moduleCache: boolean): unknown {
  const sourceEntry = fileURLToPath(new URL('./config-entry.ts', import.meta.url));
  const configEntry = existsSync(sourceEntry)
    ? sourceEntry
    : fileURLToPath(import.meta.resolve('void/config'));
  // Transpiling costs about 50ms the first time in a process and a few more on each later load,
  // so keep the transpiled source, keyed by the content of each file. It lives in the
  // project's own node_modules, never in a shared temporary directory.
  const nodeModules = join(dirname(path), 'node_modules');
  const jiti = createJiti(import.meta.url, {
    fsCache: existsSync(nodeModules) ? join(nodeModules, '.cache', 'void', 'config') : false,
    moduleCache,
    interopDefault: false,
    alias: { 'void/config': configEntry },
  });
  const module = jiti(path) as { default?: unknown };
  if (!Object.hasOwn(module, 'default')) {
    throw new Error('expected a default export');
  }
  return module.default;
}

function readSource(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function isCurrent(evaluated: EvaluatedConfig, env: string): boolean {
  return (
    evaluated.env === env &&
    evaluated.sources.every(([file, source]) => readSource(file) === source)
  );
}

// oxlint-disable-next-line quality/no-unknown-returns -- Callers validate the project's default export after loading it.
function loadTypedVoidConfig(path: string): unknown {
  const env = JSON.stringify(process.env);
  const cached = evaluatedConfigs.get(path);
  if (cached && isCurrent(cached, env)) {
    return structuredClone(cached.value);
  }
  evaluatedConfigs.delete(path);

  // jiti's module cache is the only record of the project files the config imports. Remove
  // every module it added so that the next evaluation reads them from disk again. Judge
  // dependencies by their path below the project, which may itself be inside node_modules.
  const root = dirname(path);
  const loadedBefore = new Set(Object.keys(requireCache));
  const sources: Array<readonly [file: string, source: string | null]> = [[path, readSource(path)]];
  let value: unknown;
  try {
    value = evaluateTypedConfig(path, true);
  } finally {
    for (const file of Object.keys(requireCache)) {
      if (loadedBefore.has(file)) {
        continue;
      }
      delete requireCache[file];
      const projectPath = relative(root, file);
      if (projectPath !== TYPED_CONFIG_FILE && !DEPENDENCY_PATH.test(projectPath)) {
        sources.push([file, readSource(file)]);
      }
    }
  }

  try {
    evaluatedConfigs.set(path, { env, sources, value: structuredClone(value) });
  } catch {
    // A config holding values that cannot be copied, such as functions, is evaluated on every load.
  }
  return value;
}

/** Load project-authored configuration before runtime validation. */
export function loadVoidConfig(root: string): LoadedVoidConfig | null {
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
      return { source: TYPED_CONFIG_FILE, value: loadTypedVoidConfig(typedPath) };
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
