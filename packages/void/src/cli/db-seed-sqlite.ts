import type { SQLiteTransactionConfig } from 'drizzle-orm/sqlite-core';
import type { SqliteDatabase } from '../migrations/sqlite.ts';
import { isEmptySqlTail } from '../migrations/sqlite.ts';

/** The `node:sqlite` handle for a seed's drizzle database, and the switch that stops it. */
export type SeedSqliteClient = {
  client: SqliteDatabase;
  refuse: (error: Error) => void;
};

/**
 * The `node:sqlite` handle that a seed's drizzle database uses, with two checks better-sqlite3
 * made and `node:sqlite` does not:
 * - `prepare()` refuses SQL that holds more than one statement. `node:sqlite` would compile the
 *   first one and drop the rest without an error, so `db.run(sql.raw(script))` would seed part
 *   of the script.
 * - After `refuse(error)`, every `prepare()` throws that error. A transaction callback that
 *   returns a promise is refused this way, so the queries it awaits after its transaction ended
 *   fail instead of writing outside it.
 */
export function createSeedSqliteClient(db: SqliteDatabase): SeedSqliteClient {
  let refusal: Error | undefined;
  const prepare = (sql: string, ...rest: Array<unknown>) => {
    if (refusal) {
      throw refusal;
    }
    const statement = (
      db.prepare as (sql: string, ...rest: Array<unknown>) => ReturnType<SqliteDatabase['prepare']>
    )(sql, ...rest);
    const source = statement.sourceSQL;
    if (!sql.startsWith(source) || !isEmptySqlTail(sql.slice(source.length))) {
      throw new Error(
        'db: A seed query holds more than one SQL statement, and SQLite would run only the first. Run each statement on its own, or use a .sql seed file.',
      );
    }
    return statement;
  };
  const client = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return prepare;
      }
      // oxlint-disable-next-line quality/no-reflect-get -- The proxy forwards every other member of the native handle unchanged.
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') {
        return value;
      }
      // Native methods need the real handle as `this`.
      const bound: unknown = value.bind(target);
      return bound;
    },
  });
  return {
    client,
    refuse: (error) => {
      refusal ??= error;
    },
  };
}

type TransactionRunner = {
  transaction: <TResult>(
    callback: (tx: never) => TResult,
    config?: SQLiteTransactionConfig,
  ) => TResult;
};

function hasTransaction<T extends object>(value: T): value is T & TransactionRunner {
  return 'transaction' in value && typeof value.transaction === 'function';
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

/**
 * Make `transaction()` on a seed's drizzle database, and on each transaction it passes, refuse a
 * callback that returns a promise. drizzle's `node:sqlite` driver runs a transaction
 * synchronously: it would commit as soon as the callback returns its promise, and the awaited
 * queries would run after the commit, outside the transaction. The refusal throws inside the
 * callback, so drizzle rolls back, and `refuse` stops the queries still pending.
 */
export function guardSeedTransactions<T extends object>(db: T, refuse: (error: Error) => void): T {
  if (!hasTransaction(db)) {
    return db;
  }
  const original = db.transaction.bind(db);
  const guarded = Object.create(db) as T;
  const transaction: TransactionRunner['transaction'] = (callback, config) =>
    original((tx: never) => {
      const result = callback(guardSeedTransactions(tx, refuse));
      if (isThenable(result)) {
        const error = new TypeError(
          'db: A seed transaction callback cannot be async: SQLite runs the transaction synchronously, so the queries it awaits would run after it ends. Call the queries without await inside the callback, for example `tx.insert(users).values(row).run()`.',
        );
        refuse(error);
        // The promise settles later; its own rejection is already reported as `error`.
        result.then(undefined, () => {});
        throw error;
      }
      return result;
    }, config);
  Object.defineProperty(guarded, 'transaction', {
    configurable: true,
    writable: true,
    value: transaction,
  });
  return guarded;
}
