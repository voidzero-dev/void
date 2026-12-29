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
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AppEnvSchema } from '../runtime/env/public.ts';
import { aliasHint } from './alias-hint.ts';
import { registerHooks } from './register-hooks.ts';

let loadCounter = 0;

/**
 * Files load one after another: `defineEnv` doesn't tell which file called it. Apps of one workspace
 * can have their own copy of Void, but the schema registry is for all.
 */
const LAST_ENV_FILE_LOAD = Symbol.for('void.env.last-file-load');
/** The last schema that each env.ts declared. */
const ENV_FILE_SCHEMAS = Symbol.for('void.env.file-schemas');
const shared = globalThis as typeof globalThis & {
  [LAST_ENV_FILE_LOAD]?: Promise<unknown>;
  [ENV_FILE_SCHEMAS]?: Map<string, AppEnvSchema>;
};
const schemas = (shared[ENV_FILE_SCHEMAS] ??= new Map<string, AppEnvSchema>());

/**
 * Loads an app's env.ts and returns its schema, or null when no file has declared one.
 *
 * A load that declares nothing doesn't show that the app has no schema: Node can skip a file that
 * it ran before. Without the schema, a build would put server values into the browser's code.
 * So the last schema of the same env.ts stays.
 */
export function loadAppEnvSchema(envFile: string): Promise<AppEnvSchema | null> {
  const load = Promise.resolve(shared[LAST_ENV_FILE_LOAD]).then(async () => {
    const { _getRegisteredSchema, _readSchemaFrom } = await import('../runtime/env/public.ts');
    let schema =
      (await _readSchemaFrom(() => runAnew(envFile, (url) => !url.includes('/node_modules/')))) ??
      schemas.get(envFile) ??
      // It can be in a package that the Vite config or another app's env.ts already ran.
      (await _readSchemaFrom(() => runAnew(envFile, () => true)));
    if (!schema) {
      // The Vite config can have run the file that declares it.
      schema = _getRegisteredSchema();
      if (!schema) {
        return null;
      }
      if ([...schemas.values()].includes(schema)) {
        throw new Error(
          `env: '${envFile}' didn't call defineEnv(), and another app in this process did. Call defineEnv() in this file itself. If the app has no variables, call defineEnv({}).`,
        );
      }
    }
    schemas.set(envFile, schema);
    return schema;
  });
  shared[LAST_ENV_FILE_LOAD] = load.catch(() => undefined);
  return load;
}

const require = createRequire(import.meta.url);

/** The CommonJS files that env.ts files loaded. Node keeps them by path, so a new URL doesn't rerun them. */
const commonJsFiles = new Set<string>();

/**
 * Runs env.ts again, with the files it loads that `isIncluded` accepts. Node runs a file only once, so
 * a second app that uses the same schema file would declare nothing. An ES module that a CommonJS file
 * requires can't run again.
 */
async function runAnew(envFile: string, isIncluded: (url: string) => boolean): Promise<void> {
  const url = envFileUrl(envFile);
  const { search } = new URL(url);
  for (const path of commonJsFiles) {
    if (isIncluded(pathToFileURL(path).href)) {
      delete require.cache[path];
    }
  }
  const earlier = new Set(Object.keys(require.cache));
  const hooks = registerHooks?.({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      const isEnvFile = resolved.url.endsWith(search);
      const again =
        (isEnvFile || context.parentURL?.endsWith(search)) &&
        resolved.url.startsWith('file:') &&
        isIncluded(resolved.url);
      if (!again) {
        return resolved;
      }
      const path = fileURLToPath(resolved.url);
      if (commonJsFiles.has(path)) {
        // `import()` doesn't run `schema.cjs` again for `module.exports = require('./schema.cjs')`.
        require(path);
      }
      return isEnvFile ? resolved : { ...resolved, url: resolved.url + search };
    },
  });
  try {
    await importEnvFile(envFile, url);
  } finally {
    hooks?.deregister();
    for (const path of Object.keys(require.cache)) {
      if (!earlier.has(path)) {
        commonJsFiles.add(path);
      }
    }
  }
}

/** Runs env.ts, which registers its schema. For a process with one app, such as the CLI. */
export async function loadUserEnvFile(envFile: string): Promise<void> {
  await importEnvFile(envFile, envFileUrl(envFile));
}

/** A URL that Node hasn't loaded env.ts from yet. */
function envFileUrl(envFile: string): string {
  // Counter + timestamp so back-to-back HMR reloads in the same millisecond
  // still produce distinct URLs (Node's ESM loader caches by URL).
  return pathToFileURL(envFile).href + `?t=${Date.now()}-${++loadCounter}`;
}

async function importEnvFile(envFile: string, url: string): Promise<void> {
  try {
    await import(/* @vite-ignore */ url);
  } catch (err) {
    const base = `env: Failed to load '${envFile}': '${(err as Error).message}'.`;
    const hint = aliasHint(err, 'env.ts');
    // oxlint-disable-next-line preserve-caught-error -- User env modules can throw errors carrying environment values.
    throw new Error(hint ? `${base}\n\n${hint}` : base);
  }
}
