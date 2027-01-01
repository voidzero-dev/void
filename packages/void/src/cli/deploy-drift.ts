import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'pathslash';
import { findDeployedAuthSchemas } from '../codegen/prepare.ts';
import type { DatabaseDialect } from '../config.ts';
import { PLACEHOLDER_DB_URL, writeDrizzleConfig } from '../drizzle/config.ts';
import { discoverSchema } from '../drizzle/discover.ts';
import { readSchemaSqliteTriggers } from '../drizzle/schema-triggers.ts';
import {
  MANAGED_TRIGGER_MARKER,
  planSqliteTriggerChanges,
  readSqliteTriggers,
} from '../drizzle/sqlite-triggers.ts';
import type { SqliteTriggerDefinition } from '../drizzle/sqlite-triggers.ts';
import { collectMigrations, mergedMigrationsHint } from '../migrations/collect.ts';
import { openMigrationValidationDatabase } from '../migrations/sqlite-validation.ts';
import { listDrizzleArtifacts } from '../migrations/validate.ts';
import { readProjectPaths } from '../project-paths.ts';
import { buildEnv } from '../shared/untrusted-env.ts';
import { getErrorMessage } from './output.ts';
import { drizzleKitBin } from './yarn-pnp.ts';

/** How drizzle-kit fails when it has a question and nobody can answer. */
const DRIZZLE_NEEDS_TTY = 'Interactive prompts require a TTY';

/** A check takes seconds, so an older folder is left from one that was killed. */
const STALE_CHECK_MS = 60 * 60 * 1000;

