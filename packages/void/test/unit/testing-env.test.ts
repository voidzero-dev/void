import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { getSession, getUser } from '../../src/runtime/auth/index.ts';
import type { AuthState } from '../../src/runtime/auth/index.ts';
import { db, getBookmark, setSession, sql } from '../../src/runtime/db/index.ts';
import { kv } from '../../src/runtime/kv/index.ts';
import { storage } from '../../src/runtime/storage/index.ts';
import { createTestEnv } from '../../src/testing/index.ts';
import type { TestEnv } from '../../src/testing/index.ts';

const roots: Array<string> = [];
const envs: Array<TestEnv> = [];

afterEach(async () => {
  await Promise.all(envs.splice(0).map((env) => env.dispose()));
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'void-testing-'));
  roots.push(root);
  for (const [path, contents] of Object.entries({
    'package.json': '{ "name": "fixture", "type": "module" }',
    ...files,
  })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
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
      project({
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
    const t = await start(project(NOTES_MIGRATIONS));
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

  it('sets the user and session only inside run()', async () => {
    const t = await start(project({}));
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
      project({
        'routes/index.ts': "import { kv } from 'void/kv';\nexport const GET = () => kv;\n",
      }),
    );
    expect(Object.keys(kvOnly.env)).toEqual(['KV']);

    const none = await start(project({}), { API_KEY: 'test' });
    expect(none.env).toEqual({ API_KEY: 'test' });
    expect(await none.run(() => 'ran')).toBe('ran');
  });

  it('uses configured binding names and lets vars replace a binding', async () => {
    const fake = { get: async () => 'fake' };
    const t = await start(
      project({
        'void.config.ts': `export default { inference: { bindings: { db: 'APP_DB', kv: true } } };\n`,
        ...NOTES_MIGRATIONS,
      }),
      { KV: fake },
    );

    expect(Object.keys(t.env).sort()).toEqual(['APP_DB', 'KV']);
    expect(t.env.KV).toBe(fake);
  });

  it('reset() empties every binding and applies migrations again', async () => {
    const t = await start(
      project({
        ...NOTES_MIGRATIONS,
        'routes/index.ts': "import { kv } from 'void/kv';\nexport const GET = () => kv;\n",
      }),
    );
    await t.run(async () => {
      await db.run(sql`insert into notes (text) values ('second')`);
      await kv.put('visits', '1');
    });

    await t.reset();

    expect(
      await t.run(async () => ({
        notes: await db.all(sql`select text from notes`),
        visits: await kv.get('visits'),
      })),
    ).toEqual({ notes: [{ text: 'first' }], visits: null });
  });

  it('reports a failed migration and stops after dispose', async () => {
    await expect(
      createTestEnv({
        root: project({ 'db/migrations/0001_bad.sql': 'CREATE TABLE (;\n' }),
      }),
    ).rejects.toThrow(/migration 0001_bad\.sql failed/);

    const t = await createTestEnv({ root: project(NOTES_MIGRATIONS) });
    await t.dispose();
    await expect(t.run(() => 'late')).rejects.toThrow(/disposed/);
  });
});
