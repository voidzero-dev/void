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
import { pathToFileURL } from 'node:url';
import type { AppEnvSchema } from '../runtime/env/public.ts';
import { aliasHint } from './alias-hint.ts';

let loadCounter = 0;

/** Apps of one workspace can have their own copy of Void, but the schema registry is for all. */
const ENV_FILE_LOADS = Symbol.for('void.env.file-loads');
type EnvFileLoads = {
  /** Files load one after another: `defineEnv` doesn't tell which file called it. */
  last: Promise<unknown>;
  /** The schema of each env.ts that was loaded before. */
  schemas: Map<string, AppEnvSchema | null>;
};
const loadsGlobal = globalThis as typeof globalThis & { [ENV_FILE_LOADS]?: EnvFileLoads };
const loads: EnvFileLoads = (loadsGlobal[ENV_FILE_LOADS] ??= {
  last: Promise.resolve(),
  schemas: new Map(),
});

/**
 * Several apps import the file that calls `defineEnv()`. Node runs it for the first app only, so
 * nothing says which of the registered schemas the other apps mean.
 */
export class SharedEnvSchemaError extends Error {
  constructor(envFile: string) {
    super(
      `env: '${envFile}' doesn't call defineEnv(), and another app already has a schema. ` +
        'If apps share a file, export only the fields from it, and call defineEnv() in the env.ts of each app.',
    );
  }
}

/**
 * Loads an app's env.ts and returns its schema, or null when there is none.
 *
 * Node runs a file that env.ts imports only once, so a schema declared in one isn't registered
 * again when the config loads again. It is then the schema that this env.ts had before.
 */
export function loadAppEnvSchema(envFile: string): Promise<AppEnvSchema | null> {
  const load = loads.last.then(async () => {
    const { _getRegisteredSchema, _readSchemaFrom } = await import('../runtime/env/public.ts');
    const { schemas } = loads;
    let schema = (await _readSchemaFrom(() => loadUserEnvFile(envFile))) ?? schemas.get(envFile);
    if (schema === undefined) {
      // For one app, something else has imported the shared file first, such as void.config.ts.
      schema = _getRegisteredSchema();
      if (schema && schemas.size > 0) {
        throw new SharedEnvSchemaError(envFile);
      }
    }
    schemas.set(envFile, schema);
    return schema;
  });
  loads.last = load.catch(() => undefined);
  return load;
}

/** Runs env.ts, which registers its schema. For a process with one app, such as the CLI. */
export async function loadUserEnvFile(envFile: string): Promise<void> {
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
