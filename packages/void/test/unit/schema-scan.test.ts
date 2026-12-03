import { describe, expect, it } from 'vite-plus/test';
import { scanUniqueConstraintCalls } from '../../src/migrations/schema-scan.ts';

function scan(source: string) {
  return scanUniqueConstraintCalls('db/schema.ts', source).map((call) => ({
    line: call.line,
    call: call.call,
    names: call.names,
    replacement: call.replacement(call.names[0]),
  }));
}

describe('scanUniqueConstraintCalls', () => {
  it('reads columns from an object', () => {
    expect(
      scan(
        [
          "export const users = sqliteTable('users', {",
          "  email: text('email_address').notNull().unique(),",
          '});',
        ].join('\n'),
      ),
    ).toEqual([
      {
        line: 2,
        call: '.unique()',
        names: ['users_email_address_unique'],
        replacement: "uniqueIndex('users_email_address_unique').on(table.email)",
      },
    ]);
  });

  it.each([
    ['(t) => ({ ... })', "sqliteTable('users', (t) => ({", '}));'],
    ['t => ({ ... })', "sqliteTable('users', t => ({", '}));'],
    ['(t) => { return { ... }; }', "sqliteTable('users', (t) => { return {", '}; });'],
  ])('reads columns from a callback written as %s', (_, open, close) => {
    const source = [
      `export const users = ${open}`,
      '  id: t.integer().primaryKey(),',
      "  email: t.text('email_address').notNull().unique(),",
      '  userName: t.text().unique(),',
      close,
    ].join('\n');

    expect(scan(source)).toEqual([
      {
        line: 3,
        call: '.unique()',
        names: ['users_email_address_unique'],
        replacement: "uniqueIndex('users_email_address_unique').on(table.email)",
      },
      {
        line: 4,
        call: '.unique()',
        names: ['users_userName_unique', 'users_user_name_unique'],
        replacement: "uniqueIndex('users_userName_unique').on(table.userName)",
      },
    ]);
  });
});
