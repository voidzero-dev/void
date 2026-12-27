import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDestructiveSql } from '@void/deploy-core';
import { afterEach, beforeEach, describe, it, expect } from 'vite-plus/test';
import { classifyMigration } from '../../src/migrations/plan.ts';
import { assertJournalCoherence, validateMigrations } from '../../src/migrations/validate.ts';

const destructive = (sql: string) => isDestructiveSql(sql, 'sqlite');

describe('isDestructiveSql', () => {
  it('detects DROP TABLE', () => {
    expect(destructive('DROP TABLE users;')).toBe(true);
  });

  it('detects DROP TABLE case-insensitive', () => {
    expect(destructive('drop table users;')).toBe(true);
    expect(destructive('Drop Table users;')).toBe(true);
  });

  it('detects DROP COLUMN', () => {
    expect(destructive('ALTER TABLE users DROP COLUMN email;')).toBe(true);
  });

  it('detects ALTER TABLE ... RENAME', () => {
    expect(destructive('ALTER TABLE users RENAME TO people;')).toBe(true);
  });

  it('returns false for safe SQL', () => {
    expect(destructive('CREATE TABLE users (id TEXT PRIMARY KEY);')).toBe(false);
  });

  it.each(['NULL', 'DEFAULT'])('allows foreign-key SET %s actions in table DDL', (action) => {
    const reference = `REFERENCES users(id) ON UPDATE NO ACTION ON DELETE SET ${action}`;
    expect(destructive(`CREATE TABLE posts (userId TEXT ${reference});`)).toBe(false);
    expect(destructive(`CREATE TEMP TABLE posts (userId TEXT ${reference});`)).toBe(false);
    expect(destructive(`ALTER TABLE posts ADD COLUMN userId TEXT ${reference};`)).toBe(false);
    expect(
      destructive(`CREATE TABLE posts (userId TEXT ${reference}); UPDATE users SET name = NULL;`),
    ).toBe(true);
  });

  it('does not treat a stored trigger body as a write', () => {
    const trigger =
      'CREATE TRIGGER clear_names AFTER INSERT ON posts BEGIN UPDATE users SET name = NULL; SELECT CASE WHEN 1 THEN 2 END; END;';
    expect(destructive(trigger)).toBe(false);
    // Statements after the trigger are still checked.
    expect(destructive(`${trigger}\nDELETE FROM users;`)).toBe(true);
    // An unterminated body is split at its first `;`, so it cannot hide a later statement.
    expect(destructive('CREATE TRIGGER t AFTER INSERT ON p SELECT 1; DROP TABLE users;')).toBe(
      true,
    );
  });

  it('treats DROP and CREATE of the same trigger as a replace, and any other drop as destructive', () => {
    const create = (name: string) =>
      `CREATE TRIGGER ${name} -- void:managed\nAFTER INSERT ON \`p\`\nFOR EACH ROW\nBEGIN\n  SELECT 1;\nEND;`;
    const breakpoint = '\n--> statement-breakpoint\n';
    expect(destructive(['DROP TRIGGER `t`;', create('`t`')].join(breakpoint))).toBe(false);
    expect(destructive(['DROP TRIGGER IF EXISTS "T";', create('t')].join(breakpoint))).toBe(false);
    expect(destructive('DROP TRIGGER `t`;')).toBe(true);
    // A rename drops the old name, like a table rename.
    expect(destructive(['DROP TRIGGER `old`;', create('`new`')].join(breakpoint))).toBe(true);
    // A quoted name cannot smuggle a statement past the check.
    expect(destructive(['DROP TRIGGER `t`;', create('`t; DROP TABLE users`')].join(''))).toBe(true);
  });

  it('returns false for bounded INSERT/UPDATE/DELETE', () => {
    expect(destructive("INSERT INTO users VALUES ('1', 'test');")).toBe(false);
    expect(destructive("UPDATE users SET name = 'test' WHERE id = '1';")).toBe(false);
    expect(destructive("DELETE FROM users WHERE id = '1';")).toBe(false);
  });

  it('detects unbounded UPDATE and DELETE', () => {
    expect(destructive("UPDATE users SET name = 'test';")).toBe(true);
    expect(destructive('DELETE FROM users;')).toBe(true);
  });

  it('detects unbounded writes per statement', () => {
    expect(destructive("DELETE FROM users; UPDATE posts SET name = 'test' WHERE id = '1';")).toBe(
      true,
    );
    expect(destructive("UPDATE users SET name = (SELECT name FROM posts WHERE id = '1');")).toBe(
      true,
    );
  });

  it('does not treat nested WHERE clauses as the UPDATE or DELETE bound', () => {
    expect(destructive('DELETE FROM users WHERE id IN (SELECT id FROM posts WHERE ok = 1);')).toBe(
      false,
    );
    expect(destructive('UPDATE users SET name = name WHERE id IN (SELECT id FROM posts);')).toBe(
      false,
    );
  });

  it('returns false for ADD COLUMN', () => {
    expect(destructive('ALTER TABLE users ADD COLUMN age INTEGER;')).toBe(false);
  });

  it('detects TRUNCATE TABLE', () => {
    expect(destructive('TRUNCATE TABLE users;')).toBe(true);
    expect(destructive('truncate table users;')).toBe(true);
  });

  it('detects TRUNCATE without TABLE keyword (PostgreSQL)', () => {
    expect(destructive('TRUNCATE users;')).toBe(true);
    expect(destructive('truncate users, posts;')).toBe(true);
  });
});

