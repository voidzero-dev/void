import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'pathslash';
import { readConfig } from '../config.ts';
import { resolveProjectPaths } from '../project-paths.ts';
import { discoverSchema, schemaSpecifier } from './discover.ts';

type DrizzleDialect = 'sqlite' | 'postgresql' | 'mysql';

/** drizzle-kit `generate` needs a URL but never connects. */
export const PLACEHOLDER_DB_URL: Record<DrizzleDialect, string> = {
  sqlite: ':memory:',
  postgresql: 'postgresql://dummy',
  mysql: 'mysql://dummy',
};

/** The config file name Void writes. drizzle-kit 1.0 cannot load a JSON config. */
export const DRIZZLE_CONFIG_FILE = 'drizzle.config.mjs';
/** The file older CLIs wrote. It is removed, because drizzle-kit 1.0 cannot load it. */
const LEGACY_DRIZZLE_CONFIG_FILE = 'drizzle.config.json';

/**
 * Write a temporary drizzle-kit config, by default to `.void/drizzle.config.mjs`.
 * Schema and migration paths are relative to the project root: drizzle-kit
 * resolves them against its working directory, and `void db` always runs it
 * with `cwd` set to the project root, so the config file itself may live
 * anywhere (see `outDir`). The module default-exports one JSON object, so
 * `readDrizzleConfigFile` can read it back without running it.
 *
 * @param options.outDir Directory for the config file. When set, the file is
 *   written readable by the owner only.
 * @returns Absolute path to the written config file.
 */
export function writeDrizzleConfig(
  root: string,
  dbPath: string,
  dialect: DrizzleDialect = 'sqlite',
  options?: { additionalSchemas?: Array<string>; outDir?: string },
): string {
  const projectConfig = readConfig(root);
  const paths = resolveProjectPaths(root, projectConfig);
  const schema = discoverSchema(root, paths);
  const schemaPaths = [
    ...(schema ? [schemaSpecifier(schema, root)] : []),
    ...(options?.additionalSchemas ?? []).map((path) => `./${relative(root, path)}`),
  ];
  if (schemaPaths.length === 0) {
    throw new Error(
      `db: No Drizzle schema found. Create ${paths.sourceRelative('db/schema.ts')} or run \`void gen model <name>\`.`,
    );
  }

  const outDir = options?.outDir ?? join(root, '.void');
  mkdirSync(outDir, { recursive: true });

  const config = {
    dialect,
    schema: schemaPaths.length === 1 ? schemaPaths[0] : schemaPaths,
    out: `./${relative(root, paths.migrationsDir)}`,
    dbCredentials: { url: dbPath },
  };

  const configPath = join(outDir, DRIZZLE_CONFIG_FILE);
  writeFileSync(
    configPath,
    `${CONFIG_PREFIX}${JSON.stringify(config, null, 2)}${CONFIG_SUFFIX}`,
    options?.outDir ? { mode: 0o600 } : undefined,
  );
  if (!options?.outDir) {
    rmSync(join(outDir, LEGACY_DRIZZLE_CONFIG_FILE), { force: true });
  }
  return configPath;
}

const CONFIG_PREFIX = 'export default ';
const CONFIG_SUFFIX = ';\n';

/** A drizzle-kit config that `writeDrizzleConfig` wrote: a plain JSON object. */
export type WrittenDrizzleConfig = Record<string, unknown>;

/** Read back a config written by `writeDrizzleConfig`, or a legacy JSON one. */
export function readDrizzleConfigFile(path: string): WrittenDrizzleConfig {
  let text = readFileSync(path, 'utf8');
  if (text.startsWith(CONFIG_PREFIX)) {
    text = text.slice(CONFIG_PREFIX.length).trimEnd();
    if (text.endsWith(';')) {
      text = text.slice(0, -1);
    }
  }
  const config: unknown = JSON.parse(text);
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`db: ${path} does not hold a drizzle-kit config object.`);
  }
  return Object.fromEntries(Object.entries(config));
}

/** The `dbCredentials.url` of a written drizzle-kit config, when it is a string. */
function readConfigUrl(config: WrittenDrizzleConfig): string | undefined {
  const credentials = config.dbCredentials;
  if (credentials === null || typeof credentials !== 'object' || !('url' in credentials)) {
    return undefined;
  }
  return typeof credentials.url === 'string' ? credentials.url : undefined;
}

const noop = () => {};

/**
 * Run `run` with a drizzle-kit config that holds a real database URL, kept
 * out of the project directory (the dev server can serve files under it).
 * The config lives in a private temp directory that is removed afterwards.
 *
 * Older CLI versions wrote such URLs to `.void/drizzle.config.json`; a
 * project config left there with one is removed first.
 *
 * A no-op SIGINT listener stays installed while `run` executes: Drizzle
 * Studio is stopped with Ctrl-C, and without a listener Node would exit on
 * the signal before `finally` removes the directory.
 */
export function withPrivateDrizzleConfig<T>(
  root: string,
  dbUrl: string,
  dialect: DrizzleDialect,
  run: (configPath: string) => T,
): T {
  removeProjectDrizzleConfigWithUrl(root);
  const dir = mkdtempSync(join(tmpdir(), 'void-drizzle-'));
  process.on('SIGINT', noop);
  try {
    const configPath = writeDrizzleConfig(root, dbUrl, dialect, { outDir: dir });
    return run(configPath);
  } finally {
    process.off('SIGINT', noop);
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The CLI now writes only local SQLite paths or placeholder URLs to the
 * project's `.void` config, so any other URL there is a real one.
 */
function removeProjectDrizzleConfigWithUrl(root: string): void {
  for (const file of [DRIZZLE_CONFIG_FILE, LEGACY_DRIZZLE_CONFIG_FILE]) {
    const configPath = join(root, '.void', file);
    let url: unknown;
    try {
      url = readConfigUrl(readDrizzleConfigFile(configPath));
    } catch {
      continue;
    }
    if (
      typeof url === 'string' &&
      url.includes('://') &&
      !Object.values(PLACEHOLDER_DB_URL).includes(url)
    ) {
      rmSync(configPath, { force: true });
    }
  }
}
