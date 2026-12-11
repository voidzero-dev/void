import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
// oxlint-disable-next-line import/no-namespace -- Drizzle consumes the full schema module with its relations.
import * as schema from '../schema.ts';

/**
 * PostgreSQL or Hyperdrive closed the connection while a transaction was open,
 * so the transaction did not commit. The `cause` is the reason pg reported;
 * `failure` is the error the transaction's callback threw on the closed
 * connection.
 */
export class DatabaseConnectionLostError extends Error {
  readonly failure: unknown;

  constructor(reason: unknown, failure: unknown) {
    super('The database connection closed during a transaction, so it was rolled back', {
      cause: reason,
    });
    this.name = 'DatabaseConnectionLostError';
    this.failure = failure;
  }
}

// The first error pg reported for a connection: the reason it closed.
const connectionErrors = new WeakMap<pg.ClientBase, unknown>();

export function createDb(connectionString: string) {
  const db = drizzle(connectionString, { schema });
  const pool = db.$client;
  // pg emits `error` when the server or Hyperdrive closes a connection. pg-pool
  // forwards it to the pool for an idle client, but a checked-out client has no
  // listener, so the event would be an uncaught exception.
  pool.on('error', (error) => {
    console.warn('[db] idle connection closed', { error: errorMessage(error) });
  });
  pool.on('connect', (client) => {
    client.on('error', (error) => {
      if (!connectionErrors.has(client)) {
        connectionErrors.set(client, error);
      }
    });
  });
  const transaction = db.transaction.bind(db);
  // Drizzle sends `rollback` after the callback throws, and if the rollback
  // fails it throws `Failed query: rollback` in place of the callback's error.
  // That happens whenever the connection is gone, so report why it closed.
  db.transaction = async (callback, config) => {
    let failure: { error: unknown; client: pg.ClientBase | undefined } | undefined;
    try {
      return await transaction(async (tx) => {
        try {
          return await callback(tx);
        } catch (error) {
          failure = { error, client: transactionClient(tx) };
          throw error;
        }
      }, config);
    } catch (error) {
      if (!failure || error === failure.error) {
        throw error;
      }
      const lost = failure.client ? connectionErrors.get(failure.client) : undefined;
      console.warn('[db] transaction rollback failed', {
        // Drizzle includes bound SQL parameters in its error messages.
        errorType: failure.error instanceof Error ? failure.error.name : typeof failure.error,
        connectionLost: lost !== undefined,
      });
      throw lost === undefined
        ? failure.error
        : new DatabaseConnectionLostError(lost, failure.error);
    }
  };
  return db;
}

function transactionClient(tx: unknown): pg.ClientBase | undefined {
  return (tx as { session?: { client?: pg.ClientBase } }).session?.client;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Query surface shared by database clients and transaction handles. */
export type Db = NodePgDatabase<typeof schema>;

/** The transaction handle inside `db.transaction` — same query surface, savepoint-nested. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type DbOrTx = Db | Tx;
