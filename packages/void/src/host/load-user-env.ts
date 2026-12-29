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
import { registerHooks } from './register-hooks.ts';

let loadCounter = 0;

/**
 * Files load one after another: `defineEnv` doesn't tell which file called it. Apps of one workspace
 * can have their own copy of Void, but the schema registry is for all.
 */
const LAST_ENV_FILE_LOAD = Symbol.for('void.env.last-file-load');
const loads = globalThis as typeof globalThis & { [LAST_ENV_FILE_LOAD]?: Promise<unknown> };

/** What each env.ts declared, for Bun, which runs a file only once. */
const earlierSchemas = new Map<string, AppEnvSchema>();

/** Loads an app's env.ts and returns its schema, or null when it doesn't declare one. */
export function loadAppEnvSchema(envFile: string): Promise<AppEnvSchema | null> {
  const load = Promise.resolve(loads[LAST_ENV_FILE_LOAD]).then(async () => {
    const { _getRegisteredSchema, _readSchemaFrom } = await import('../runtime/env/public.ts');
    const schema =
      (await _readSchemaFrom(() => runAnew(envFile, (url) => !url.includes('/node_modules/')))) ??
      // It can be in a package that the Vite config or an earlier load of env.ts already ran.
      (await _readSchemaFrom(() => runAnew(envFile, () => true)));
    if (registerHooks) {
      return schema;
    }
    if (schema) {
      earlierSchemas.set(envFile, schema);
    }
    // Another file can have run the one that declares it. With several apps it may be another app's.
    return earlierSchemas.get(envFile) ?? _getRegisteredSchema();
  });
  loads[LAST_ENV_FILE_LOAD] = load.catch(() => undefined);
  return load;
}

/**
 * Runs env.ts again, with the files it imports that `isIncluded` accepts. Node runs a file only once,
 * so a schema in one of those files would be declared for the first load only.
 */
async function runAnew(envFile: string, isIncluded: (url: string) => boolean): Promise<void> {
  const url = envFileUrl(envFile);
  const { search } = new URL(url);
  const hooks = registerHooks?.({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      const again =
        context.parentURL?.endsWith(search) &&
        resolved.url.startsWith('file:') &&
        isIncluded(resolved.url);
      return again ? { ...resolved, url: resolved.url + search } : resolved;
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