describe('isDestructiveSql outside SQLite', () => {
  it('checks PostgreSQL and MySQL triggers like any other statement', () => {
    const postgres = [
      'CREATE TRIGGER t AFTER INSERT ON posts FOR EACH ROW EXECUTE FUNCTION f();',
      'DROP TABLE users;',
      'CREATE FUNCTION g() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql;',
    ].join('\n');
    const mysql = [
      'CREATE TRIGGER a BEFORE INSERT ON posts FOR EACH ROW SET NEW.x = 1;',
      'DROP TABLE old_t;',
      'CREATE TRIGGER b AFTER INSERT ON posts FOR EACH ROW BEGIN UPDATE c SET n = n + 1 WHERE id = 1; END;',
    ].join('\n');

    expect(isDestructiveSql(postgres, 'postgresql')).toBe(true);
    expect(isDestructiveSql(mysql, 'mysql')).toBe(true);
    // Even read as SQLite, a trigger can't hide the statements after its first `;` without a body.
    expect(destructive(postgres)).toBe(true);
    expect(destructive(mysql)).toBe(true);
  });

  it('keeps the trigger replace rule to SQLite', () => {
    const replace =
      'DROP TRIGGER t;\nCREATE TRIGGER t AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();';

    expect(isDestructiveSql(replace, 'postgresql')).toBe(true);
  });

  it('flags a MySQL index or key rename', () => {
    expect(isDestructiveSql('ALTER TABLE users RENAME INDEX a TO b;', 'mysql')).toBe(true);
    expect(isDestructiveSql('ALTER TABLE users RENAME KEY a TO b;', 'mysql')).toBe(true);
  });

  it('flags a PostgreSQL constraint rename', () => {
    expect(
      isDestructiveSql(
        'ALTER TABLE users RENAME CONSTRAINT users_pkey TO people_pkey;',
        'postgresql',
      ),
    ).toBe(true);
  });
});

describe('validateMigrations', () => {
  it('returns validated files for safe migrations', () => {
    const result = validateMigrations(
      [
        { name: '001_create.sql', sql: 'CREATE TABLE users (id TEXT);' },
        { name: '002_add_col.sql', sql: 'ALTER TABLE users ADD COLUMN name TEXT;' },
      ],
      'sqlite',
    );
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      name: '001_create.sql',
      sql: 'CREATE TABLE users (id TEXT);',
      destructive: false,
    });
  });

  it('allows destructive migration with pragma', () => {
    const sql = '-- void:allow-destructive\nDROP TABLE old_users;';
    const result = validateMigrations([{ name: '003_drop.sql', sql }], 'sqlite');
    expect(result).toHaveLength(1);
    expect(result[0].destructive).toBe(true);
  });

  it('throws for destructive migration without pragma', () => {
    expect(() =>
      validateMigrations([{ name: '003_drop.sql', sql: 'DROP TABLE old_users;' }], 'sqlite'),
    ).toThrow('Destructive migrations detected');
  });

  it('includes all failing filenames in error', () => {
    expect(() =>
      validateMigrations(
        [
          { name: '003_drop.sql', sql: 'DROP TABLE a;' },
          { name: '004_rename.sql', sql: 'ALTER TABLE b RENAME TO c;' },
        ],
        'sqlite',
      ),
    ).toThrow(/003_drop\.sql[\s\S]*004_rename\.sql/);
  });

  it('handles empty list', () => {
    const result = validateMigrations([], 'sqlite');
    expect(result).toEqual([]);
  });
});

