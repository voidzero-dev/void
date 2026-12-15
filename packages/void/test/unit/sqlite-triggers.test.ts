import type { SQL } from 'drizzle-orm';
import { CasingCache } from 'drizzle-orm/casing';
import { describe, expect, it } from 'vite-plus/test';
import { renderSqliteTrigger } from '../../src/drizzle/sqlite-trigger-probe.ts';
import { canonicalTriggerSql } from '../../src/drizzle/sqlite-triggers.ts';
import { sql } from '../../src/runtime/db/index.ts';
import { integer, sqliteTable, sqliteTrigger } from '../../src/runtime/db/schema/d1.ts';

const generated = `CREATE TRIGGER \`posts_audit\` -- void:managed
AFTER INSERT ON \`posts\`
FOR EACH ROW
BEGIN
  INSERT INTO \`audit\` (post_id, action) VALUES (NEW.\`id\`, 'a  b');
END;`;

describe('canonicalTriggerSql', () => {
  it('ignores quoting, case, comments, IF NOT EXISTS and an implied FOR EACH ROW', () => {
    const handWritten = `create trigger if not exists "posts_audit" after insert on posts
begin insert into audit (post_id, action) values (new.id, 'a  b'); end`;

    expect(canonicalTriggerSql(handWritten)).toBe(canonicalTriggerSql(generated));
  });

  it('keeps whitespace inside string literals', () => {
    expect(canonicalTriggerSql(generated.replace("'a  b'", "'a b'"))).not.toBe(
      canonicalTriggerSql(generated),
    );
  });
});

describe('renderSqliteTrigger rows', () => {
  const posts = sqliteTable('posts', { id: integer('id').primaryKey() });
  const audit = (row: { id: SQL }) => sql`INSERT INTO audit (post_id) VALUES (${row.id})`;

  it('lets a helper spread the rows of an insert or delete trigger', () => {
    const inserted = sqliteTrigger('posts_inserted', {
      on: posts,
      timing: 'after',
      event: 'insert',
      run: (rows) => (({ NEW }) => audit(NEW))({ ...rows }),
    });
    const deleted = sqliteTrigger('posts_deleted', {
      on: posts,
      timing: 'after',
      event: 'delete',
      run: (rows) => (({ OLD }) => audit(OLD))({ ...rows }),
    });

    expect(renderSqliteTrigger(inserted, new CasingCache()).sql).toContain('VALUES (NEW.`id`)');
    expect(renderSqliteTrigger(deleted, new CasingCache()).sql).toContain('VALUES (OLD.`id`)');
  });

  it('leaves the missing row out of an `in` check', () => {
    const deleted = sqliteTrigger('posts_deleted', {
      on: posts,
      timing: 'after',
      event: 'delete',
      run: (rows) => audit('NEW' in rows ? (rows as { NEW: { id: SQL } }).NEW : rows.OLD),
    });

    expect(renderSqliteTrigger(deleted, new CasingCache()).sql).toContain('VALUES (OLD.`id`)');
  });

  it('keeps the rows an ordinary object', () => {
    const inserted = sqliteTrigger('posts_inserted', {
      on: posts,
      timing: 'after',
      event: 'insert',
      run: (rows) => {
        expect(Object.hasOwn(rows, 'OLD')).toBe(false);
        // oxlint-disable-next-line no-prototype-builtins -- Helpers call it on the rows directly.
        expect(rows.hasOwnProperty('NEW')).toBe(true);
        expect(String(rows)).toBe('[object Object]');
        return audit(rows.NEW);
      },
    });

    expect(renderSqliteTrigger(inserted, new CasingCache()).sql).toContain('VALUES (NEW.`id`)');
  });

  it('names the row an event does not have', () => {
    const inserted = sqliteTrigger('posts_inserted', {
      on: posts,
      timing: 'after',
      event: 'insert',
      run: (rows) => audit((rows as unknown as { OLD: { id: SQL } }).OLD),
    });

    expect(() => renderSqliteTrigger(inserted, new CasingCache())).toThrow(
      'Trigger posts_inserted runs on INSERT, which has no OLD row.',
    );
  });
});
