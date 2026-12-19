import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vite-plus/test';
import { findRowLosses } from '../../src/migrations/row-loss.ts';

const history = [
  {
    name: '0001_init.sql',
    sql: `CREATE TABLE users (id INTEGER PRIMARY KEY, role TEXT);
CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  title TEXT
);
CREATE TABLE tags (id INTEGER PRIMARY KEY, kind TEXT, position TEXT);
CREATE TABLE old_groups (id INTEGER PRIMARY KEY);
CREATE TABLE old_members (group_id INTEGER REFERENCES old_groups(id) ON DELETE CASCADE);`,
  },
];

const rows = `INSERT INTO users VALUES (1, 'admin'), (2, 'member');
INSERT INTO posts VALUES (10, 1, 'First'), (20, 2, 'Second');
INSERT INTO tags VALUES (1, 'red', '3'), (2, 'blue', '7');
INSERT INTO old_groups VALUES (1);
INSERT INTO old_members VALUES (1);`;

/** Runs a migration on real rows as D1 does, and returns how many posts are left. */
function applyToRows(sql: string): number {
  using db = new DatabaseSync(':memory:');
  db.exec(history[0].sql);
  db.exec(rows);
  db.exec('BEGIN');
  db.exec(sql);
  db.exec('COMMIT');
  const { count } = db.prepare('SELECT count(*) AS count FROM posts').get() as { count: number };
  return count;
}

const rebuildTags = (columns: string, values: string) => `CREATE TABLE new_tags (${columns});
INSERT INTO new_tags SELECT ${values} FROM tags;
DROP TABLE tags;
ALTER TABLE new_tags RENAME TO tags;`;

const rebuildUsers = `CREATE TABLE new_users (id INTEGER PRIMARY KEY, role TEXT DEFAULT 'member');
INSERT INTO new_users SELECT * FROM users;
DROP TABLE users;
ALTER TABLE new_users RENAME TO users;`;

function findRowLoss(applied: typeof history, migration: (typeof history)[number]) {
  const names = new Set(applied.map(({ name }) => name));
  return findRowLosses([...applied, migration], names)[0]?.loss;
}

describe('findRowLosses', () => {
  // Each of these keeps every post, though some fail on the row the check fills a table with.
  it.each([
    {
      change: 'adds a unique index',
      sql: `${rebuildTags('id INTEGER PRIMARY KEY, kind TEXT', 'id, kind')}
CREATE UNIQUE INDEX tags_kind ON tags(kind);`,
    },
    {
      change: 'adds a CHECK the filled row does not meet',
      sql: rebuildTags(
        "id INTEGER PRIMARY KEY, kind TEXT CHECK (kind IN ('red', 'blue'))",
        'id, kind',
      ),
    },
    {
      change: 'maps known values into a NOT NULL column',
      sql: rebuildTags(
        'id INTEGER PRIMARY KEY, kind INTEGER NOT NULL',
        "id, CASE kind WHEN 'red' THEN 1 WHEN 'blue' THEN 2 END",
      ),
    },
    {
      change: 'casts a column in a STRICT table',
      sql: rebuildTags(
        'id INTEGER PRIMARY KEY, position INTEGER',
        'id, CAST(position AS INTEGER)',
      ).replace(');', ') STRICT;'),
    },
    {
      change: 'backfills a NOT NULL column from another table',
      sql: rebuildTags(
        'id INTEGER PRIMARY KEY, title TEXT NOT NULL',
        'id, (SELECT title FROM posts WHERE posts.id = tags.id * 10)',
      ),
    },
    {
      change: 'copies rows inside a table and drops a backup of it',
      sql: `INSERT INTO tags (id, kind) SELECT id + 100, kind FROM tags WHERE kind = 'red';
CREATE TABLE tag_backup AS SELECT * FROM tags;
DROP TABLE tag_backup;`,
    },
    {
      change: 'drops a table and the only table that references it',
      sql: 'DROP TABLE old_groups; DROP TABLE old_members;',
    },
    {
      change: 'rebuilds a referenced table and restores the rows',
      sql: `CREATE TABLE posts_backup AS SELECT * FROM posts;
${rebuildUsers}
INSERT INTO posts SELECT * FROM posts_backup;
DROP TABLE posts_backup;`,
    },
  ])('reports nothing for a migration that $change', ({ sql }) => {
    expect(applyToRows(sql)).toBe(2);
    expect(findRowLoss(history, { name: '0002.sql', sql })).toBeUndefined();
  });

  it.each([
    { change: 'rebuilds a referenced table', sql: rebuildUsers },
    {
      change: 'also adds a CHECK the filled row does not meet',
      sql: rebuildUsers.replace('role TEXT', "role TEXT CHECK (role IN ('admin', 'member'))"),
    },
  ])('reports the posts a migration loses when it $change', ({ sql }) => {
    expect(applyToRows(sql)).toBe(0);
    expect(findRowLoss(history, { name: '0002.sql', sql })).toEqual({
      dropped: ['users'],
      deleted: ['posts'],
      cleared: [],
    });
  });

  it('reports posts when a filled table without an action would block the drop', () => {
    const orders = {
      name: '0002_orders.sql',
      sql: 'CREATE TABLE orders (user_id INTEGER REFERENCES users(id));',
    };
    // With no orders, D1 drops `users` and the posts go with it.
    expect(applyToRows(`${orders.sql}\n${rebuildUsers}`)).toBe(0);
    expect(findRowLoss([...history, orders], { name: '0003.sql', sql: rebuildUsers })).toEqual({
      dropped: ['users'],
      deleted: ['posts'],
      cleared: [],
    });
  });

  it('reports nothing for a DELETE that cascades', () => {
    const sql = 'DELETE FROM users WHERE id = 1; CREATE TABLE t (id); DROP TABLE t;';
    expect(applyToRows(sql)).toBe(1);
    expect(findRowLoss(history, { name: '0002.sql', sql })).toBeUndefined();
  });
});
