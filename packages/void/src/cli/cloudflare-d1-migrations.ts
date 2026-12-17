import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { apiPath } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { Minimatch } from 'minimatch';
import { join, normalize, resolve } from 'pathslash';
import { normalizeD1SqlLineEndings } from './d1-sql-line-endings.ts';

/**
 * D1 migrations, applied the way `cf d1 migrations apply` and `wrangler d1 migrations apply`
 * do, so databases migrated by either keep working: the same `d1_migrations` table layout,
 * the same file discovery and order, and one query per migration that records its name.
 */
export type D1MigrationSource = Readonly<{
  /** The project root; `dir` is relative to it. */
  root: string;
  /** Defaults to `./migrations`. */
  dir?: string;
  /** Glob under `dir`, such as `migrations/*\/migration.sql`. Defaults to `<dir>/*.sql`. */
  pattern?: string;
  /** Defaults to `d1_migrations`. */
  table?: string;
}>;

export type D1MigrationTarget = Readonly<{
  api: CloudflareApi;
  accountId: string;
  databaseId: string;
}>;

type D1QueryResult = Readonly<{
  success?: boolean;
  results?: ReadonlyArray<Record<string, unknown>>;
}>;

function normalizeDirectory(path: string): string {
  const normalized = normalize(path.replaceAll('\\', '/'));
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function numericPrefix(segment: string): number {
  return Number.parseInt(segment.split('_')[0] ?? '', 10);
}

function compareSegment(left: string, right: string): number {
  const a = numericPrefix(left);
  const b = numericPrefix(right);
  if (a !== b) {
    if (Number.isFinite(a) && Number.isFinite(b)) {
      return a - b;
    }
    if (Number.isFinite(a)) {
      return -1;
    }
    if (Number.isFinite(b)) {
      return 1;
    }
  }
  return left < right ? -1 : Number(left > right);
}

/** Order by numeric prefix segment by segment, numbered before unnumbered, then by name. */
function compareMigrationNames(left: string, right: string): number {
  const a = left.split('/');
  const b = right.split('/');
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = compareSegment(a[index] ?? '', b[index] ?? '');
    if (order !== 0) {
      return order;
    }
  }
  return a.length - b.length;
}

type ResolvedMigrations = Readonly<{ path: string; relativePattern: string; table: string }>;

function resolveMigrations(source: D1MigrationSource): ResolvedMigrations {
  const dir = normalizeDirectory(source.dir ?? './migrations');
  const pattern = normalizeDirectory(source.pattern ?? `${dir}/*.sql`);
  let relativePattern = pattern;
  if (dir !== '.') {
    if (!pattern.startsWith(`${dir}/`)) {
      throw new Error(
        `The D1 migrations pattern ${JSON.stringify(source.pattern)} must start with "${dir}/" to match the migrations directory "${dir}".`,
      );
    }
    relativePattern = pattern.slice(dir.length + 1);
  }
  return {
    path: resolve(source.root, dir),
    relativePattern,
    table: source.table ?? 'd1_migrations',
  };
}

/** Every migration file matching the pattern, as paths relative to the directory, in apply order. */
export function listD1MigrationFiles(source: D1MigrationSource): Array<string> {
  const migrations = resolveMigrations(source);
  if (!existsSync(migrations.path)) {
    throw new Error(`No migrations directory at ${migrations.path}.`);
  }
  const matcher = new Minimatch(migrations.relativePattern, { dot: false });
  const files: Array<string> = [];
  const pending = [{ absolute: migrations.path, relative: '' }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    for (const entry of readdirSync(next.absolute, { withFileTypes: true })) {
      const relative = next.relative ? `${next.relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (matcher.match(relative, true)) {
          pending.push({ absolute: join(next.absolute, entry.name), relative });
        }
      } else if (entry.isFile() && matcher.match(relative)) {
        files.push(relative);
      }
    }
  }
  return files.sort(compareMigrationNames);
}

async function query(target: D1MigrationTarget, sql: string): Promise<Array<D1QueryResult>> {
  const results = await target.api.request<Array<D1QueryResult>>(
    'POST',
    apiPath`/accounts/${target.accountId}/d1/database/${target.databaseId}/query`,
    { json: { sql: normalizeD1SqlLineEndings(sql) } },
  );
  if (results.some((result) => result.success === false)) {
    throw new Error('D1 reported a failed statement.');
  }
  return results;
}

async function readAppliedMigrations(
  target: D1MigrationTarget,
  table: string,
): Promise<Set<string>> {
  // Listing creates the table too, as cf and Wrangler do.
  await query(
    target,
    `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(table)}(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`,
  );
  const [selected] = await query(
    target,
    `SELECT *
		FROM ${quoteIdentifier(table)}
		ORDER BY id`,
  );
  const applied = new Set<string>();
  for (const row of selected?.results ?? []) {
    if (typeof row.name === 'string') {
      applied.add(row.name);
    }
  }
  return applied;
}

/** The migrations not yet recorded in the database, in apply order. */
export async function listPendingD1Migrations(
  target: D1MigrationTarget,
  source: D1MigrationSource,
): Promise<Array<string>> {
  const files = listD1MigrationFiles(source);
  const applied = await readAppliedMigrations(target, resolveMigrations(source).table);
  const pending: Array<string> = [];
  for (const file of files) {
    if (!applied.has(file)) {
      pending.push(file);
    }
  }
  return pending;
}

/**
 * Apply each pending migration as one query that also records its name, so a migration and
 * its record land together. Stops at the first failure; earlier migrations stay applied.
 */
export async function applyD1Migrations(
  target: D1MigrationTarget,
  source: D1MigrationSource,
): Promise<Array<string>> {
  const migrations = resolveMigrations(source);
  const pending = await listPendingD1Migrations(target, source);
  for (const name of pending) {
    const sql = `${readFileSync(join(migrations.path, name), 'utf8')}
INSERT INTO ${quoteIdentifier(migrations.table)} (name)
values ('${name.replaceAll("'", "''")}');`;
    try {
      await query(target, sql);
    } catch (error) {
      throw new Error(
        `D1 migration ${name} failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  return pending;
}
