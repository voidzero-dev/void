import { once } from 'node:events';
import type { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import {
  claimPlatformDatabase,
  createPlatformDatabasePool,
  PLAN_DATABASE_TIMEOUTS,
  PlatformDatabaseUnreachableError,
  readPlatformDatabaseLifecycleManifest,
} from '../../src/cli/platform-installer-database.ts';

// A dropped PostgreSQL connection reaches pg as a socket event, so these tests
// run the real pg client against a minimal server that speaks just enough of
// the wire protocol to authenticate and answer simple queries.

type PostgresAnswer =
  | Readonly<{ column: string; type: 'bool' | 'text'; value: string | null }>
  | 'empty';
type PostgresServerBehavior = (
  sql: string,
  socket: Socket,
  queryIndex: number,
) => PostgresAnswer | 'drop' | 'hang' | Readonly<{ error: string }>;

const servers: Array<Server> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

function message(type: string, ...parts: Array<Buffer>): Buffer {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(5);
  header.write(type, 0, 'latin1');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const int16 = (value: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
};
const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};
const cstring = (value: string) => Buffer.from(`${value}\0`, 'utf8');
const ready = () => message('Z', Buffer.from('I', 'latin1'));

function answer(result: PostgresAnswer, sql: string): Buffer {
  if (result === 'empty') {
    return Buffer.concat([message('C', cstring(sql.trim().split(/\s/)[0])), ready()]);
  }
  const oid = result.type === 'bool' ? 16 : 25;
  const value =
    result.value === null
      ? int32(-1)
      : Buffer.concat([int32(Buffer.byteLength(result.value)), Buffer.from(result.value)]);
  return Buffer.concat([
    message(
      'T',
      int16(1),
      cstring(result.column),
      int32(0),
      int16(0),
      int32(oid),
      int16(-1),
      int32(-1),
      int16(0),
    ),
    message('D', int16(1), value),
    message('C', cstring('SELECT 1')),
    ready(),
  ]);
}

/** Start a server and return a database URL for it. Each connection gets its own query count. */
async function postgres(
  behavior: PostgresServerBehavior,
  signIn: () => boolean = () => true,
): Promise<string> {
  const server = createServer((socket) => {
    let buffered = Buffer.alloc(0);
    let started = false;
    let queries = 0;
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (true) {
        if (!started) {
          if (buffered.length < 4 || buffered.length < buffered.readInt32BE(0)) {
            return;
          }
          buffered = buffered.subarray(buffered.readInt32BE(0));
          started = true;
          if (!signIn()) {
            continue;
          }
          socket.write(Buffer.concat([message('R', int32(0)), ready()]));
          continue;
        }
        if (buffered.length < 5 || buffered.length < buffered.readInt32BE(1) + 1) {
          return;
        }
        const type = String.fromCharCode(buffered[0]);
        const length = buffered.readInt32BE(1);
        const body = buffered.subarray(5, length + 1);
        buffered = buffered.subarray(length + 1);
        if (type === 'X') {
          socket.end();
          return;
        }
        if (type !== 'Q') {
          throw new Error(`Unsupported PostgreSQL message ${type}`);
        }
        const sql = body.subarray(0, -1).toString('utf8');
        const result = behavior(sql, socket, queries++);
        if (result === 'drop') {
          socket.destroy();
          return;
        }
        if (result === 'hang') {
          return;
        }
        if (result !== 'empty' && 'error' in result) {
          const fields = `SERROR\0C42501\0M${result.error}\0\0`;
          socket.write(Buffer.concat([message('E', Buffer.from(fields)), ready()]));
          continue;
        }
        socket.write(answer(result, sql));
      }
    });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `postgres://owner@127.0.0.1:${(server.address() as AddressInfo).port}/platform`;
}

it('reports a connection dropped mid-query as that query failing', async () => {
  // BEGIN succeeds, then the server goes away while the claim holds its client.
  // pg also emits the error on the checked-out client; unheard, that event is
  // an uncaught exception that ends the CLI (and fails this test run).
  const url = await postgres((_sql, _socket, index) => (index === 0 ? 'empty' : 'drop'));

  await expect(claimPlatformDatabase(url, 'install', 'nonce')).rejects.toThrow(
    new Error('Connection terminated unexpectedly'),
  );
});

it('reconnects after the server closes an idle pooled connection', async () => {
  // Every installer pool comes from this factory. pg reports an idle client
  // the server closed as a pool 'error'; the next query opens a new connection.
  const sockets: Array<Socket> = [];
  const url = await postgres((_sql, socket) => {
    sockets.push(socket);
    return { column: 'value', type: 'text', value: String(sockets.length) };
  });
  const pool = await createPlatformDatabasePool(url);
  const clients: Array<EventEmitter> = [];
  pool.on('connect', (client) => clients.push(client));
  try {
    expect((await pool.query('SELECT 1')).rows).toEqual([{ value: '1' }]);
    // Adding an 'error' listener here would hide a missing one, so wait for
    // the client's 'end', which pg emits after reporting the error.
    const ended = new Promise((resolve) => {
      clients[0].once('end', resolve);
    });
    sockets[0].destroy();
    await ended;
    expect(pool.totalCount).toBe(0);
    expect((await pool.query('SELECT 1')).rows).toEqual([{ value: '2' }]);
    expect(sockets[1]).not.toBe(sockets[0]);
  } finally {
    await pool.end();
  }
});

it('reports a connection dropped before the answer as the read failing', async () => {
  const url = await postgres(() => 'drop');

  await expect(readPlatformDatabaseLifecycleManifest(url, 'install', 'nonce')).rejects.toThrow(
    new Error(
      'platform: Could not read the PostgreSQL lifecycle checkpoint: Connection terminated unexpectedly',
    ),
  );
});

const readForPlan = (url: string) =>
  readPlatformDatabaseLifecycleManifest(url, 'install', 'nonce', PLAN_DATABASE_TIMEOUTS).then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error,
  );

