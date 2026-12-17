// oxlint-disable-next-line import/export -- The resolver misses this dependency's re-exports.
export * from 'drizzle-orm/sqlite-core';
export { SQLiteTrigger, sqliteTrigger } from './sqlite-trigger.ts';
export type {
  SQLiteTriggerConfig,
  SQLiteTriggerEvent,
  SQLiteTriggerRow,
  SQLiteTriggerRows,
} from './sqlite-trigger.ts';