export function hasDeploySchemaDrift(root: string, dialect: DatabaseDialect): boolean {
  const additionalSchemas = findDeployedAuthSchemas(root);
  const paths = readProjectPaths(root);
  if (!discoverSchema(root, paths) && !additionalSchemas) {
    return false;
  }

  let driftRoot: string | undefined;
  try {
    driftRoot = mkDeployDriftCheckRoot(root);
    // drizzle-kit runs in the app, like `void db generate`, and writes only to its `out` folder.
    // That is a copy, so the app's migrations stay untouched.
    const migrationsDir = join(driftRoot, 'migrations');
    // Written from the contents, because a copied link would still lead to the app's files.
    const before = snapshotDir(paths.migrationsDir);
    for (const [name, content] of Object.entries(before)) {
      const file = join(migrationsDir, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    const driftConfigPath = writeDrizzleConfig(root, PLACEHOLDER_DB_URL[dialect], dialect, {
      additionalSchemas,
      migrationsDir,
      outDir: driftRoot,
    });

    const output = runDrizzleKitGenerate(root, driftConfigPath);
    const after = snapshotDir(migrationsDir);
    const snapshotsEqual = migrationSnapshotsEqual(before, after);

    if (snapshotsEqual && !output.includes('No schema changes, nothing to migrate')) {
      throw new Error(output || 'drizzle-kit generate finished without reporting schema status.');
    }

    // The app's migrations match the copy's when the snapshots are equal.
    return !snapshotsEqual || (dialect === 'sqlite' && hasSqliteTriggerDrift(root));
  } catch (error) {
    // drizzle-kit asks whether a column or table was renamed only when the schema changed.
    if (getErrorMessage(error).includes(DRIZZLE_NEEDS_TTY)) {
      return true;
    }
    throw new Error(formatDeploySchemaDriftCheckError(root, error), { cause: error });
  } finally {
    if (driftRoot !== undefined) {
      rmSync(driftRoot, { recursive: true, force: true });
    }
  }
}

/**
 * Whether the schema's triggers differ from the ones the migration history creates. The schema
 * loads in a child without credentials, like drizzle-kit above.
 */
function hasSqliteTriggerDrift(root: string): boolean {
  const declared = readSchemaSqliteTriggers(root, buildEnv());
  const migrations = collectMigrations(readProjectPaths(root).migrationsDir);
  // An app that declares no triggers and never generated one has nothing to compare, so it
  // doesn't need its history to replay.
  if (
    declared.length === 0 &&
    !migrations.some((migration) => migration.sql.includes(MANAGED_TRIGGER_MARKER))
  ) {
    return false;
  }
  const db = openMigrationValidationDatabase(migrations);
  let stored: Array<SqliteTriggerDefinition>;
  try {
    stored = readSqliteTriggers(db);
  } finally {
    db.close();
  }
  const plan = planSqliteTriggerChanges({ stored, declared, tableSql: '', setAside: [] });
  return plan.drops.length > 0 || plan.creates.length > 0;
}

function runDrizzleKitGenerate(root: string, configPath: string): string {
  const result = spawnSync(process.execPath, [drizzleKitBin, 'generate', '--config', configPath], {
    cwd: root,
    encoding: 'utf8',
    // drizzle-kit runs project code, so it gets no credentials.
    env: buildEnv(),
  });
  const stderr = (result.stderr ?? '').trim();
  const stdout = (result.stdout ?? '').trim();
  const output = [stderr, stdout].filter(Boolean).join('\n').trim();

  if (result.error) {
    throw result.error;
  }
  if (stderr) {
    throw new Error(output);
  }
  if (result.status !== 0) {
    throw new Error(output || `drizzle-kit generate exited with code ${result.status}.`);
  }

  return output;
}

export function getDeploySchemaDriftMessage(root: string): string {
  const migrationsDir = readProjectPaths(root).migrationsDir;
  // Hand-written SQL with no Drizzle journal or snapshot: Drizzle diffs the schema
  // against nothing, so `void db generate` would emit a migration that recreates
  // tables the existing SQL already creates (and fails the fresh-database replay).
  if (
    collectMigrations(migrationsDir).length > 0 &&
    !existsSync(join(migrationsDir, 'meta', '_journal.json')) &&
    listDrizzleArtifacts(migrationsDir).length === 0
  ) {
    const dir = `${relative(root, migrationsDir)}/`;
    return [
      `Missing Drizzle metadata in ${dir}.`,
      'See https://void.cloud/guide/database#hand-written-migrations',
      mergedMigrationsHint(relative(root, migrationsDir)),
    ].join('\n');
  }

  return [
    `Schema drift detected between your Drizzle schema and ${relative(root, migrationsDir)}/.`,
    'Run `void db generate`, review the generated migration, commit it yourself, then deploy.',
    mergedMigrationsHint(relative(root, migrationsDir)),
  ].join('\n');
}

function formatDeploySchemaDriftCheckError(root: string, error: unknown): string {
  const detail = getErrorMessage(error);
  return [
    'Failed to check Drizzle schema drift.',
    'Run `void db generate` locally, fix any reported issues, review the generated migration, commit it yourself, then deploy.',
    mergedMigrationsHint(relative(root, readProjectPaths(root).migrationsDir)),
    ...(detail ? [detail] : []),
  ].join('\n\n');
}

/** Each check gets its own folder: `void db status` can run while a deploy does. */
function mkDeployDriftCheckRoot(root: string): string {
  const outDir = join(root, '.void');
  mkdirSync(outDir, { recursive: true });
  for (const name of readdirSync(outDir)) {
    const folder = join(outDir, name);
    const stats = name.startsWith('drift-check-') && statSync(folder, { throwIfNoEntry: false });
    if (stats && Date.now() - stats.mtimeMs > STALE_CHECK_MS) {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  return mkdtempSync(join(outDir, 'drift-check-'));
}

function snapshotDir(root: string) {
  if (!existsSync(root)) {
    return {};
  }

  const snapshot: Record<string, string> = {};
  collectSnapshotFiles(root, root, snapshot);
  return snapshot;
}

function collectSnapshotFiles(
  current: string,
  root: string,
  snapshot: Record<string, string>,
): void {
  for (const name of readdirSync(current)) {
    const fullPath = join(current, name);
    if (statSync(fullPath).isDirectory()) {
      collectSnapshotFiles(fullPath, root, snapshot);
      continue;
    }
    snapshot[relative(root, fullPath)] = readFileSync(fullPath, 'utf8');
  }
}

function migrationSnapshotsEqual(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const leftEntries = Object.entries(left).sort(([a], [b]) => a.localeCompare(b));
  const rightEntries = Object.entries(right).sort(([a], [b]) => a.localeCompare(b));

  if (leftEntries.length !== rightEntries.length) {
    return false;
  }

  return leftEntries.every(([leftPath, leftContent], index) => {
    const [rightPath, rightContent] = rightEntries[index] ?? [];
    return leftPath === rightPath && leftContent === rightContent;
  });
}
