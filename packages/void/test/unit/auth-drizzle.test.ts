import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { betterAuth } from 'better-auth';
import type { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { twoFactor } from 'better-auth/plugins/two-factor';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  generateVoidAuthDatabaseModule,
  generateVoidAuthDrizzleSchema,
  resolveVoidAuthMigrationSchema,
} from '../../src/auth/drizzle.ts';

describe('Better Auth Drizzle codegen', () => {
  it.each(['sqlite', 'postgresql', 'mysql'] as const)(
    'preserves plugin table indexes and renamed columns in the %s schema',
    (dialect) => {
      const runtime = {
        dialect,
        providers: null,
        userConfig: {
          user: { modelName: 'members', fields: { createdAt: 'joined_at' } },
          plugins: [
            {
              id: 'table-indexes',
              schema: {
                user: {
                  fields: {},
                  indexes: [
                    { name: 'members_joined_idx', fields: ['createdAt'] as const },
                    {
                      name: 'members_name_joined_uidx',
                      fields: ['name', 'createdAt'] as const,
                      unique: true,
                    },
                    { fields: ['createdAt', 'email'] as const },
                  ],
                },
              },
            },
          ],
        },
      };
      const code = generateVoidAuthDrizzleSchema(runtime);
      expect(code).toContain('index("members_joined_idx").on(table["joined_at"])');
      expect(code).toContain(
        'uniqueIndex("members_name_joined_uidx").on(table["name"], table["joined_at"])',
      );
      expect(code).toContain(
        'index("members_joined_at_email_idx").on(table["joined_at"], table["email"])',
      );
      expect(code).toContain('index("session_userId_idx").on(table["userId"])');
      expect(
        resolveVoidAuthMigrationSchema(runtime).tables.find((table) => table.name === 'members'),
      ).toMatchObject({
        indexes: [
          { name: 'members_joined_idx', columns: ['joined_at'] },
          { name: 'members_name_joined_uidx', columns: ['name', 'joined_at'], unique: true },
          { name: 'members_joined_at_email_idx', columns: ['joined_at', 'email'] },
        ],
      });
    },
  );

  it('generates sqlite auth tables with Drizzle-friendly types', () => {
    const code = generateVoidAuthDrizzleSchema({
      dialect: 'sqlite',
      providers: null,
    });

    expect(code).toContain('import { index, integer, sqliteTable, text } from "void/schema-d1"');
    expect(code).toContain('export const userTable = sqliteTable("user"');
    expect(code).toContain('"id": text("id").primaryKey().notNull()');
    expect(code).toContain(
      '"emailVerified": integer("emailVerified", { mode: "boolean" }).notNull()',
    );
    expect(code).toContain('"createdAt": integer("createdAt", { mode: "timestamp_ms" }).notNull()');
    expect(code).toContain(
      '"userId": text("userId").notNull().references(() => userTable["id"], { onDelete: "cascade" })',
    );
    expect(code).toContain('index("session_userId_idx").on(table["userId"])');
    expect(code).toContain('"user": userTable');
    expect(code).toContain('export const migrationSchema = {');
    expect(code).toContain('"dialect": "sqlite"');
  });

  it('keeps schema keys stable when users rename tables and columns', () => {
    const code = generateVoidAuthDrizzleSchema({
      dialect: 'postgresql',
      providers: ['github'],
      userConfig: ({ defaults }) => ({
        ...defaults,
        user: {
          modelName: 'members',
          fields: {
            email: 'email_address',
          },
        },
      }),
    });

    expect(code).toContain(
      'import { boolean, index, pgTable, text, timestamp } from "void/schema-pg"',
    );
    expect(code).toContain('export const userTable = pgTable("members"');
    expect(code).toContain('"email_address": text("email_address").notNull().unique()');
    expect(code).toContain('"user": userTable');
    expect(code).toContain('"name": "members"');
  });

  it.each(['timestamp', 'datetime'] as const)('generates MySQL auth dates as %s', (dateType) => {
    const code = generateVoidAuthDrizzleSchema({
      dialect: 'mysql',
      providers: null,
      ...(dateType === 'datetime' && { authDateType: dateType }),
      userConfig: {
        user: { additionalFields: { birthday: { type: 'date', required: false } } },
      },
    });

    expect(code).toContain(
      `import { ${['boolean', dateType, 'index', 'mysqlTable', 'text', 'varchar'].sort().join(', ')} } from "void/schema-mysql"`,
    );
    expect(code).toContain('boolean("emailVerified")');
    expect(code).toContain(
      `"createdAt": ${dateType}("createdAt", { mode: "date", fsp: 3 }).notNull(),`,
    );
    expect(code).toContain(`"birthday": ${dateType}("birthday", { mode: "date", fsp: 3 }),`);
    expect(code).toContain('"dialect": "mysql"');
  });

  it('uses unbounded MySQL text for OAuth tokens while preserving constrained strings', () => {
    const code = generateVoidAuthDrizzleSchema({
      dialect: 'mysql',
      providers: ['google'],
      userConfig: ({ defaults }) => ({
        ...defaults,
        account: {
          fields: { idToken: 'google_id_token' },
          additionalFields: {
            pluginLookup: { type: 'string', index: true },
          },
        },
      }),
    });

    expect(code).toContain('import { boolean, index, mysqlTable, text, timestamp, varchar }');
    expect(code).toContain('"accessToken": text("accessToken")');
    expect(code).toContain('"refreshToken": text("refreshToken")');
    expect(code).toContain('"google_id_token": text("google_id_token")');
    expect(code).toContain('"email": varchar("email", { length: 255 }).notNull().unique()');
    expect(code).toContain('"pluginLookup": varchar("pluginLookup", { length: 255 }).notNull()');
    expect(code).toContain('index("account_pluginLookup_idx").on(table["pluginLookup"])');
    expect(code).toContain('"google_id_token": {');
    expect(code).toContain('"unbounded": true');
  });

  it('gives PostgreSQL serial and uuid ids a database default', () => {
    const generate = (dialect: 'postgresql' | 'mysql', generateId: 'serial' | 'uuid') =>
      generateVoidAuthDrizzleSchema({
        dialect,
        providers: null,
        userConfig: ({ defaults }) => ({ ...defaults, advanced: { database: { generateId } } }),
      });

    expect(generate('postgresql', 'serial')).toContain(
      '"id": integer("id").primaryKey().generatedByDefaultAsIdentity().notNull()',
    );
    expect(generate('postgresql', 'uuid')).toContain(
      '"id": uuid("id").primaryKey().defaultRandom().notNull()',
    );
    expect(generate('mysql', 'serial')).toContain(
      'import { boolean, index, int, mysqlTable, text, timestamp, varchar } from "void/schema-mysql"',
    );
  });

  it('carries Better Auth update hooks and literal defaults onto the Drizzle columns', () => {
    const code = generateVoidAuthDrizzleSchema({
      dialect: 'sqlite',
      providers: null,
      userConfig: ({ defaults }) => ({
        ...defaults,
        user: {
          additionalFields: {
            banned: { type: 'boolean', required: false, defaultValue: false },
            plan: { type: 'string', required: false, defaultValue: 'free' },
            credits: { type: 'number', required: false, defaultValue: 10 },
            trialEndsAt: { type: 'date', required: false, defaultValue: () => new Date() },
            tags: { type: 'string[]', required: false, defaultValue: '[]' },
          },
        },
      }),
    });

    expect(code).toContain(
      '"emailVerified": integer("emailVerified", { mode: "boolean" }).notNull().$defaultFn(() => false)',
    );
    expect(code).toContain(
      '"updatedAt": integer("updatedAt", { mode: "timestamp_ms" }).notNull().$onUpdate(() => new Date())',
    );
    expect(code).toContain(
      '"banned": integer("banned", { mode: "boolean" }).$defaultFn(() => false)',
    );
    expect(code).toContain('"plan": text("plan").$defaultFn(() => "free")');
    expect(code).toContain('"credits": integer("credits").$defaultFn(() => 10)');
    expect(code).toContain('"trialEndsAt": integer("trialEndsAt", { mode: "timestamp_ms" }),');
    expect(code).toContain('"tags": text("tags", { mode: "json" }),');
    expect(code).toContain(
      '"createdAt": integer("createdAt", { mode: "timestamp_ms" }).notNull(),',
    );
  });

  it('emits update hooks in every dialect', () => {
    expect(generateVoidAuthDrizzleSchema({ dialect: 'postgresql', providers: null })).toContain(
      '"updatedAt": timestamp("updatedAt", { mode: "date", withTimezone: true }).notNull().$onUpdate(() => new Date())',
    );
    expect(generateVoidAuthDrizzleSchema({ dialect: 'mysql', providers: null })).toContain(
      '"updatedAt": timestamp("updatedAt", { mode: "date", fsp: 3 }).notNull().$onUpdate(() => new Date())',
    );
  });

  it.each(['sqlite', 'postgresql', 'mysql'] as const)(
    'leaves custom date update hooks out of the generated %s schema',
    (dialect) => {
      const onUpdate = vi.fn(() => new Date('2035-01-01T00:00:00.000Z'));
      const code = generateVoidAuthDrizzleSchema({
        dialect,
        providers: null,
        userConfig: ({ defaults }) => ({
          ...defaults,
          user: {
            additionalFields: {
              expiresAt: { type: 'date', required: false, onUpdate },
            },
          },
          plugins: [
            {
              id: 'custom-dates',
              schema: {
                audit: {
                  fields: { updatedAt: { type: 'date', onUpdate } },
                },
              },
            },
          ],
        }),
      });

      expect(code.split('\n').find((line) => line.includes('"expiresAt":'))).not.toContain(
        '.$onUpdate',
      );
      const audit = code.slice(code.indexOf('export const auditTable'));
      expect(audit.split('\n').find((line) => line.includes('"updatedAt":'))).not.toContain(
        '.$onUpdate',
      );
      expect(code.match(/\.\$onUpdate\(/g)).toHaveLength(4);
      expect(onUpdate).not.toHaveBeenCalled();
    },
  );

  it.each(['user', 'session', 'account', 'verification'] as const)(
    'does not replace a configured %s.updatedAt hook',
    (model) => {
      const onUpdate = vi.fn(() => new Date('2035-01-01T00:00:00.000Z'));
      for (const source of ['additionalFields', 'plugin'] as const) {
        const field = { type: 'date' as const, onUpdate };
        const code = generateVoidAuthDrizzleSchema({
          dialect: 'sqlite',
          providers: null,
          userConfig: ({ defaults }) => ({
            ...defaults,
            ...(source === 'additionalFields'
              ? { [model]: { additionalFields: { updatedAt: field } } }
              : {
                  plugins: [
                    {
                      id: 'custom-updated-at',
                      schema: { [model]: { fields: { updatedAt: field } } },
                    },
                  ],
                }),
          }),
        });

        const table = code.slice(code.indexOf(`export const ${model}Table`));
        expect(table.split('\n').find((line) => line.includes('"updatedAt":'))).not.toContain(
          '.$onUpdate',
        );
        expect(code.match(/\.\$onUpdate\(/g)).toHaveLength(3);
      }
      expect(onUpdate).not.toHaveBeenCalled();
    },
  );

  it('keeps the built-in update hook when its table and column are renamed', () => {
    const code = generateVoidAuthDrizzleSchema({
      dialect: 'sqlite',
      providers: null,
      userConfig: ({ defaults }) => ({
        ...defaults,
        user: { modelName: 'members', fields: { updatedAt: 'modifiedAt' } },
      }),
    });

    expect(code).toContain(
      '"modifiedAt": integer("modifiedAt", { mode: "timestamp_ms" }).notNull().$onUpdate(() => new Date())',
    );
    expect(code.match(/\.\$onUpdate\(/g)).toHaveLength(4);
  });

  it('keeps optional defaults out of the migration metadata', () => {
    const schema = resolveVoidAuthMigrationSchema({
      dialect: 'sqlite',
      providers: null,
      userConfig: ({ defaults }) => ({
        ...defaults,
        user: {
          additionalFields: {
            banned: { type: 'boolean', required: false, defaultValue: false },
          },
        },
      }),
    });
    const user = schema.tables.find((table) => table.name === 'user');

    expect(user?.fields.banned).not.toHaveProperty('defaultValue');
    expect(user?.fields.emailVerified).toHaveProperty('defaultValue', false);
  });

  it('does not add MySQL storage metadata to PostgreSQL or SQLite schemas', () => {
    for (const dialect of ['postgresql', 'sqlite'] as const) {
      const code = generateVoidAuthDrizzleSchema({ dialect, providers: ['google'] });
      expect(code).not.toContain('"unbounded"');
    }
  });

  it.each(['postgresql', 'mysql'] as const)('lazily reuses void/db for %s auth', (dialect) => {
    const code = generateVoidAuthDatabaseModule({
      dialect,
      schemaImportPath: '/project/.void/better-auth-schema.ts',
      drizzleAdapterPath: '/resolved/better-auth/adapters/drizzle.mjs',
    });

    expect(code).toContain('import { db as __voidDb } from "void/db"');
    expect(code).toContain(
      'let __voidAuthDatabaseInstance: ReturnType<typeof drizzleAdapter> | undefined;',
    );
    expect(code).toContain(
      'export const __voidAuthDatabase: ReturnType<typeof drizzleAdapter> = (options) => {',
    );
    expect(code).toContain('__voidAuthDatabaseInstance ??= drizzleAdapter(__voidDb');
    expect(code).toContain('return __voidAuthDatabaseInstance(options);');
    expect(code).not.toContain('export const __voidAuthDatabase = drizzleAdapter(__voidDb');
    expect(code).not.toContain('import pg from');
    expect(code).not.toContain('first-primary');
  });

  it.each([
    ['members', 'user'],
    ['session', 'saved_sessions'],
  ])(
    'supports user table %s and session table %s without changing public schema keys',
    async (userName, sessionName) => {
      const userConfig = {
        user: { modelName: userName },
        session: { modelName: sessionName },
        plugins: [twoFactor({ twoFactorTable: 'two_factor' })],
      };
      const code = generateVoidAuthDrizzleSchema({
        dialect: 'postgresql',
        providers: null,
        userConfig,
      });

      const tempRoot = await mkdtemp(join(tmpdir(), 'void-auth-drizzle-modelname-'));
      try {
        const schemaPath = join(tempRoot, 'schema.mjs');
        await writeFile(
          schemaPath,
          stripTypeScriptTypes(
            code.replace(
              '"void/schema-pg"',
              JSON.stringify(import.meta.resolve('drizzle-orm/pg-core')),
            ),
          ),
        );
        const schemaUrl = pathToFileURL(schemaPath).href;
        const { schema, userTable, sessionTable, twoFactorTable } = (await import(schemaUrl)) as {
          schema: Record<string, unknown>;
          userTable: unknown;
          sessionTable: unknown;
          twoFactorTable: unknown;
        };
        expect(schema.user).toBe(userTable);
        expect(schema.session).toBe(sessionTable);
        expect(schema.twoFactor).toBe(twoFactorTable);

        const dbModulePath = join(tempRoot, 'auth-db.mjs');
        const dbModule = generateVoidAuthDatabaseModule({
          dialect: 'postgresql',
          schemaImportPath: schemaUrl,
          drizzleAdapterPath: import.meta.resolve('better-auth/adapters/drizzle'),
        });
        await writeFile(
          dbModulePath,
          stripTypeScriptTypes(
            dbModule.replace('"void/db"', '"data:text/javascript,export const db = {}"'),
          ),
        );
        const { __voidAuthDatabase } = (await import(pathToFileURL(dbModulePath).href)) as {
          __voidAuthDatabase: ReturnType<typeof drizzleAdapter>;
        };
        const auth = betterAuth({
          baseURL: 'https://example.invalid',
          secret: 'test-only-secret-test-only-secret-0123456789',
          database: __voidAuthDatabase,
          rateLimit: { enabled: false },
          ...userConfig,
        });
        await expect(auth.api.getSession({ headers: new Headers() })).resolves.toBeNull();
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    },
  );
});
