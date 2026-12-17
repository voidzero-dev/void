import type { SQL } from 'drizzle-orm';
import { entityKind, is } from 'drizzle-orm/entity';
import type { DrizzleEntity } from 'drizzle-orm/entity';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';

/** The `NEW` or `OLD` row of a trigger: one SQL reference per column of the watched table. */
export type SQLiteTriggerRow<TTable extends SQLiteTable> = {
  [Key in keyof TTable['_']['columns']]: SQL;
};

/** The statement a trigger fires on. */
export type SQLiteTriggerEvent = 'insert' | 'update' | 'delete';

/**
 * The rows a trigger's `when` and `run` callbacks receive: `NEW` for an insert, `OLD` for a
 * delete and both for an update, the rows SQLite lets each trigger read.
 */
export type SQLiteTriggerRows<
  TTable extends SQLiteTable,
  TEvent extends SQLiteTriggerEvent,
> = TEvent extends 'insert'
  ? { NEW: SQLiteTriggerRow<TTable> }
  : TEvent extends 'delete'
    ? { OLD: SQLiteTriggerRow<TTable> }
    : { NEW: SQLiteTriggerRow<TTable>; OLD: SQLiteTriggerRow<TTable> };

// Method signatures, which TypeScript checks bivariantly, let a trigger on one table be used where
// any `SQLiteTrigger` is expected, such as a package's `Array<SQLiteTrigger>`.
type SQLiteTriggerCallbacks<TTable extends SQLiteTable, TEvent extends SQLiteTriggerEvent> = {
  event: TEvent;
  /** Fire only when this condition holds (`WHEN`). */
  when?: SQLiteTriggerWhen<TTable, TEvent> | undefined;
  /** The statements the trigger runs, between `BEGIN` and `END`. */
  run(rows: SQLiteTriggerRows<TTable, TEvent>): SQL | Array<SQL>;
};

// An optional method can't also accept `undefined`, so `when` is a property whose type is taken
// from a method, which keeps the bivariant check.
type SQLiteTriggerWhen<TTable extends SQLiteTable, TEvent extends SQLiteTriggerEvent> = {
  when(rows: SQLiteTriggerRows<TTable, TEvent>): SQL;
}['when'];

/** A column of the watched table. */
type SQLiteTriggerColumn<TTable extends SQLiteTable> =
  TTable['_']['columns'][keyof TTable['_']['columns']];

export type SQLiteTriggerConfig<TTable extends SQLiteTable> = {
  /** The table the trigger watches. */
  on: TTable;
  timing: 'before' | 'after';
} & (
  | (SQLiteTriggerCallbacks<TTable, 'update'> & {
      /** Fire only when one of these columns of the watched table changes (`UPDATE OF`). */
      of?: Array<SQLiteTriggerColumn<TTable>> | undefined;
    })
  | (SQLiteTriggerCallbacks<TTable, 'insert'> & { of?: undefined })
  | (SQLiteTriggerCallbacks<TTable, 'delete'> & { of?: undefined })
);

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

// The schema loader may see triggers from another copy of `void` than its own, so it recognizes
// them with Drizzle's `is()`, which compares this key rather than using `instanceof`. Assigned
// after the class: a computed class key cannot be emitted as an isolated declaration.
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
