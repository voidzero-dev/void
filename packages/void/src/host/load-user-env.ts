/**
 * Loader for the user's `env.ts`.
 *
 * Uses Node's native `import()` (type-stripping is on by default in the
 * supported Node version), so only relative imports and bare package
 * specifiers resolve. tsconfig path aliases (`@/foo`, `~/foo`) are NOT
 * supported — if the user writes one, we detect the resulting resolution
 * error and re-throw with guidance pointing at the offending specifier.
 *
 * Side-effect contract: loading the file evaluates the user's `defineEnv`
 * call, which registers the schema in the singleton state in
 * `runtime/env/public.ts`. The CLI, which loads one app, reads it from there.
 * A Vite process can hold several apps, such as the projects of a Vitest
 * workspace, so the plugin keeps what `loadAppEnvSchema()` returns.
 *
 * Node-only (lives under `host/`). Must not be imported from anything
 * that ships in worker bundles.
 */
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { types } from 'node:util';
import type { AppEnvSchema } from '../runtime/env/public.ts';
import { aliasHint } from './alias-hint.ts';
import { registerHooks } from './register-hooks.ts';

let loadCounter = 0;

/**
 * Files load one after another: `defineEnv` doesn't tell which file called it. Apps of one workspace
 * can have their own copy of Void, but the schema registry is for all.
 */
const LAST_ENV_FILE_LOAD = Symbol.for('void.env.last-file-load');
const loads = globalThis as typeof globalThis & { [LAST_ENV_FILE_LOAD]?: Promise<unknown> };

const require = createRequire(import.meta.url);

/** The last schema that each env.ts declared, for a load that can't run all of its files again. */
const lastSchemas = new Map<string, AppEnvSchema>();

/** Loads an app's env.ts and returns its schema, or null when it doesn't declare one. */
export function loadAppEnvSchema(envFile: string): Promise<AppEnvSchema | null> {
  const load = Promise.resolve(loads[LAST_ENV_FILE_LOAD]).then(async () => {
    const { _getRegisteredSchema, _readSchemaFrom } = await import('../runtime/env/public.ts');
    let ranAll = false;
    const readSchema = (isIncluded: (url: string) => boolean) =>
      _readSchemaFrom(async () => {
        ranAll = await runAnew(envFile, isIncluded);
      });
    const schema =
      (await readSchema((url) => !url.includes('/node_modules/'))) ??
      // It can be in a package that the Vite config or an earlier load of env.ts already ran.
      (await readSchema(() => true));
    if (schema) {
      lastSchemas.set(envFile, schema);
      return schema;
    }
    // A file that didn't run again can be the one that declares it. Without a schema, a build would
    // put server values into the browser's code. With several apps it may be another app's.
    return ranAll ? null : (lastSchemas.get(envFile) ?? _getRegisteredSchema());
  });
  loads[LAST_ENV_FILE_LOAD] = load.catch(() => undefined);
  return load;
}

/**
 * Runs env.ts again, with the files it imports that `isIncluded` accepts. Node runs a file only once,
 * so a schema in one of those files would be declared for the first load only.
 *
 * Returns whether all of them ran. Bun runs an imported file once, and Node an ES module that a
 * CommonJS file requires.
 */
async function runAnew(envFile: string, isIncluded: (url: string) => boolean): Promise<boolean> {
  // Node and Bun keep files by their real path.
  const file = realpathSync(envFile);
  const url = envFileUrl(file);
  const { search } = new URL(url);
  const files = new Set([pathToFileURL(file).href]);
  const hooks = registerHooks?.({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      const { parentURL = '' } = context;
      const isImport = parentURL.endsWith(search);
      const again =
        (isImport || files.has(parentURL)) &&
        resolved.url.startsWith('file:') &&
        isIncluded(resolved.url);
      if (!again) {
        return resolved;
      }
      if (!files.has(resolved.url)) {
        files.add(resolved.url);
        const path = fileURLToPath(resolved.url);
        if (isImport) {
          requireAnew(path, isIncluded);
        } else {
          forgetCommonJs(path, isIncluded);
        }
      }
      return { ...resolved, url: resolved.url + search };
    },
  });
  try {
    await wrapEnvFileError(envFile, async () => {
      requireAnew(file, isIncluded);
      await import(/* @vite-ignore */ url);
    });
  } finally {
    hooks?.deregister();
  }
  return hooks !== undefined && ![...files].some(isRequiredEsModule);
}

const isRequiredEsModule = (url: string): boolean =>
  types.isModuleNamespaceObject(require.cache[fileURLToPath(url)]?.exports);

/**
 * Runs a CommonJS file again if Node has run it. `import()` can't: for a file that Node forgot, it can
 * return the exports of `module.exports = require('./schema.cjs')` without running `schema.cjs`.
 */
function requireAnew(path: string, isIncluded: (url: string) => boolean): void {
  if (require.cache[path]) {
    forgetCommonJs(path, isIncluded);
    require(path);
  }
}

/** Node keeps CommonJS files by path, so a new URL doesn't run them again. */
function forgetCommonJs(path: string, isIncluded: (url: string) => boolean): void {
  const module = require.cache[path];
  if (!module || !isIncluded(pathToFileURL(path).href)) {
    return;
  }
  delete require.cache[path];
  for (const { filename } of module.children) {
    forgetCommonJs(filename, isIncluded);
  }
}

/** Runs env.ts, which registers its schema. For a process with one app, such as the CLI. */
export async function loadUserEnvFile(envFile: string): Promise<void> {
  await wrapEnvFileError(envFile, async () => {
    await import(/* @vite-ignore */ envFileUrl(envFile));
  });
}

/** A URL that Node hasn't loaded env.ts from yet. */
function envFileUrl(envFile: string): string {
  // Counter + timestamp so back-to-back HMR reloads in the same millisecond
  // still produce distinct URLs (Node's ESM loader caches by URL).
  return pathToFileURL(envFile).href + `?t=${Date.now()}-${++loadCounter}`;
}

async function wrapEnvFileError(envFile: string, load: () => Promise<void>): Promise<void> {
  try {
    await load();
  } catch (err) {
    const base = `env: Failed to load '${envFile}': '${(err as Error).message}'.`;
    const hint = aliasHint(err, 'env.ts');
    // oxlint-disable-next-line preserve-caught-error -- User env modules can throw errors carrying environment values.
    throw new Error(hint ? `${base}\n\n${hint}` : base);
  }
}
