import { entityKind, is } from 'drizzle-orm';
import type { DrizzleEntity, SQL } from 'drizzle-orm';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';

/** The `NEW` or `OLD` row of a trigger: one SQL reference per column of the watched table. */
export type SQLiteTriggerRow<TTable extends SQLiteTable> = {
  [Key in keyof TTable['_']['columns']]: SQL;
};

/** The rows a trigger's `when` and `run` callbacks receive. */
export interface SQLiteTriggerRows<TTable extends SQLiteTable> {
  NEW: SQLiteTriggerRow<TTable>;
  OLD: SQLiteTriggerRow<TTable>;
}

export interface SQLiteTriggerConfig<TTable extends SQLiteTable> {
  /** The table the trigger watches. */
  on: TTable;
  timing: 'before' | 'after';
  event: 'insert' | 'update' | 'delete';
  /** For `event: 'update'`, fire only when one of these columns changes (`UPDATE OF`). */
  of?: Array<SQLiteColumn>;
  /** Fire only when this condition holds (`WHEN`). */
  when?: (rows: SQLiteTriggerRows<TTable>) => SQL;
  /** The statements the trigger runs, between `BEGIN` and `END`. */
  run: (rows: SQLiteTriggerRows<TTable>) => SQL | Array<SQL>;
}

/**
 * A SQLite trigger declared in a Drizzle schema. Export it from the schema like a table, and
 * `void db generate` writes, updates and removes its `CREATE TRIGGER` in migrations.
 */
export class SQLiteTrigger<TTable extends SQLiteTable = SQLiteTable> {
  readonly name: string;
  readonly config: SQLiteTriggerConfig<TTable>;

  constructor(name: string, config: SQLiteTriggerConfig<TTable>) {
    this.name = name;
    this.config = config;
  }
}

// Drizzle's `is()` identifies entities by this key, also across copies of the package.
// Assigned after the class: a computed class key cannot be emitted as an isolated declaration.
Object.defineProperty(SQLiteTrigger, entityKind, { value: 'VoidSQLiteTrigger' });

/** Whether a value is a trigger declared with any copy of `void`. */
export function isSQLiteTrigger(value: unknown): value is SQLiteTrigger {
  return is(value, SQLiteTrigger as typeof SQLiteTrigger & DrizzleEntity);
}

/**
 * Declare a SQLite trigger.
 *
 * @example
 * export const postsTouch = sqliteTrigger('posts_touch', {
 *   on: posts,
 *   timing: 'after',
 *   event: 'update',
 *   of: [posts.title],
 *   run: ({ NEW }) =>
 *     sql`UPDATE ${posts} SET ${posts.updatedAt} = datetime('now') WHERE ${posts.id} = ${NEW.id}`,
 * });
 */
export function sqliteTrigger<TTable extends SQLiteTable>(
  name: string,
  config: SQLiteTriggerConfig<TTable>,
): SQLiteTrigger<TTable> {
  return new SQLiteTrigger(name, config);
}
