import type { DatabaseSync } from 'node:sqlite';

export class SqliteMigrationError extends Error {
  constructor(name: string, cause: unknown) {
    super(
      `Migration ${name} could not be applied to a fresh SQLite database: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = 'SqliteMigrationError';
  }
}

/**
 * Replay migration history without touching an application's database. Each file runs in one
 * transaction, as on D1: `defer_foreign_keys` holds until its end, and `foreign_keys=OFF` does
 * nothing. Caller owns the result.
 */
export function openMigrationValidationDatabase(
  migrations: Array<{ name: string; sql: string }>,
  afterEach?: (migration: { name: string }, db: DatabaseSync) => void,
): DatabaseSync {
  // Loaded on use, so commands that never replay migrations don't load SQLite.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  // Reject double-quoted missing columns rather than silently copying string literals.
  const db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: false });
  try {
    for (const migration of migrations) {
      try {
        db.exec('BEGIN');
        db.exec(migration.sql);
        db.exec('COMMIT');
      } catch (cause) {
        throw new SqliteMigrationError(migration.name, cause);
      }
      afterEach?.(migration, db);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
