import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isRecord } from '@void/deploy-core';
import { isAbsolute, join, resolve } from 'pathslash';
import { readRootWranglerConfig } from './cli/wrangler.ts';
import { getMiniflareDatabasePath } from './migrations/runner.ts';
import { findViteConfig } from './shared/vite-config.ts';

const LOCAL_D1_STATE_FILE = 'local-d1.json';

type LocalD1PersistState = {
  version: 1;
  projectRoot: string;
  persistRoot: string;
  viteConfig?: { path: string; hash: string };
};

export type LocalD1Target = {
  bindingName: string;
  databaseId: string;
  migrationsTable: string;
  persistRoot: string;
  databasePath: string;
};

/** D1 bindings are not inherited by a named Wrangler environment. */
export function configuredD1Databases(
  config: { env?: unknown; d1_databases?: unknown },
  configPath: string,
  options: { allowMissingEnvironment?: boolean } = {},
): Array<Record<string, unknown>> {
  const environment = process.env.CLOUDFLARE_ENV;
  let settings = config;
  if (environment && isRecord(config.env)) {
    const selected = config.env[environment];
    if (isRecord(selected)) {
      settings = selected;
    } else if (!options.allowMissingEnvironment) {
      throw new Error(`Cloudflare environment ${environment} is not configured.`);
    }
  }
  const rawDatabases = settings.d1_databases;
  if (rawDatabases === undefined) {
    return [];
  }
  if (!Array.isArray(rawDatabases)) {
    throw new Error(`db: cannot read ${configPath}: "d1_databases" must be an array.`);
  }
  if (
    rawDatabases.some(
      (entry) =>
        entry === null ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        typeof (entry as Record<string, unknown>).binding !== 'string' ||
        (entry as Record<string, unknown>).binding === '',
    )
  ) {
    throw new Error(
      `db: cannot read ${configPath}: every "d1_databases" entry needs a non-empty binding.`,
    );
  }

  return rawDatabases as Array<Record<string, unknown>>;
}

function readConfiguredDatabase(
  root: string,
  bindingName: string,
): Record<string, unknown> | undefined {
  let rootConfig: ReturnType<typeof readRootWranglerConfig>;
  try {
    rootConfig = readRootWranglerConfig(root);
  } catch (error) {
    throw new Error(`db: cannot read malformed Wrangler configuration in ${root}.`, {
      cause: error,
    });
  }
  if (!rootConfig) {
    return undefined;
  }
  const { configPath, config } = rootConfig;
  const matches = configuredD1Databases(config, configPath).filter(
    (entry) => entry.binding === bindingName,
  );
  if (matches.length > 1) {
    throw new Error(
      `db: cannot select local D1 database: binding ${JSON.stringify(bindingName)} is declared ` +
        `${matches.length} times in ${configPath}.`,
    );
  }
  return matches[0];
}

function statePath(root: string): string {
  return join(root, '.void', LOCAL_D1_STATE_FILE);
}

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Record the persistence directory selected by voidPlugin({ persistTo }). The binding and
 * database ID are deliberately not cached: CLI commands always reread Wrangler configuration.
 */
export function writeLocalD1PersistState(root: string, persistTo: string | undefined): void {
  const path = statePath(root);
  if (persistTo === undefined) {
    rmSync(path, { force: true });
    return;
  }

  const projectRoot = resolve(root);
  const viteConfigPath = findViteConfig(projectRoot);
  const state: LocalD1PersistState = {
    version: 1,
    projectRoot,
    persistRoot: isAbsolute(persistTo) ? persistTo : resolve(projectRoot, persistTo),
    ...(viteConfigPath
      ? {
          viteConfig: {
            path: viteConfigPath,
            hash: hashFile(viteConfigPath),
          },
        }
      : {}),
  };
  mkdirSync(join(projectRoot, '.void'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

function readLocalD1PersistState(root: string): LocalD1PersistState | undefined {
  const path = statePath(root);
  if (!existsSync(path)) {
    return undefined;
  }

  let state: LocalD1PersistState;
  try {
    state = JSON.parse(readFileSync(path, 'utf8')) as LocalD1PersistState;
  } catch {
    throw new Error(
      `db: local D1 state in ${path} is invalid. Start the dev server to refresh it.`,
    );
  }
  const projectRoot = resolve(root);
  if (
    state.version !== 1 ||
    state.projectRoot !== projectRoot ||
    typeof state.persistRoot !== 'string' ||
    state.persistRoot.length === 0
  ) {
    throw new Error(`db: local D1 state in ${path} is stale. Start the dev server to refresh it.`);
  }
  if (state.viteConfig) {
    const { path: configPath, hash } = state.viteConfig;
    if (!existsSync(configPath) || hashFile(configPath) !== hash) {
      throw new Error(
        `db: voidPlugin persistence configuration changed since the local D1 state was written. ` +
          'Start the dev server to refresh it before using `void db`.',
      );
    }
  }
  return state;
}

/**
 * Matches the folder Miniflare keeps local data in, for `server.watch.ignored`. Vite would report
 * each write there to its plugins as a changed file, and a plugin can reload the page for that.
 *
 * It leaves the rest of `persistTo` watched, because that can be a folder with source files, such as
 * `.`. It's a function because the watcher turns the backslashes that escape a glob into slashes.
 */
export function localDataMatcher(persistRoot: string): (path: string) => boolean {
  const data = join(persistRoot, 'v3');
  return (path) => path === data || path.startsWith(`${data}/`);
}

export function resolveLocalD1Target(
  root: string,
  options: {
    bindingName?: string;
    defaultPersistRoot?: string;
    persistRoot?: string;
    readPersistState?: boolean;
  } = {},
): LocalD1Target {
  const projectRoot = resolve(root);
  const bindingName = options.bindingName ?? 'DB';
  const state = options.readPersistState ? readLocalD1PersistState(projectRoot) : undefined;
  const selectedPersistRoot =
    options.persistRoot ??
    state?.persistRoot ??
    options.defaultPersistRoot ??
    join(projectRoot, '.void');
  const persistRoot = isAbsolute(selectedPersistRoot)
    ? selectedPersistRoot
    : resolve(projectRoot, selectedPersistRoot);
  const binding = readConfiguredDatabase(projectRoot, bindingName);
  // Miniflare prefers the preview ID when one is set.
  const databaseId =
    [binding?.preview_database_id, binding?.database_id, binding?.binding].find(
      (value): value is string => typeof value === 'string' && value.length > 0,
    ) ?? 'local';

  return {
    bindingName,
    databaseId,
    migrationsTable:
      typeof binding?.migrations_table === 'string' && binding.migrations_table.length > 0
        ? binding.migrations_table
        : 'd1_migrations',
    persistRoot,
    databasePath: getMiniflareDatabasePath(persistRoot, databaseId),
  };
}
