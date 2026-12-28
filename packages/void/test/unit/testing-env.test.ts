import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { getSession, getUser } from '../../src/runtime/auth/index.ts';
import type { AuthState } from '../../src/runtime/auth/index.ts';
import { db, getBookmark, setSession, sql } from '../../src/runtime/db/index.ts';
import { sendEmail } from '../../src/runtime/email/index.ts';
import { createEmailTestHarness } from '../../src/runtime/email/testing.ts';
import { requestLocal } from '../../src/runtime/handler/index.ts';
import { kv } from '../../src/runtime/kv/index.ts';
import { storage } from '../../src/runtime/storage/index.ts';
import { createTestEnv } from '../../src/testing/index.ts';
import type { TestEnv } from '../../src/testing/index.ts';
import { testEnvMiniflare } from '../../src/testing/rooms.ts';

const miniflareStarts = vi.hoisted(() => ({ count: 0 }));
vi.mock('miniflare', async (importOriginal) => {
  const actual = await importOriginal<typeof import('miniflare')>();
  return {
    ...actual,
    Miniflare: class extends actual.Miniflare {
      constructor(options: ConstructorParameters<typeof actual.Miniflare>[0]) {
        super(options);
        miniflareStarts.count++;
      }
    },
  };
});

const roots: Array<string> = [];
const envs: Array<TestEnv> = [];

afterEach(async () => {
  await Promise.all(envs.splice(0).map((env) => env.dispose()));
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-testing-'));
  roots.push(root);
  await Promise.all(
    Object.entries({
      'package.json': '{ "name": "fixture", "type": "module" }',
      ...files,
    }).map(async ([path, contents]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), contents);
    }),
  );
  return root;
}

async function start(root: string, vars?: Record<string, unknown>): Promise<TestEnv> {
  const env = await createTestEnv({ root, vars });
  envs.push(env);
  return env;
}

const NOTES_MIGRATIONS = {
  'db/migrations/0001_notes.sql': `CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX notes_text ON notes (text);
`,
  'db/migrations/0002_seed_note.sql': "INSERT INTO notes (text) VALUES ('first');\n",
};

const AUTHORS_PROJECT = {
  'void.config.ts': 'export default { auth: {} };\n',
  'db/migrations/0001_authors.sql': `CREATE TABLE authors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id INTEGER NOT NULL REFERENCES authors (id)
);
`,
};

async function counts(database: D1Database, tables: Array<string>): Promise<Array<unknown>> {
  return Promise.all(
    tables.map(
      async (table) => (await database.prepare(`select count(*) as n from "${table}"`).first())?.n,
    ),
  );
}

/** Insert a row with a value for every required column, whatever the auth schema names them. */
async function insertRow(database: D1Database, table: string): Promise<void> {
  const { results } = await database
    .prepare(`pragma table_info("${table}")`)
    .all<{ name: string; notnull: number; dflt_value: unknown }>();
  const required = results.filter((column) => column.notnull === 1 && column.dflt_value === null);
  await database
    .prepare(
      `insert into "${table}" (${required.map((column) => `"${column.name}"`).join(', ')}) values (${required.map(() => '?').join(', ')})`,
    )
    .bind(...required.map(() => '1'))
    .run();
}