describe('classifyMigration', () => {
  it('does not reject CREATE TRIGGER bodies as transaction control', () => {
    const plan = classifyMigration({
      name: '001_trigger.sql',
      sql: [
        'CREATE TRIGGER users_updated',
        'AFTER UPDATE ON users',
        'BEGIN',
        "  INSERT INTO audit_log(message) VALUES('updated');",
        'END;',
      ].join('\n'),
    });

    expect(plan).toEqual(
      expect.objectContaining({
        kind: 'legacy-unsplit-multi-statement',
        stability: 'legacy',
      }),
    );
  });

  it('still rejects explicit transaction-control statements', () => {
    expect(() =>
      classifyMigration({
        name: '001_tx.sql',
        sql: 'BEGIN;\nCREATE TABLE users (id TEXT);\nCOMMIT;',
      }),
    ).toThrow('contains BEGIN');
  });
});

describe('assertJournalCoherence', () => {
  let root: string;
  let migrationsDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'void-journal-'));
    migrationsDir = join(root, 'db', 'migrations');
    await mkdir(join(migrationsDir, 'meta'), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeJournal(tags: Array<string>): Promise<void> {
    const entries = tags.map((tag, idx) => ({
      idx,
      version: '7',
      when: Date.now(),
      tag,
      breakpoints: true,
    }));
    await writeFile(join(migrationsDir, 'meta', '_journal.json'), journalWith(entries));
  }

  function journalWith(entries: unknown): string {
    return JSON.stringify({ version: '7', dialect: 'sqlite', entries });
  }

  it('passes when disk and journal match', async () => {
    await writeJournal(['0000_silent_the_anarchist']);
    expect(() =>
      assertJournalCoherence(migrationsDir, [
        { name: '0000_silent_the_anarchist.sql', sql: 'CREATE TABLE posts (id TEXT);' },
      ]),
    ).not.toThrow();
  });

  it('passes on an empty project with no journal and no files', async () => {
    await rm(migrationsDir, { recursive: true, force: true });
    expect(() => assertJournalCoherence(migrationsDir, [])).not.toThrow();
  });

  it('throws when a .sql file has no matching journal entry', async () => {
    await writeJournal(['0000_silent_the_anarchist']);
    expect(() =>
      assertJournalCoherence(migrationsDir, [
        { name: '0000_silent_the_anarchist.sql', sql: 'CREATE TABLE posts (id TEXT);' },
        { name: '0000_create_posts.sql', sql: 'CREATE TABLE IF NOT EXISTS posts (id TEXT);' },
      ]),
    ).toThrow(/0000_create_posts\.sql/);
  });

  it('throws when a journal entry has no matching .sql file', async () => {
    await writeJournal(['0000_silent_the_anarchist', '0001_add_author']);
    expect(() =>
      assertJournalCoherence(migrationsDir, [
        { name: '0000_silent_the_anarchist.sql', sql: 'CREATE TABLE posts (id TEXT);' },
      ]),
    ).toThrow(/0001_add_author\.sql/);
  });

  it('passes in legacy mode: files on disk but no journal at all', async () => {
    await rm(join(migrationsDir, 'meta', '_journal.json'), { force: true });
    expect(() =>
      assertJournalCoherence(migrationsDir, [
        { name: '0000_create_posts.sql', sql: 'CREATE TABLE posts (id TEXT);' },
        { name: '0001_add_author.sql', sql: 'ALTER TABLE posts ADD COLUMN author TEXT;' },
      ]),
    ).not.toThrow();
  });

  it('passes on a placeholder journal: empty entries, disk files, no snapshots (kitchen-sink shape)', async () => {
    await writeJournal([]);
    expect(() =>
      assertJournalCoherence(migrationsDir, [
        { name: '001_create_notes.sql', sql: 'CREATE TABLE notes (id TEXT);' },
        { name: '002_create_queue_results.sql', sql: 'CREATE TABLE queue_results (id TEXT);' },
      ]),
    ).not.toThrow();
  });

  it('throws on an empty-entries journal when a snapshot is also present', async () => {
    await writeJournal([]);
    await writeFile(
      join(migrationsDir, 'meta', '0000_snapshot.json'),
      JSON.stringify({ id: 'abc' }),
    );

    let message = '';
    try {
      assertJournalCoherence(migrationsDir, [
        { name: '0000_create_posts.sql', sql: 'CREATE TABLE posts (id TEXT);' },
      ]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('has no entries');
    expect(message).toContain('db/migrations/meta/0000_snapshot.json');
    expect(message).toContain('partial drizzle-kit state');
  });

  it('throws on an empty-entries journal with a snapshot even when no .sql files remain', async () => {
    await writeJournal([]);
    await writeFile(
      join(migrationsDir, 'meta', '0000_snapshot.json'),
      JSON.stringify({ id: 'abc' }),
    );

    let message = '';
    try {
      assertJournalCoherence(migrationsDir, []);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('has no entries');
    expect(message).toContain('db/migrations/meta/0000_snapshot.json');
    expect(message).toContain('partial drizzle-kit state');
  });

  it('throws on an empty-entries journal when the bundled migrations.js is still present', async () => {
    await writeJournal([]);
    await writeFile(join(migrationsDir, 'migrations.js'), 'export default {};\n');

    let message = '';
    try {
      assertJournalCoherence(migrationsDir, []);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('has no entries');
    expect(message).toContain('db/migrations/migrations.js');
    expect(message).toContain('partial drizzle-kit state');
  });

  it('throws when _journal.json is missing but a meta/*_snapshot.json is present', async () => {
    await rm(join(migrationsDir, 'meta', '_journal.json'), { force: true });
    await writeFile(
      join(migrationsDir, 'meta', '0000_snapshot.json'),
      JSON.stringify({ id: 'abc' }),
    );

    let message = '';
    try {
      assertJournalCoherence(migrationsDir, [
        { name: '0000_create_posts.sql', sql: 'CREATE TABLE posts (id TEXT);' },
      ]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('db/migrations/meta/_journal.json is missing');
    expect(message).toContain('db/migrations/meta/0000_snapshot.json');
    expect(message).toContain('partial drizzle-kit state');
  });

  it('throws when _journal.json is missing but migrations.js (bundled mode) is present', async () => {
    await rm(join(migrationsDir, 'meta', '_journal.json'), { force: true });
    await writeFile(join(migrationsDir, 'migrations.js'), 'export default {};\n');

    let message = '';
    try {
      assertJournalCoherence(migrationsDir, [
        { name: '0000_create_posts.sql', sql: 'CREATE TABLE posts (id TEXT);' },
      ]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('db/migrations/meta/_journal.json is missing');
    expect(message).toContain('db/migrations/migrations.js');
    expect(message).toContain('partial drizzle-kit state');
  });

  it.each([
    ['journal.entries is null', journalWith(null), '`entries` array'],
    ['journal.entries is an object', journalWith({ '0': 'foo' }), '`entries` array'],
    ['the journal file is JSON null', 'null', '`entries` array'],
    ['the journal file is a JSON number', '0', '`entries` array'],
    ['the journal file is a JSON array', '[]', '`entries` array'],
    [
      'top-level `version` is missing',
      JSON.stringify({ dialect: 'sqlite', entries: [] }),
      'string `version`',
    ],
    [
      'top-level `dialect` is missing',
      JSON.stringify({ version: '7', entries: [] }),
      'string `dialect`',
    ],
    [
      'top-level `version` is a number',
      JSON.stringify({ version: 7, dialect: 'sqlite', entries: [] }),
      'string `version`',
    ],
    ['a journal entry is null', journalWith([null]), 'entry at index 0 is missing required fields'],
    [
      'a journal entry is missing `tag`',
      journalWith([{ idx: 0, version: '7', when: 0, tag: '0000_ok', breakpoints: true }, {}]),
      'entry at index 1 is missing required fields',
    ],
    [
      'a journal entry has a non-string `tag`',
      journalWith([{ idx: 0, version: '7', when: 0, tag: 42, breakpoints: true }]),
      'entry at index 0 is missing required fields',
    ],
    [
      'a journal entry is missing `idx`',
      journalWith([{ version: '7', when: 0, tag: '0000_no_idx', breakpoints: true }]),
      'entry at index 0 is missing required fields',
    ],
    [
      'a journal entry has a non-number `idx`',
      journalWith([{ idx: '0', version: '7', when: 0, tag: '0000_str_idx', breakpoints: true }]),
      'entry at index 0 is missing required fields',
    ],
    [
      'a journal entry is missing `breakpoints`',
      journalWith([{ idx: 0, version: '7', when: 0, tag: '0000_no_breakpoints' }]),
      'entry at index 0 is missing required fields',
    ],
    [
      'a journal entry is missing `version`',
      journalWith([{ idx: 0, when: 0, tag: '0000_no_version', breakpoints: true }]),
      'entry at index 0 is missing required fields',
    ],
  ])('throws an actionable error when %s', async (_case, journal, fragment) => {
    await writeFile(join(migrationsDir, 'meta', '_journal.json'), journal);
    expect(() => assertJournalCoherence(migrationsDir, [])).toThrow(
      new RegExp(`db/migrations/meta/_journal\\.json is malformed: [\\s\\S]*${fragment}`),
    );
  });

  it.each([
    ['a snapshot without an entry', ['0001', '0002'], '0002_snapshot.json has no entry'],
    ['no snapshot for the last entry', [], '0001_snapshot.json is missing, for 0001_second.sql'],
  ])('with `snapshots`, throws for %s', async (_case, snapshots, expected) => {
    await writeJournal(['0000_first', '0001_second']);
    for (const prefix of snapshots) {
      await writeFile(
        join(migrationsDir, 'meta', `${prefix}_snapshot.json`),
        JSON.stringify({ id: prefix, prevId: `before-${prefix}` }),
      );
    }
    const files = [
      { name: '0000_first.sql', sql: 'SELECT 1;' },
      { name: '0001_second.sql', sql: 'SELECT 1;' },
    ];
    const check = (options?: { snapshots: boolean }) =>
      assertJournalCoherence(migrationsDir, files, undefined, options);

    expect(() => check({ snapshots: true })).toThrow(expected);
    // Applying migrations doesn't read the snapshots.
    expect(() => check()).not.toThrow();
  });

  it('needs a snapshot only for the last entry', async () => {
    // What the guide for hand-written migrations sets up.
    await writeJournal(['0000_first', '0001_second']);
    await writeFile(
      join(migrationsDir, 'meta', '0001_snapshot.json'),
      JSON.stringify({ id: 'a', prevId: 'none' }),
    );

    assertJournalCoherence(
      migrationsDir,
      [
        { name: '0000_first.sql', sql: 'SELECT 1;' },
        { name: '0001_second.sql', sql: 'SELECT 1;' },
      ],
      undefined,
      { snapshots: true },
    );
  });

  it('mentions both orphans and missing entries together', async () => {
    await writeJournal(['0000_first', '0001_second']);
    let message = '';
    try {
      assertJournalCoherence(migrationsDir, [
        { name: '0000_first.sql', sql: 'SELECT 1;' },
        { name: '0002_orphan.sql', sql: 'SELECT 1;' },
      ]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('0002_orphan.sql');
    expect(message).toContain('0001_second.sql');
  });

  it('throws when _journal.json contains duplicate tag entries', async () => {
    await writeFile(
      join(migrationsDir, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: [
          {
            idx: 0,
            version: '7',
            when: 1_700_000_000_000,
            tag: '0000_initial',
            breakpoints: true,
          },
          {
            idx: 1,
            version: '7',
            when: 1_700_000_000_001,
            tag: '0000_initial',
            breakpoints: true,
          },
        ],
      }),
    );
    let message = '';
    try {
      assertJournalCoherence(migrationsDir, [
        { name: '0000_initial.sql', sql: 'CREATE TABLE posts (id TEXT);' },
      ]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('duplicate');
    expect(message).toContain('0000_initial');
  });

  it('names files under the source directory', async () => {
    const sourceRelative = (path: string) => `src/${path}`;

    await writeJournal(['0000_initial']);
    expect(() =>
      assertJournalCoherence(
        migrationsDir,
        [
          { name: '0000_initial.sql', sql: 'CREATE TABLE posts (id TEXT);' },
          { name: '0001_orphan.sql', sql: 'SELECT 1;' },
        ],
        sourceRelative,
      ),
    ).toThrow('  - src/db/migrations/0001_orphan.sql');

    await rm(join(migrationsDir, 'meta', '_journal.json'));
    await writeFile(
      join(migrationsDir, 'meta', '0000_snapshot.json'),
      JSON.stringify({ id: 'abc' }),
    );
    expect(() => assertJournalCoherence(migrationsDir, [], sourceRelative)).toThrow(
      'src/db/migrations/meta/0000_snapshot.json',
    );
  });
});
