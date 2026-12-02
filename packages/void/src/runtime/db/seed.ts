import type {
  AnyRelations,
  EmptyRelations,
  ExtractTablesFromSchema,
  ExtractTablesWithRelations,
} from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';

/**
 * The relations a seed's `db.query` is built from: the schema's exported `relations` (from
 * `defineRelations`) when it has one, otherwise every table with no relations between them.
 * The same rule as `SchemaRelations` in `void/db`, kept here so `void/seed` loads no D1 types.
 */
export type SeedSchemaRelations<TSchema extends Record<string, unknown>> =
  string extends keyof TSchema
    ? EmptyRelations
    : TSchema extends { relations: infer TRelations extends AnyRelations }
      ? TRelations
      : ExtractTablesWithRelations<EmptyRelations, ExtractTablesFromSchema<TSchema>>;

/**
 * The database a SQLite seed gets: drizzle on the local D1 file, through Node's built-in
 * `node:sqlite`. Await its queries. A transaction callback must be synchronous: call `.run()`,
 * `.all()` or `.get()` on its queries instead of awaiting them.
 */
export type SqliteSeedDatabase<TRelations extends AnyRelations = EmptyRelations> =
  NodeSQLiteDatabase<TRelations>;

/** The database a PostgreSQL seed gets: drizzle on the local `DATABASE_URL`. */
export type PostgresSeedDatabase<TRelations extends AnyRelations = EmptyRelations> =
  NodePgDatabase<TRelations>;

/** The database a MySQL seed gets: drizzle on the local `DATABASE_URL`. */
export type MySqlSeedDatabase<TRelations extends AnyRelations = EmptyRelations> =
  MySql2Database<TRelations>;

export type SqliteSeedContext<TSchema extends Record<string, unknown> = Record<string, never>> = {
  dialect: 'sqlite';
  db: SqliteSeedDatabase<SeedSchemaRelations<TSchema>>;
  schema: TSchema;
};

export type PostgresSeedContext<TSchema extends Record<string, unknown> = Record<string, never>> = {
  dialect: 'postgresql';
  db: PostgresSeedDatabase<SeedSchemaRelations<TSchema>>;
  schema: TSchema;
};

export type MySqlSeedContext<TSchema extends Record<string, unknown> = Record<string, never>> = {
  dialect: 'mysql';
  db: MySqlSeedDatabase<SeedSchemaRelations<TSchema>>;
  schema: TSchema;
};

// drizzle-orm 1.0 tables carry their dialect at `_.dialect`.
type DrizzleTableForDialect<TDialect extends string> = {
  readonly _: {
    readonly dialect: TDialect;
  };
};

type SchemaHasTableDialect<TSchema extends Record<string, unknown>, TDialect extends string> = [
  Extract<TSchema[keyof TSchema], DrizzleTableForDialect<TDialect>>,
] extends [never]
  ? false
  : true;

type SchemaHasSqliteTables<TSchema extends Record<string, unknown>> = SchemaHasTableDialect<
  TSchema,
  'sqlite'
>;

type SchemaHasPostgresTables<TSchema extends Record<string, unknown>> = SchemaHasTableDialect<
  TSchema,
  'pg'
>;

type SchemaHasMySqlTables<TSchema extends Record<string, unknown>> = SchemaHasTableDialect<
  TSchema,
  'mysql'
>;

type FallbackSeedContext<TSchema extends Record<string, unknown>> =
  SchemaHasSqliteTables<TSchema> extends false
    ? SchemaHasPostgresTables<TSchema> extends false
      ? SchemaHasMySqlTables<TSchema> extends false
        ? SqliteSeedContext<TSchema> | PostgresSeedContext<TSchema> | MySqlSeedContext<TSchema>
        : never
      : never
    : never;

export type SeedContext<TSchema extends Record<string, unknown> = Record<string, never>> =
  | (SchemaHasSqliteTables<TSchema> extends true ? SqliteSeedContext<TSchema> : never)
  | (SchemaHasPostgresTables<TSchema> extends true ? PostgresSeedContext<TSchema> : never)
  | (SchemaHasMySqlTables<TSchema> extends true ? MySqlSeedContext<TSchema> : never)
  | FallbackSeedContext<TSchema>;

export type SeedFn<TSchema extends Record<string, unknown> = Record<string, never>> = (
  context: SeedContext<TSchema>,
) => void | Promise<void>;

export function defineSeed<TSchema extends Record<string, unknown> = Record<string, never>>(
  seed: SeedFn<TSchema>,
): SeedFn<TSchema> {
  return seed;
}