it.each([
  {
    server: 'never answers',
    signIn: false,
    reason: 'Connection terminated due to connection timeout',
  },
  { server: 'stops answering after the sign-in', signIn: true, reason: 'Query read timeout' },
  {
    server: 'has a longer URL timeout',
    signIn: true,
    reason: 'Query read timeout',
    timeout: 60_000,
  },
  {
    server: 'has a shorter URL timeout',
    signIn: true,
    reason: 'Query read timeout',
    timeout: 2000,
  },
  { server: 'disables the URL timeout', signIn: true, reason: 'Query read timeout', timeout: 0 },
])('stops waiting for a server that $server', async ({ signIn, reason, timeout }) => {
  let markWaiting = () => {};
  const waiting = new Promise<void>((resolve) => {
    markWaiting = resolve;
  });
  const url = await postgres(
    () => {
      markWaiting();
      return 'hang';
    },
    () => {
      if (!signIn) {
        markWaiting();
      }
      return signIn;
    },
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const read = readForPlan(timeout === undefined ? url : `${url}?query_timeout=${timeout}`);
    await waiting;
    await vi.advanceTimersByTimeAsync(Math.min(timeout || 10_000, 10_000));
    const error = await Promise.race([read, 'still waiting']);
    // Let the server close even if the URL overrode the plan deadline.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(error).toBeInstanceOf(PlatformDatabaseUnreachableError);
    expect(error).toHaveProperty(
      'message',
      `platform: Could not read the PostgreSQL lifecycle checkpoint: ${reason}`,
    );
  } finally {
    vi.useRealTimers();
  }
});

it('says that no database URL is recorded instead of trying localhost', async () => {
  const error = await readForPlan('');
  expect(error).toBeInstanceOf(PlatformDatabaseUnreachableError);
  expect(error).toHaveProperty(
    'message',
    'platform: The installation database URL is not recorded on this computer.',
  );
});

it('tells a refused connection from an error that the server sends', async () => {
  const url = await postgres(() => ({ error: 'permission denied' }));
  const refused = await readForPlan(url.replace(/:\d+\//, ':1/'));
  expect(refused).toBeInstanceOf(PlatformDatabaseUnreachableError);
  expect(refused).toHaveProperty('message', expect.stringContaining('ECONNREFUSED'));

  const denied = await readForPlan(url);
  expect(denied).not.toBeInstanceOf(PlatformDatabaseUnreachableError);
  expect(denied).toHaveProperty(
    'message',
    'platform: Could not read the PostgreSQL lifecycle checkpoint: permission denied',
  );
});

it('does not take another installation’s database for an unreachable one', async () => {
  const url = await postgres((sql) => ({
    column: sql.includes('to_regclass') ? 'relation' : 'installation_id',
    type: 'text',
    value: 'another-install',
  }));
  const error = await readForPlan(url);
  expect(error).not.toBeInstanceOf(PlatformDatabaseUnreachableError);
  expect(error).toHaveProperty(
    'message',
    expect.stringContaining('ownership claim does not match'),
  );
});
