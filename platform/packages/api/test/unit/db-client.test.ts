import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createDb, DatabaseConnectionLostError } from '../../src/db/client.ts';

type FakeClient = pg.Client & {
  _queryable: boolean;
  _handleErrorEvent(error: Error): void;
};

// Model a pg client whose socket the server or Hyperdrive can close. Only the
// network is faked: pg-pool, pg's error handling and Drizzle's transaction run
// for real.
let clients: Array<FakeClient>;
let queries: Array<string>;

beforeEach(() => {
  clients = [];
  queries = [];
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(function (
    this: FakeClient,
    callback?: (error?: Error) => void,
  ) {
    clients.push(this);
    if (callback) {
      process.nextTick(callback);
      return undefined as never;
    }
    return Promise.resolve();
  } as never);
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: FakeClient,
    config: unknown,
    ...rest: Array<unknown>
  ) {
    const text = typeof config === 'string' ? config : (config as { text: string }).text;
    queries.push(text);
    // pg's own message for a query on a client whose connection failed.
    const error = this._queryable
      ? null
      : new Error('Client has encountered a connection error and is not queryable');
    const result = { rows: [], fields: [], rowCount: 0, command: 'SELECT' };
    // pg-pool's `pool.query` passes a callback; Drizzle's sessions await a promise.
    const callback = rest.at(-1) as ((error: Error | null, result?: unknown) => void) | undefined;
    if (typeof callback === 'function') {
      process.nextTick(() => callback(error, error ? undefined : result));
      return undefined;
    }
    return error ? Promise.reject(error) : Promise.resolve(result);
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(function (
    this: FakeClient,
    callback?: () => void,
  ) {
    callback?.();
    return Promise.resolve();
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** What pg does when the socket of an idle client closes. */
function dropConnection(client: FakeClient, error: Error): Array<unknown> {
  const uncaught: Array<unknown> = [];
  try {
    // Runs in a socket event handler in production, so a throw here is an
    // uncaught exception rather than an error the transaction can handle.
    client._handleErrorEvent(error);
  } catch (thrown) {
    uncaught.push(thrown);
  }
  return uncaught;
}

describe('createDb transactions', () => {
  it('reports an unknown outcome when the connection closes at commit', async () => {
    const db = createDb('postgres://user:password@hyperdrive.invalid/void');
    const reason = new Error('Connection terminated unexpectedly');
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1`);
        dropConnection(clients[0], reason);
      }),
    ).rejects.toMatchObject({
      message: 'The database connection closed during commit. The transaction outcome is unknown.',
      cause: reason,
    });
    expect(queries).toEqual(['begin', 'SELECT 1', 'commit', 'rollback']);
  });

  it('omits bound query parameters from rollback warnings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = createDb('postgres://user:password@hyperdrive.invalid/void');
    await expect(
      db.transaction(async (tx) => {
        dropConnection(clients[0], new Error('Connection terminated unexpectedly'));
        await tx.execute(sql`SELECT ${'private bound value'}::text`);
      }),
    ).rejects.toBeInstanceOf(DatabaseConnectionLostError);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private bound value');
  });

  it('reports a connection lost during a transaction instead of the failed rollback', async () => {
    const db = createDb('postgres://user:password@hyperdrive.invalid/void');
    let uncaught: Array<unknown> = [];
    const failure = await db
      .transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM projects WHERE id = ${'prj_1'} FOR UPDATE`);
        // A slow Cloudflare call runs here while the transaction waits, and the
        // database closes the connection.
        uncaught = dropConnection(clients[0], new Error('Connection terminated unexpectedly'));
        await tx.execute(sql`SELECT 1`);
      })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(uncaught).toEqual([]);
    expect(queries.at(-1)).toBe('rollback');
    expect(failure).toBeInstanceOf(DatabaseConnectionLostError);
    const lost = failure as DatabaseConnectionLostError;
    expect(lost.message).toBe(
      'The database connection closed during a transaction, so it was rolled back',
    );
    expect(String(lost.cause)).toBe('Error: Connection terminated unexpectedly');
    // The query that hit the closed connection is kept for the logs.
    expect(String(lost.failure)).toContain('Failed query: SELECT 1');
  });

  it('keeps the callback error when the rollback fails without a recorded connection error', async () => {
    const db = createDb('postgres://user:password@hyperdrive.invalid/void');
    class Refused extends Error {}
    const failure = await db
      .transaction(async () => {
        clients[0]._queryable = false;
        throw new Refused('deployment canceled');
      })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(Refused);
    expect((failure as Error).message).toBe('deployment canceled');
  });

  it('leaves errors from a transaction that rolled back unchanged', async () => {
    const db = createDb('postgres://user:password@hyperdrive.invalid/void');
    const refused = new Error('deployment canceled');
    await expect(
      db.transaction(async () => {
        throw refused;
      }),
    ).rejects.toBe(refused);
    expect(queries).toEqual(['begin', 'rollback']);
  });

  it('does not crash on an idle pooled connection that the server closes', async () => {
    const db = createDb('postgres://user:password@hyperdrive.invalid/void');
    await db.execute(sql`SELECT 1`);
    const uncaught = dropConnection(clients[0], new Error('Connection terminated unexpectedly'));
    expect(uncaught).toEqual([]);
  });
});
