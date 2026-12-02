import { defineRelations } from 'drizzle-orm';
import type { AnyRelations } from 'drizzle-orm';

/**
 * True when `value` has the shape `defineRelations` returns: one entry per table, each with
 * its table, name and relations. A table exported as `relations` does not match.
 * The virtual `void/db` module inlines the same check (`SCHEMA_RELATIONS_HELPER`).
 */
export function isRelationsConfig(value: unknown): value is AnyRelations {
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.values(value).every(
      (entry: unknown) =>
        entry !== null &&
        typeof entry === 'object' &&
        'table' in entry &&
        typeof (entry as { name?: unknown }).name === 'string' &&
        (entry as { relations?: unknown }).relations !== null &&
        typeof (entry as { relations?: unknown }).relations === 'object',
    )
  );
}

/**
 * The relations `db.query` is built from: the schema's exported `relations` when it has one,
 * otherwise every table of the schema with no relations between them.
 */
export function schemaRelations(schema: Record<string, unknown>): AnyRelations {
  return isRelationsConfig(schema.relations)
    ? schema.relations
    : // oxlint-disable-next-line quality/no-chained-type-assertions, typescript/no-unnecessary-type-assertion -- drizzle types defineRelations() on a record with unknown keys as a narrower config.
      (defineRelations(schema) as unknown as AnyRelations);
}
