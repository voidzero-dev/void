import { blob, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vite-plus/test';
import { createDb } from '../../../src/runtime/db/index.ts';
import { createBindingHandler } from '../../../src/runtime/remote/binding-handler.ts';
import { ProxyClient } from '../../../src/runtime/remote/client.ts';
import { ProxyD1Database } from '../../../src/runtime/remote/d1.ts';

function createClient() {
  return new ProxyClient('https://proxy.void.cloud', 'jwt-token', 'proj_1');
}

/** Send ProxyClient requests to the binding handler that a deployed worker runs. */
function connectDatabase(database: D1Database) {
  const handler = createBindingHandler({ __VOID_PROXY_TOKEN: 'internal', DB: database });
  globalThis.fetch = vi.fn(async (input, init) =>
    handler.request(new URL(String(input)).pathname, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-void-internal': 'internal' },
    }),
  ) as typeof fetch;
  return new ProxyD1Database(createClient(), 'DB');
}

function mockFetch(response: unknown, contentType = 'application/json') {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify(response), {
        headers: { 'content-type': contentType },
      }),
  );
  globalThis.fetch = fetchMock;
  return fetchMock;
}

describe('ProxyD1Database', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('prepare().all()', () => {
    it('sends correct request and returns D1Result', async () => {
      const rows = [{ id: 1, name: 'Alice' }];
      mockFetch({ results: rows, success: true, meta: { duration: 0.1 } });

      const db = new ProxyD1Database(createClient(), 'DB');
      const result = await db.prepare('SELECT * FROM users').all();

      expect(result.results).toEqual(rows);
      expect(result.success).toBe(true);

      const call = vi.mocked(globalThis.fetch).mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(call[1].body));
      expect(body.sql).toBe('SELECT * FROM users');
      expect(body.method).toBe('all');
      expect(body.binding).toBe('DB');
    });
  });

  describe('prepare().bind().first()', () => {
    it('sends method=first and returns single row', async () => {
      mockFetch({ id: 1, name: 'Alice' });

      const db = new ProxyD1Database(createClient(), 'DB');
      const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(1).first();

      expect(row).toEqual({ id: 1, name: 'Alice' });

      const call = vi.mocked(globalThis.fetch).mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(call[1].body));
      expect(body.method).toBe('first');
      expect(body.params).toEqual([1]);
    });

    it('returns null when no row found', async () => {
      mockFetch(null);

      const db = new ProxyD1Database(createClient(), 'DB');
      const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(999).first();

      expect(row).toBeNull();
    });

    it('returns specific column value when col is specified', async () => {
      mockFetch({ id: 1, name: 'Alice' });

      const db = new ProxyD1Database(createClient(), 'DB');
      const name = await db.prepare('SELECT * FROM users WHERE id = ?').bind(1).first('name');

      expect(name).toBe('Alice');
    });
  });

  describe('prepare().run()', () => {
    it('sends method=run and returns D1Result', async () => {
      mockFetch({ success: true, meta: { duration: 0.002, changes: 1 } });

      const db = new ProxyD1Database(createClient(), 'DB');
      const result = await db
        .prepare('UPDATE users SET name = ? WHERE id = ?')
        .bind('Bob', 1)
        .run();

      expect(result.success).toBe(true);
      const call = vi.mocked(globalThis.fetch).mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(String(call[1].body));
      expect(body.method).toBe('run');
      expect(body.params).toEqual(['Bob', 1]);
    });

    it('returns the rows of a RETURNING clause through the binding handler', async () => {
      const native = { results: [{ id: 1 }], success: true, meta: { changes: 1 } };
      const statement = { bind: () => statement, run: async () => native };
      const handler = createBindingHandler({
        __VOID_PROXY_TOKEN: 'internal',
        DB: { prepare: () => statement },
      });
      globalThis.fetch = vi.fn(async (input, init) =>
        handler.request(new URL(String(input)).pathname, {
          ...init,
          headers: { 'content-type': 'application/json', 'x-void-internal': 'internal' },
        }),
      ) as typeof fetch;

      const db = new ProxyD1Database(createClient(), 'DB');
      const result = await db
        .prepare('INSERT INTO users (name) VALUES (?) RETURNING id')
        .bind('Bob')
        .run();

      expect(result).toEqual(native);
    });
  });

  describe('prepare().raw()', () => {
    it('sends method=raw and returns array of arrays', async () => {
      mockFetch({
        columns: ['id', 'name'],
        results: [
          [1, 'Alice'],
          [2, 'Bob'],
        ],
      });

      const db = new ProxyD1Database(createClient(), 'DB');
      const rows = await db.prepare('SELECT * FROM users').raw();

      expect(rows).toEqual([
        [1, 'Alice'],
        [2, 'Bob'],
      ]);
    });

    it('includes column names when columnNames option is true', async () => {
      mockFetch({
        columns: ['id', 'name'],
        results: [[1, 'Alice']],
      });

      const db = new ProxyD1Database(createClient(), 'DB');
      const rows = await db.prepare('SELECT * FROM users').raw({ columnNames: true });

      expect(rows[0]).toEqual(['id', 'name']);
      expect(rows[1]).toEqual([1, 'Alice']);
    });
  });

  describe('batch()', () => {
    it('keeps independent bindings when reusing a prepared statement', async () => {
      mockFetch([
        { results: [], success: true, meta: {} },
        { results: [], success: true, meta: {} },
      ]);
      const db = new ProxyD1Database(createClient(), 'DB');
      const prepared = db.prepare('INSERT INTO users (name) VALUES (?)');
      const alice = prepared.bind('Alice');
      const bob = alice.bind('Bob');
      const results = await db.batch([alice, bob] as unknown as Array<D1PreparedStatement>);

      expect(results).toHaveLength(2);

      const call = vi.mocked(globalThis.fetch).mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(String(call[1].body)).statements).toEqual([
        { sql: 'INSERT INTO users (name) VALUES (?)', params: ['Alice'] },
        { sql: 'INSERT INTO users (name) VALUES (?)', params: ['Bob'] },
      ]);
      expect(prepared._params).toEqual([]);
      expect(call[0]).toBe('https://proxy.void.cloud/d1/batch');
    });
  });

  describe('exec()', () => {
    it('sends sql with method=run and returns D1ExecResult', async () => {
      mockFetch({ success: true, meta: { changes: 3, duration: 0.005 } });

      const db = new ProxyD1Database(createClient(), 'DB');
      const result = await db.exec('CREATE TABLE test (id INTEGER PRIMARY KEY)');

      expect(result.count).toBe(3);
      expect(result.duration).toBe(0.005);
    });
  });

  describe('createDb()', () => {
    it.each([
      { options: undefined, constraint: 'first-unconstrained' },
      { options: {}, constraint: 'first-unconstrained' },
      { options: { session: 'first-primary' as const }, constraint: 'first-primary' },
      { options: { session: 'first-unconstrained' as const }, constraint: 'first-unconstrained' },
    ])('starts the requested D1 session ($constraint)', ({ options, constraint }) => {
      const binding = new ProxyD1Database(createClient(), 'DB');
      const withSession = vi.spyOn(binding, 'withSession');

      createDb(binding as unknown as D1Database, options);

      expect(withSession).toHaveBeenCalledExactlyOnceWith(constraint);
    });

    it('runs Drizzle queries through the remote binding', async () => {
      const users = sqliteTable('users', { id: integer('id').primaryKey(), name: text('name') });
      const fetchMock = mockFetch({ columns: ['id', 'name'], results: [[1, 'Alice']] });

      const db = createDb(new ProxyD1Database(createClient(), 'DB') as unknown as D1Database);
      const rows = await db.select().from(users);

      expect(rows).toEqual([{ id: 1, name: 'Alice' }]);
      const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      const body = JSON.parse(String(call[1].body));
      expect(body.binding).toBe('DB');
      expect(body.method).toBe('raw');
      expect(body.sql).toMatch(/^select .* from "users"$/);
    });
  });

  describe('bind()', () => {
    it('replaces params only on the returned statement', async () => {
      const db = new ProxyD1Database(createClient(), 'DB');
      const stmt = db.prepare('SELECT * FROM users WHERE id = ?');

      const first = stmt.bind(1);
      const second = first.bind(2, 3);
      const unbound = second.bind();
      expect(stmt._params).toEqual([]);
      expect(first._params).toEqual([1]);
      expect(second._params).toEqual([2, 3]);
      expect(unbound._params).toEqual([]);
    });
  });

  describe('BLOB params', () => {
    let miniflare: Miniflare;
    let native: D1Database;

    beforeAll(async () => {
      miniflare = new Miniflare(
        convertV4MiniflareOptions({
          modules: true,
          script: 'export default {}',
          d1Databases: ['DB'],
        }),
      );
      native = await miniflare.getD1Database('DB');
    });

    afterAll(async () => {
      await miniflare.dispose();
    });

    function remoteDb() {
      const handler = createBindingHandler({ __VOID_PROXY_TOKEN: 'internal', DB: native });
      globalThis.fetch = vi.fn(async (input, init) =>
        handler.request(new URL(String(input)).pathname, {
          ...init,
          headers: { 'content-type': 'application/json', 'x-void-internal': 'internal' },
        }),
      ) as typeof fetch;
      return new ProxyD1Database(createClient(), 'DB');
    }

    const bytes = [0, 1, 2, 255];

    it.each([
      { name: 'Uint8Array', value: () => new Uint8Array(bytes), hex: '000102FF' },
      { name: 'ArrayBuffer', value: () => new Uint8Array(bytes).buffer, hex: '000102FF' },
      {
        name: 'Uint8Array view',
        value: () => new Uint8Array([9, ...bytes, 9]).subarray(1, 5),
        hex: '000102FF',
      },
      { name: 'Uint16Array', value: () => new Uint16Array([1, 258]), hex: '0102' },
      { name: 'DataView', value: () => new DataView(new Uint8Array(bytes).buffer), hex: '' },
    ])('stores a $name as a BLOB, like the native binding', async ({ name, value, hex }) => {
      const table = `blob_${name.replaceAll(/\W/g, '_')}`;
      await native.exec(`CREATE TABLE ${table} (via TEXT, data BLOB)`);
      await native.prepare(`INSERT INTO ${table} VALUES ('native', ?)`).bind(value()).run();
      const db = remoteDb();

      await db.prepare(`INSERT INTO ${table} VALUES ('run', ?)`).bind(value()).run();
      await db.batch([
        db.prepare(`INSERT INTO ${table} VALUES ('batch', ?)`).bind(value()),
      ] as unknown as Array<D1PreparedStatement>);

      const { results } = await native
        .prepare(`SELECT via, typeof(data) AS type, hex(data) AS hex FROM ${table}`)
        .all();
      expect(results).toEqual(
        ['native', 'run', 'batch'].map((via) => ({ via, type: 'blob', hex })),
      );
    });

    it('inserts into a Drizzle blob column, which binds a Buffer', async () => {
      const files = sqliteTable('files', {
        id: text('id').primaryKey(),
        data: blob('data', { mode: 'json' }),
      });
      await native.exec('CREATE TABLE files (id TEXT PRIMARY KEY, data BLOB)');
      const db = createDb(remoteDb() as unknown as D1Database);

      await db.insert(files).values({ id: 'a', data: { by: '日本' } });

      const { results } = await native
        .prepare('SELECT typeof(data) AS type, CAST(data AS TEXT) AS text FROM files')
        .all();
      expect(results).toEqual([{ type: 'blob', text: '{"by":"日本"}' }]);
    });
  });

  describe('a failed statement', () => {
    const duplicate = "INSERT INTO users (email) VALUES ('a@example.com')";
    let miniflare: Miniflare;
    let native: D1Database;

    beforeAll(async () => {
      miniflare = new Miniflare(
        convertV4MiniflareOptions({
          modules: true,
          script: 'export default {}',
          d1Databases: ['DB'],
        }),
      );
      native = await miniflare.getD1Database('DB');
      await native.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE)');
      await native.exec(duplicate);
    });

    afterAll(async () => {
      await miniflare.dispose();
    });

    it.each<[string, (db: ProxyD1Database) => Promise<unknown>, string]>([
      ['run()', (db) => db.prepare(duplicate).run(), 'UNIQUE constraint failed: users.email'],
      ['all()', (db) => db.prepare('SELEC 1').all(), 'near "SELEC": syntax error'],
      ['first()', (db) => db.prepare('SELECT * FROM missing').first(), 'no such table: missing'],
      ['raw()', (db) => db.prepare('SELECT nope FROM users').raw(), 'no such column: nope'],
      [
        'batch()',
        (db) => db.batch([db.prepare(duplicate)] as unknown as Array<D1PreparedStatement>),
        'UNIQUE constraint failed: users.email',
      ],
      ['exec()', (db) => db.exec('DROP TABLE missing'), 'no such table: missing'],
    ])('reports the D1 error of a failed %s', async (_method, call, message) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(call(connectDatabase(native))).rejects.toThrow(
        `remote: Proxy request failed with 500: D1_ERROR: ${message}`,
      );
    });
  });
});
