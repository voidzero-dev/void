import { describe, it } from 'vite-plus/test';
import { sql } from '../../src/runtime/db/index.ts';
import { integer, sqliteTable, sqliteTrigger, text } from '../../src/runtime/db/schema/d1.ts';
import type {
  SQLiteTrigger,
  SQLiteTriggerEvent,
  SQLiteTriggerRows,
} from '../../src/runtime/db/schema/d1.ts';

const posts = sqliteTable('posts', { id: integer('id').primaryKey(), title: text('title') });
const comments = sqliteTable('comments', { id: integer('id').primaryKey(), title: text('title') });

describe('sqliteTrigger types', () => {
  it('gives NEW and OLD the watched table’s columns', () => {
    sqliteTrigger('posts_touch', {
      on: posts,
      timing: 'after',
      event: 'update',
      of: [posts.title],
      when: ({ NEW, OLD }) => sql`${NEW.title} IS NOT ${OLD.title}`,
      run: ({ NEW }) => [sql`SELECT ${NEW.id}`],
    });

    sqliteTrigger('posts_unknown_column', {
      on: posts,
      timing: 'after',
      event: 'insert',
      // @ts-expect-error `posts` has no `body` column.
      run: ({ NEW }) => sql`SELECT ${NEW.body}`,
    });
  });

  it('gives each event only the rows SQLite lets it read', () => {
    sqliteTrigger('posts_insert_new', {
      on: posts,
      timing: 'after',
      event: 'insert',
      when: ({ NEW }) => sql`${NEW.title} IS NOT NULL`,
      run: ({ NEW }) => sql`SELECT ${NEW.id}`,
    });

    sqliteTrigger('posts_insert_old', {
      on: posts,
      timing: 'after',
      event: 'insert',
      // @ts-expect-error An INSERT trigger has no OLD row.
      run: ({ OLD: _old }) => sql`SELECT 1`,
    });

    sqliteTrigger('posts_insert_old_when', {
      on: posts,
      timing: 'after',
      event: 'insert',
      // @ts-expect-error An INSERT trigger has no OLD row.
      when: ({ OLD: _old }) => sql`1`,
      run: ({ NEW }) => sql`SELECT ${NEW.id}`,
    });

    sqliteTrigger('posts_delete_old', {
      on: posts,
      timing: 'after',
      event: 'delete',
      run: ({ OLD }) => sql`SELECT ${OLD.id}`,
    });

    sqliteTrigger('posts_delete_new', {
      on: posts,
      timing: 'after',
      event: 'delete',
      // @ts-expect-error A DELETE trigger has no NEW row.
      run: ({ NEW: _new }) => sql`SELECT 1`,
    });
  });

  it('types the rows of a trigger built for each event of a list', () => {
    const events: Array<SQLiteTriggerEvent> = ['insert', 'update', 'delete'];
    // A trigger on one table fits where any trigger does, as in a package's return type.
    const triggers: Array<SQLiteTrigger> = events.map((event) =>
      sqliteTrigger(`posts_${event}`, {
        on: posts,
        timing: 'after',
        event,
        run: (rows: SQLiteTriggerRows<typeof posts, typeof event>) => {
          const row = 'NEW' in rows ? rows.NEW : rows.OLD;
          return sql`SELECT ${row.id}`;
        },
      }),
    );

    events.map((event) =>
      sqliteTrigger(`posts_${event}`, {
        on: posts,
        timing: 'after',
        event,
        // @ts-expect-error Without a literal event, TypeScript can't pick the rows.
        run: (rows) => sql`SELECT ${rows}`,
      }),
    );
    return triggers;
  });

  it('allows `of` only with the watched table’s columns on update', () => {
    sqliteTrigger('posts_other_table', {
      on: posts,
      timing: 'after',
      event: 'update',
      // @ts-expect-error `of` takes the watched table's columns.
      of: [comments.title],
      run: ({ NEW }) => sql`SELECT ${NEW.id}`,
    });

    // @ts-expect-error `of` applies only to update triggers.
    sqliteTrigger('posts_insert_of', {
      on: posts,
      timing: 'after',
      event: 'insert',
      of: [posts.title],
      run: ({ NEW }) => sql`SELECT ${NEW.id}`,
    });
  });
});
