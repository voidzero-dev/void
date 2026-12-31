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
import nodeModule from 'node:module';
import { pathToFileURL } from 'node:url';
import type { AppEnvSchema } from '../runtime/env/public.ts';
import { aliasHint } from './alias-hint.ts';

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
 * it ran before. Without the schema, a build can't tell that browser code reads a server variable.
 * So the last schema of the same env.ts stays.
 */
export function loadAppEnvSchema(envFile: string): Promise<AppEnvSchema | null> {
  const load = Promise.resolve(shared[LAST_ENV_FILE_LOAD]).then(async () => {
    const { _getRegisteredSchema, _readSchemaFrom } = await import('../runtime/env/public.ts');
    const declared = (await _readSchemaFrom(() => runAnew(envFile))) ?? schemas.get(envFile);
    // The Vite config can have run the file that declares it.
    const schema = declared ?? _getRegisteredSchema();
    if (!schema) {
      return null;
    }
    if (!declared && [...schemas.values()].includes(schema)) {
      throw new Error(
        `env: '${envFile}' didn't call defineEnv(), and another app in this process did. Call defineEnv() in this file itself. If the app has no variables, call defineEnv({}).`,
      );
    }
    schemas.set(envFile, schema);
    return schema;
  });
  shared[LAST_ENV_FILE_LOAD] = load.catch(() => undefined);
  return load;
}

/**
 * Runs env.ts again, with the app's ES modules that it imports. Node runs a file only once, so a second
 * app that uses the same schema file would declare nothing. CommonJS files and packages don't run again.
 */
async function runAnew(envFile: string): Promise<void> {
  const url = envFileUrl(envFile);
  const { search } = new URL(url);
  // Bun has no `registerHooks`, and an import of the name itself would fail there.
  const { registerHooks } = nodeModule as Partial<typeof nodeModule>;
  const hooks = registerHooks?.({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      return context.parentURL?.endsWith(search) &&
        resolved.url.startsWith('file:') &&
        !resolved.url.includes('/node_modules/')
        ? { ...resolved, url: resolved.url + search }
        : resolved;
    },
  });
  try {
    await importEnvFile(envFile, url);
  } finally {
    hooks?.deregister();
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