const user = {
  id: 'u1',
  name: 'Ada',
  email: 'ada@example.com',
  emailVerified: true,
  image: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

describe('createTestEnv', () => {
  it('applies migrations to D1 and serves void/db, void/kv and void/storage', async () => {
    const t = await start(
      await project({
        ...NOTES_MIGRATIONS,
        'routes/notes.ts': `import { db } from 'void/db';
import { kv } from 'void/kv';
import { storage } from 'void/storage';
export const GET = () => Response.json({ db, kv, storage });
`,
      }),
    );
    expect(Object.keys(t.env).sort()).toEqual(['DB', 'KV', 'STORAGE']);

    const result = await t.run(async () => {
      await db.run(sql`insert into notes (text) values ('second')`);
      await kv.put('visits', '1');
      await storage.put('note.txt', 'hello');
      return {
        notes: await db.all(sql`select text from notes order by id`),
        visits: await kv.get('visits'),
        file: await (await storage.get('note.txt'))?.text(),
      };
    });

    expect(result).toEqual({
      notes: [{ text: 'first' }, { text: 'second' }],
      visits: '1',
      file: 'hello',
    });
    const applied = await (t.env.DB as D1Database)
      .prepare('select name from _void_migrations order by name')
      .all();
    expect(applied.results).toEqual([{ name: '0001_notes.sql' }, { name: '0002_seed_note.sql' }]);
  });

  it('gives each run() its own request scope', async () => {
    const t = await start(await project(NOTES_MIGRATIONS));
    const first = await t.run(async () => {
      const fresh = getBookmark() === null;
      setSession('first-primary');
      await db.all(sql`select text from notes`);
      return { fresh, bookmark: getBookmark() };
    });
    const second = await t.run(() => getBookmark());

    expect(first.fresh).toBe(true);
    expect(typeof first.bookmark).toBe('string');
    expect(second).toBeNull();
    expect(() => setSession('first-primary')).toThrow(/requires Void's request scope/);
  });

  it('starts request locals fresh in each run()', async () => {
    const t = await start(await project(NOTES_MIGRATIONS));
    const visits = requestLocal(() => ({ count: 0 }));
    const visit = () =>
      t.run(async () => {
        visits.get().count++;
        await Promise.resolve();
        return visits.get().count;
      });
    await expect(visit()).resolves.toBe(1);
    await expect(visit()).resolves.toBe(1);
  });

  it('gives a nested run() its own request scope and env', async () => {
    const outer = await start(await project(NOTES_MIGRATIONS));
    const inner = await start(await project(NOTES_MIGRATIONS));
    await inner.run(() => db.run(sql`update notes set text = 'inner'`));

    const result = await outer.run(async () => {
      setSession('first-primary');
      await db.all(sql`select text from notes`);
      const nested = await inner.run(async () => ({
        bookmark: getBookmark(),
        notes: await db.all(sql`select text from notes`),
      }));
      return { nested, notes: await db.all(sql`select text from notes`) };
    });

    expect(result.nested).toEqual({ bookmark: null, notes: [{ text: 'inner' }] });
    expect(result.notes).toEqual([{ text: 'first' }]);
  }, 20_000);

  it('sets the user and session only inside run()', async () => {
    const t = await start(await project({}));
    const state = { user, session: { id: 's1', userId: 'u1' } } as unknown as AuthState;

    expect(await t.run(() => getUser(), { user })).toEqual(user);
    expect(
      await t.run(() => ({ user: getUser(), state: getSession() }), { session: state }),
    ).toEqual({ user, state });
    expect(await t.run(() => getUser())).toBeNull();
    expect(getUser()).toBeNull();
  });

  it('creates only the bindings the app uses', async () => {
    const kvOnly = await start(
      await project({
        'routes/index.ts': "import { kv } from 'void/kv';\nexport const GET = () => kv;\n",
      }),
    );
    expect(Object.keys(kvOnly.env)).toEqual(['KV']);

    const none = await start(await project({}), { API_KEY: 'test' });
    expect(none.env).toEqual({ API_KEY: 'test' });
    expect(await none.run(() => 'ran')).toBe('ran');
  });

  it('uses configured binding names and lets vars replace a binding', async () => {
    const fake = { get: async () => 'fake' };
    const t = await start(
      await project({
        'void.config.ts': `export default { inference: { bindings: { db: 'APP_DB', kv: true } } };\n`,
        ...NOTES_MIGRATIONS,
      }),
      { KV: fake },
    );

    expect(Object.keys(t.env).sort()).toEqual(['APP_DB', 'KV']);
    expect(t.env.KV).toBe(fake);
  });

  describe('with bindings that vars replaces', () => {
    const ALL_BINDINGS = {
      ...NOTES_MIGRATIONS,
      'void.config.ts': 'export default { auth: {} };\n',
      'routes/notes.ts': `import { db } from 'void/db';
import { kv } from 'void/kv';
import { storage } from 'void/storage';
export const GET = () => Response.json({ db, kv, storage });
`,
    };
    /** Answers every query with one row, and records the SQL. */
    const fakeD1 = () => {
      const queries: Array<string> = [];
      const statement = {
        bind: () => statement,
        all: async () => ({ results: [{ text: 'fake' }], success: true, meta: {} }),
      };
      const database = {
        queries,
        prepare(query: string) {
          queries.push(query);
          return statement;
        },
        withSession: () => database,
      };
      return database;
    };
    const fakeKV = () => ({ get: vi.fn(async () => '"fake"'), delete: vi.fn() });
    const fakeR2 = () => ({ head: vi.fn(async () => ({ key: 'fake' })), delete: vi.fn() });

    const bindingsInMiniflare = async (t: TestEnv) =>
      Object.keys(await testEnvMiniflare.get(t)!.getBindings()).sort();

    beforeEach(() => {
      miniflareStarts.count = 0;
    });

    it('serves fakes for every binding without starting Miniflare', async () => {
      const [DB, KV, STORAGE] = [fakeD1(), fakeKV(), fakeR2()];
      const t = await start(await project(ALL_BINDINGS), { DB, KV, STORAGE });

      expect(miniflareStarts.count).toBe(0);
      expect(t.env).toEqual({ DB, KV, STORAGE });
      expect(DB.queries).toEqual([]);
      const read = () =>
        t.run(
          async () => ({
            notes: await db.all(sql`select text from notes`),
            visits: await kv.get('visits'),
            file: await storage.head('note.txt'),
            user: getUser()?.id,
          }),
          { user },
        );
      const expected = {
        notes: [{ text: 'fake' }],
        visits: 'fake',
        file: { key: 'fake' },
        user: 'u1',
      };
      expect(await read()).toEqual(expected);
      expect(DB.queries).toEqual(['select text from notes']);

      await t.reset();
      expect(await read()).toEqual(expected);
      expect(KV.delete).not.toHaveBeenCalled();
      expect(STORAGE.delete).not.toHaveBeenCalled();
    });

    it.each([
      ['D1', NOTES_MIGRATIONS, 'DB', fakeD1],
      [
        'KV',
        { 'routes/a.ts': "import { kv } from 'void/kv';\nexport const GET = () => kv;\n" },
        'KV',
        fakeKV,
      ],
      [
        'R2',
        {
          'routes/a.ts':
            "import { storage } from 'void/storage';\nexport const GET = () => storage;\n",
        },
        'STORAGE',
        fakeR2,
      ],
    ])('does not start Miniflare for a replaced %s binding', async (_kind, files, name, fake) => {
      const value = fake();
      const t = await start(await project(files), { [name]: value, API_KEY: 'test' });
      expect(miniflareStarts.count).toBe(0);
      expect(t.env).toEqual({ [name]: value, API_KEY: 'test' });
    });

    it('replaces bindings with a configured name and from worker config', async () => {
      const vars = { APP_DB: fakeD1(), REPORTS: fakeD1() };
      const t = await start(
        await project({
          ...NOTES_MIGRATIONS,
          'void.config.ts': `export default {
  inference: { bindings: { db: 'APP_DB' } },
  worker: { d1_databases: [{ binding: 'REPORTS', database_name: 'reports', database_id: 'x' }] },
};
`,
        }),
        vars,
      );
      expect(miniflareStarts.count).toBe(0);
      expect(t.env).toEqual(vars);
    });

    it('starts Miniflare with only the bindings that vars leaves', async () => {
      const KV = fakeKV();
      const t = await start(await project(ALL_BINDINGS), { KV });
      expect(miniflareStarts.count).toBe(1);
      expect(await bindingsInMiniflare(t)).toEqual(['DB', 'STORAGE']);

      const run = () =>
        t.run(async () => {
          const before = await db.all(sql`select text from notes order by id`);
          await db.run(sql`insert into notes (text) values ('second')`);
          return { before, visits: await kv.get('visits') };
        });
      expect(await run()).toEqual({ before: [{ text: 'first' }], visits: 'fake' });
      await t.reset();
      expect(await run()).toEqual({ before: [{ text: 'first' }], visits: 'fake' });
      expect(KV.delete).not.toHaveBeenCalled();
    });

    it('does not migrate a fake database when Miniflare starts for another binding', async () => {
      const DB = fakeD1();
      const t = await start(await project(ALL_BINDINGS), { DB });
      expect(await bindingsInMiniflare(t)).toEqual(['KV', 'STORAGE']);
      await t.run(() => kv.put('visits', 1));
      await t.reset();
      expect(await t.run(() => kv.get('visits'))).toBeNull();
      expect(DB.queries).toEqual([]);
    });

    it('fails for a room, which cannot use a fake', async () => {
      await expect(
        createTestEnv({
          root: await project(ALL_BINDINGS),
          rooms: true,
          vars: { DB: fakeD1(), KV: fakeKV(), LIMIT: 3 },
        }),
      ).rejects.toThrow(
        'testing: vars replaces DB and KV, but rooms run in a separate Worker that cannot use a fake binding. Remove DB and KV from vars, or test the code that uses the fake in a test env without rooms.',
      );
      expect(miniflareStarts.count).toBe(0);
    });
  });

  it.each([
    ['sends from email.from in void.config.ts', undefined, 'config@example.com'],
    ['lets vars replace email.from', { __VOID_EMAIL_FROM: 'vars@example.com' }, 'vars@example.com'],
  ])('%s', async (_name, vars, sender) => {
    const t = await start(
      await project({
        'void.config.ts': `export default { email: { from: 'config@example.com' } };\n`,
      }),
      vars,
    );
    const inbox = createEmailTestHarness();
    try {
      await expect(
        t.run(() => sendEmail({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' })),
      ).resolves.toMatchObject({ ok: true });
      expect(inbox.messages.map((message) => message.from.email)).toEqual([sender]);
    } finally {
      inbox.dispose();
    }
  });

  it('reset() empties every binding in place and applies migrations again', async () => {
    const t = await start(
      await project({
        ...NOTES_MIGRATIONS,
        'db/migrations/0003_tags.sql': `CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id INTEGER NOT NULL REFERENCES notes (id)
);
--> statement-breakpoint
CREATE VIEW tagged AS SELECT notes.text FROM notes JOIN tags ON tags.note_id = notes.id;
`,
        'routes/index.ts': `import { kv } from 'void/kv';
import { storage } from 'void/storage';
export const GET = () => [kv, storage];
`,
      }),
    );
    const database = t.env.DB as D1Database;
    await t.run(async () => {
      await db.run(sql`insert into notes (text) values ('second')`);
      await db.run(sql`insert into tags (note_id) values (2)`);
      await kv.put('visits', '1');
      await storage.put('a.txt', 'a');
    });

    await t.reset();

    expect(t.env.DB).toBe(database);
    expect(
      await t.run(async () => ({
        notes: await db.all(sql`select text from notes`),
        tagged: await db.all(sql`select * from tagged`),
        visits: await kv.get('visits'),
        files: (await storage.list()).objects.length,
      })),
    ).toEqual({ notes: [{ text: 'first' }], tagged: [], visits: null, files: 0 });
    // A captured binding still works after a reset.
    await database.prepare('insert into tags (note_id) values (1)').run();
    expect((await database.prepare('select id from tags').all()).results).toEqual([{ id: 1 }]);
  });

  it('reset() deletes rows, restarts IDs and keeps the migrated schema', async () => {
    const t = await start(await project(AUTHORS_PROJECT));
    const database = t.env.DB as D1Database;
    // A rebuilt schema would lose this row along with the migration records.
    await database
      .prepare("insert into _void_migrations (name, applied_at) values ('kept', 0)")
      .run();
    await database.batch([
      database.prepare("insert into authors (name) values ('a'), ('b')"),
      database.prepare('insert into posts (author_id) values (2)'),
    ]);
    await insertRow(database, 'user');
    // D1 adds its own _cf_METADATA table on the first session, which is no schema change.
    await database.withSession('first-primary').prepare('select 1').first();
    expect(
      await database.prepare("select name from sqlite_master where name = '_cf_METADATA'").first(),
    ).toEqual({ name: '_cf_METADATA' });

    await t.reset();

    expect(await counts(database, ['authors', 'posts', 'user'])).toEqual([0, 0, 0]);
    expect(
      await database.prepare("select name from _void_migrations where name = 'kept'").first(),
    ).toEqual({ name: 'kept' });
    // IDs restart as they do after a fresh migrate, and foreign keys still hold.
    await database.prepare("insert into authors (name) values ('c')").run();
    await database.prepare('insert into posts (author_id) values (1)').run();
    expect((await database.prepare('select id from posts').all()).results).toEqual([{ id: 1 }]);
    await expect(
      database.prepare('insert into posts (author_id) values (9)').run(),
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it('reset() rebuilds the schema when a test changed it', async () => {
    const t = await start(await project(AUTHORS_PROJECT));
    const database = t.env.DB as D1Database;
    await database
      .prepare("insert into _void_migrations (name, applied_at) values ('dropped', 0)")
      .run();
    await database.batch([
      database.prepare('create table scratch (id integer)'),
      database.prepare('alter table authors add column bio text'),
      database.prepare("insert into authors (name) values ('a')"),
    ]);

    await t.reset();

    const columns = await database.prepare('pragma table_info(authors)').all<{ name: string }>();
    expect(columns.results.map((column) => column.name)).toEqual(['id', 'name']);
    expect(
      await database.prepare("select name from sqlite_master where name = 'scratch'").first(),
    ).toBeNull();
    expect(
      await database.prepare("select name from _void_migrations where name = 'dropped'").first(),
    ).toBeNull();
    expect(await counts(database, ['authors', 'user'])).toEqual([0, 0]);
  });

  it('reset() rebuilds a schema with triggers', async () => {
    const t = await start(
      await project({
        'db/migrations/0001_invoices.sql': `CREATE TABLE invoices (id INTEGER PRIMARY KEY);
--> statement-breakpoint
CREATE TABLE audit (invoice_id INTEGER NOT NULL);
--> statement-breakpoint
CREATE TRIGGER invoices_deleted AFTER DELETE ON invoices BEGIN
  INSERT INTO audit (invoice_id) VALUES (old.id);
END;
`,
      }),
    );
    const database = t.env.DB as D1Database;
    await database.prepare('insert into invoices (id) values (1)').run();

    await t.reset();

    // Deleting rows would run the trigger and leave an audit row behind.
    expect(await counts(database, ['invoices', 'audit'])).toEqual([0, 0]);
  });

  it('reset() restores AUTOINCREMENT counters to where the migrations left them', async () => {
    const t = await start(
      await project({
        'db/migrations/0001_tickets.sql': `CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT);
--> statement-breakpoint
INSERT INTO tickets (id, title) VALUES (1024, 'reserved');
--> statement-breakpoint
DELETE FROM tickets;
`,
      }),
    );
    const database = t.env.DB as D1Database;
    const next = async () =>
      (await database.prepare("insert into tickets (title) values ('x') returning id").first())?.id;
    expect(await next()).toBe(1025);

    await t.reset();

    expect(await next()).toBe(1025);
  });

  it('reset() empties app tables whose names look internal', async () => {
    const t = await start(
      await project({
        'db/migrations/0001_events.sql': 'CREATE TABLE _void_events (id INTEGER PRIMARY KEY);\n',
      }),
    );
    const database = t.env.DB as D1Database;
    await database.prepare('insert into _void_events (id) values (1)').run();

    await t.reset();

    expect(await counts(database, ['_void_events'])).toEqual([0]);
  });

  it('creates bindings declared in a Wrangler config', async () => {
    const t = await start(
      await project({
        'wrangler.jsonc': `{
  // Declared by hand, not inferred from source.
  "kv_namespaces": [{ "binding": "CACHE", "id": "local" }],
  "r2_buckets": [{ "binding": "UPLOADS", "bucket_name": "uploads" }]
}
`,
      }),
    );

    expect(Object.keys(t.env).sort()).toEqual(['CACHE', 'UPLOADS']);
    await (t.env.CACHE as KVNamespace).put('k', 'v');
    expect(await (t.env.CACHE as KVNamespace).get('k')).toBe('v');
  });

  it('creates the Better Auth tables when auth is configured', async () => {
    const t = await start(await project({ 'void.config.ts': 'export default { auth: {} };\n' }));
    const tables = await (t.env.DB as D1Database)
      .prepare("select name from sqlite_master where type = 'table' order by name")
      .all<{ name: string }>();

    expect(tables.results.map((row) => row.name)).toEqual(
      expect.arrayContaining(['account', 'session', 'user', 'verification']),
    );
    await t.reset();
    expect(
      (await (t.env.DB as D1Database).prepare('select count(*) as n from user').first())?.n,
    ).toBe(0);
  });

  it('reports a failed migration and stops after dispose', async () => {
    await expect(
      createTestEnv({
        root: await project({ 'db/migrations/0001_bad.sql': 'CREATE TABLE (;\n' }),
      }),
    ).rejects.toThrow(/migration 0001_bad\.sql failed/);

    const t = await createTestEnv({ root: await project(NOTES_MIGRATIONS) });
    await t.dispose();
    await expect(t.run(() => 'late')).rejects.toThrow(/disposed/);
  });
});
