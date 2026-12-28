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
 * workspace, so the plugin keeps the schema that this returns.
 *
 * Node-only (lives under `host/`). Must not be imported from anything
 * that ships in worker bundles.
 */
import { pathToFileURL } from 'node:url';
import type { AppEnvSchema } from '../runtime/env/public.ts';
import { aliasHint } from './alias-hint.ts';

let loadCounter = 0;
/** Files load one after another: `defineEnv` doesn't tell which file called it. */
let lastLoad: Promise<unknown> = Promise.resolve();

/** The schema of each env.ts that was loaded before. */
const schemas = new Map<string, AppEnvSchema | null>();

/**
 * Loads an app's env.ts and returns its schema, or null when there is none.
 *
 * Node runs a file that env.ts imports only once, so a schema declared in one isn't registered
 * again when the config loads again. It is then the schema that this env.ts had before, or the
 * registered one when another app of the workspace loaded the shared file first.
 */
export function loadUserEnvFile(envFile: string): Promise<AppEnvSchema | null> {
  const load = lastLoad.then(async () => {
    const { _getRegisteredSchema, _readSchemaFrom } = await import('../runtime/env/public.ts');
    const schema =
      (await _readSchemaFrom(() => importEnvFile(envFile))) ??
      schemas.get(envFile) ??
      _getRegisteredSchema();
    schemas.set(envFile, schema);
    return schema;
  });
  lastLoad = load.catch(() => undefined);
  return load;
}

async function importEnvFile(envFile: string): Promise<void> {
  // Counter + timestamp so back-to-back HMR reloads in the same millisecond
  // still produce distinct URLs (Node's ESM loader caches by URL).
  const url = pathToFileURL(envFile).href + `?t=${Date.now()}-${++loadCounter}`;
  try {
    await import(/* @vite-ignore */ url);
  } catch (err) {
    const base = `env: Failed to load '${envFile}': '${(err as Error).message}'.`;
    const hint = aliasHint(err, 'env.ts');
    // oxlint-disable-next-line preserve-caught-error -- User env modules can throw errors carrying environment values.
    throw new Error(hint ? `${base}\n\n${hint}` : base);
  }
}
