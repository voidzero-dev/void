/**
 * Void's local SQLite access, on Node's built-in `node:sqlite`.
 *
 * `node:sqlite` differs from the better-sqlite3 API Void used before in ways that fail silently,
 * so every open and every statement Void runs goes through the helpers here:
 * - The read-only option is `readOnly`; a lowercase `readonly` is ignored and opens read-write.
 * - The busy timeout defaults to 0 ms, so a write fails at once while Miniflare holds the lock.
 * - `prepare()` compiles only the first statement of a script and drops the rest without an
 *   error, and it throws a TypeError for SQL that holds no statement.
 * - There is no `transaction()` helper.
 * - INTEGER values past 2^53 throw unless the statement reads them as BigInt.
 * - BLOBs come back as `Uint8Array`, and rows are null-prototype objects.
 *
 * `node:sqlite` is loaded on first use: this module is reachable from code that runs in
 * environments without it.
 */
import type { DatabaseSync, PrepareOptions, StatementSync } from 'node:sqlite';

export type SqliteDatabase = DatabaseSync;
export type SqliteStatement = StatementSync;
export type SqliteStatementOptions = PrepareOptions;

export type SqliteOpenOptions = {
  /** Open the file read-only. It must exist; nothing is created. */
  readOnly?: boolean;
};

/** How long a statement waits for another connection's lock, as better-sqlite3 waited. */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

/** Explain a `node:sqlite` that cannot load, and pass other errors through. */
export function toNodeSqliteError(error: unknown): Error {
  if (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).code === 'ERR_UNKNOWN_BUILTIN_MODULE'
  ) {
    return new Error(
      'db: Void needs the built-in node:sqlite module. Use Node.js ^24.22.0 or >=26.12.0, and remove `--no-experimental-sqlite` from NODE_OPTIONS.',
      { cause: error },
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** Load `node:sqlite`, with an actionable error when this Node.js cannot provide it. */
export async function loadNodeSqlite(): Promise<typeof import('node:sqlite')> {
  try {
    return await import('node:sqlite');
  } catch (error) {
    throw toNodeSqliteError(error);
  }
}

/** Open a local SQLite file, with the busy timeout Void's local tools expect. */
export async function openSqliteDatabase(
  dbPath: string,
  options: SqliteOpenOptions = {},
): Promise<SqliteDatabase> {
  const { DatabaseSync } = await loadNodeSqlite();
  return new DatabaseSync(dbPath, {
    readOnly: options.readOnly === true,
    timeout: SQLITE_BUSY_TIMEOUT_MS,
  });
}

export type SqliteTransactionMode = 'deferred' | 'immediate' | 'exclusive';

const SAVEPOINT = '"void_transaction"';

/**
 * Run `fn` in a transaction and return its result: committed when it returns, rolled back
 * when it throws. Inside another transaction it runs in a savepoint, so a failure rolls back
 * only its own writes and leaves the outer transaction open. `fn` must be synchronous: work
 * after an `await` would run outside the transaction, so a returned promise is rolled back and
 * rejected. This matches better-sqlite3's `db.transaction(fn)[mode]()`.
 */
export function sqliteTransaction<T>(
  db: SqliteDatabase,
  fn: () => T,
  mode: SqliteTransactionMode = 'deferred',
): T {
  const nested = db.isTransaction;
  db.exec(nested ? `SAVEPOINT ${SAVEPOINT}` : `BEGIN ${mode.toUpperCase()}`);
  try {
    const result = fn();
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      typeof (result as { then?: unknown }).then === 'function'
    ) {
      throw new TypeError('db: A SQLite transaction function cannot return a promise.');
    }
    db.exec(nested ? `RELEASE ${SAVEPOINT}` : 'COMMIT');
    return result;
  } catch (error) {
    // A conflict clause such as ON CONFLICT ROLLBACK may already have ended the transaction.
    if (db.isTransaction) {
      if (nested) {
        db.exec(`ROLLBACK TO ${SAVEPOINT}`);
        db.exec(`RELEASE ${SAVEPOINT}`);
      } else {
        db.exec('ROLLBACK');
      }
    }
    throw error;
  }
}

/** True for the TypeError `prepare()` throws for SQL that holds no statement. */
function isNoStatementError(error: unknown): boolean {
  return (
    error instanceof TypeError && (error as NodeJS.ErrnoException).code === 'ERR_INVALID_ARG_VALUE'
  );
}

/**
 * True when `tail` holds nothing SQLite would run: whitespace, semicolons and comments. This is
 * the check better-sqlite3 made after compiling a statement (`src/objects/statement.cpp`). An
 * unclosed block comment runs to the end, and a NUL ends the input, as both do for SQLite.
 */
export function isEmptySqlTail(tail: string): boolean {
  let index = 0;
  while (index < tail.length) {
    const char = tail[index];
    if (char === '\0') {
      return true;
    }
    if (char === ';' || char === ' ' || (char >= '\t' && char <= '\r')) {
      index += 1;
      continue;
    }
    if (char === '/' && tail[index + 1] === '*') {
      const end = tail.indexOf('*/', index + 2);
      if (end === -1) {
        return true;
      }
      index = end + 2;
      continue;
    }
    if (char === '-' && tail[index + 1] === '-') {
      const end = tail.indexOf('\n', index + 2);
      if (end === -1) {
        return true;
      }
      index = end + 1;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Prepare `sql` when it holds exactly one statement. Returns undefined for SQL that holds no
 * statement or more than one, which callers run with `exec()` instead. Compiling runs nothing,
 * so no statement has taken effect when this returns.
 */
export function prepareSingleSqliteStatement(
  db: SqliteDatabase,
  sql: string,
  options?: SqliteStatementOptions,
): SqliteStatement | undefined {
  let statement: SqliteStatement;
  try {
    statement = options ? db.prepare(sql, options) : db.prepare(sql);
  } catch (error) {
    if (isNoStatementError(error)) {
      return undefined;
    }
    throw error;
  }
  // `sourceSQL` is the text SQLite compiled, which starts the input. Anything but whitespace
  // and comments after it is another statement that `prepare()` dropped.
  const source = statement.sourceSQL;
  if (!sql.startsWith(source) || !isEmptySqlTail(sql.slice(source.length))) {
    return undefined;
  }
  return statement;
}

/** True when the statement returns rows: SELECT, PRAGMA reads, EXPLAIN and RETURNING. */
export function sqliteStatementReturnsRows(statement: SqliteStatement): boolean {
  return statement.columns().length > 0;
}

/** Format a BLOB as a SQLite hex literal, such as `X'00ff'`. */
export function formatSqliteBlob(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return `X'${hex}'`;
}
