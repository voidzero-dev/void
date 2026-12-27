import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';

/**
 * Drizzle's D1 database. Its own type names `D1Result` as a global, and without Cloudflare's
 * globals every result of `db.run()` and `db.batch()` would be `any`.
 */
export interface DrizzleD1Database<
  TSchema extends Record<string, unknown> = Record<string, never>,
> extends BaseSQLiteDatabase<'async', D1Result, TSchema> {
  batch<U extends BatchItem<'sqlite'>, T extends Readonly<[U, ...Array<U>]>>(
    batch: T,
  ): Promise<BatchResponse<T>>;
}
