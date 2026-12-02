import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  DRIZZLE_KIT_HOOKS_FILE,
  DRIZZLE_KIT_NODE_SQLITE_FILE,
  drizzleKitNodeFlags,
} from '../../src/drizzle/kit-hooks.ts';

const BIG = 9_007_199_254_740_993n; // 2^53 + 1

const roots: Array<string> = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'void-kit-hooks-'));
  roots.push(root);
  return root;
}

type NodeSqliteModule = typeof import('node:sqlite');

async function importWrapper(root: string): Promise<NodeSqliteModule> {
  drizzleKitNodeFlags(root);
  const wrapper: NodeSqliteModule = await import(
    pathToFileURL(join(root, '.void', DRIZZLE_KIT_NODE_SQLITE_FILE)).href
  );
  return wrapper;
}

describe('drizzle-kit hooks', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the hooks by a short file URL, not inline source', () => {
    const root = fixture();
    const flags = drizzleKitNodeFlags(root);
    expect(flags).toEqual([
      '--import',
      pathToFileURL(join(root, '.void', DRIZZLE_KIT_HOOKS_FILE)).href,
    ]);
    // A second call reuses the files.
    expect(drizzleKitNodeFlags(root)).toEqual(flags);
  });

  it('reads INTEGERs past 2^53 without throwing, and safe ones as numbers', async () => {
    const root = fixture();
    const { DatabaseSync } = await importWrapper(root);
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER, s TEXT)');
      const insert = db.prepare('INSERT INTO t (v, s) VALUES (?, ?)');
      expect(insert.run(BIG, 'big')).toEqual({ changes: 1, lastInsertRowid: 1 });
      insert.run(7, 'small');

      const select = db.prepare('SELECT id, v, s FROM t ORDER BY id');
      expect(select.all()).toEqual([
        { id: 1, v: BIG, s: 'big' },
        { id: 2, v: 7, s: 'small' },
      ]);
      expect(select.get()).toEqual({ id: 1, v: BIG, s: 'big' });
      expect([...select.iterate()].map((row) => row.v)).toEqual([BIG, 7]);
      select.setReturnArrays(true);
      expect(select.all()).toEqual([
        [1, BIG, 'big'],
        [2, 7, 'small'],
      ]);
    } finally {
      db.close();
    }
  });

  it('returns BigInts unchanged to a caller that asks for them', async () => {
    const root = fixture();
    const { DatabaseSync } = await importWrapper(root);
    const db = new DatabaseSync(':memory:');
    try {
      const select = db.prepare('SELECT 7 AS small, 9007199254740993 AS big');
      select.setReadBigInts(true);
      expect(select.get()).toEqual({ small: 7n, big: BIG });
      select.setReadBigInts(false);
      expect(select.get()).toEqual({ small: 7, big: BIG });
    } finally {
      db.close();
    }
  });

  it('gives drizzle-kit the wrapper for node:sqlite and blocks the other SQLite drivers', () => {
    const root = fixture();
    const kitDir = join(root, 'node_modules', 'drizzle-kit');
    mkdirSync(kitDir, { recursive: true });
    const probe = join(kitDir, 'probe.mjs');
    writeFileSync(
      probe,
      [
        'const { DatabaseSync } = await import("node:sqlite");',
        'const db = new DatabaseSync(":memory:");',
        'const row = db.prepare("SELECT 9007199254740993 AS big, 1 AS one").get();',
        'let blocked = "loaded";',
        'try { await import("better-sqlite3"); } catch (error) { blocked = error.code; }',
        'console.log(JSON.stringify({ big: String(row.big), one: row.one, blocked }));',
      ].join('\n'),
    );
    const output = execFileSync(process.execPath, [...drizzleKitNodeFlags(root), probe], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(JSON.parse(output)).toEqual({
      big: String(BIG),
      one: 1,
      blocked: 'ERR_MODULE_NOT_FOUND',
    });
  });
});
