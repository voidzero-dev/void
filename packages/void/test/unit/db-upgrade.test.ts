import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  collectMigrations,
  findUnrenamedMigrations,
  readUpgradeMap,
  sha256,
  UPGRADE_MAP_FILE,
  withPreviousNames,
  writeUpgradeMap,
} from '../../src/migrations/collect.ts';
import {
  findOutdatedSnapshots,
  pendingRenames,
  planMigrationUpgrade,
  upgradedFolderName,
} from '../../src/migrations/upgrade.ts';
import { findUnrenamedEntries } from '../../src/runtime/db/migrations/renames.ts';

const mockLog = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  step: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../src/cli/interactive-prompts.ts', () => import('@voidzero-dev/vite-plus-prompts'));
vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  confirm: vi.fn(),
  isCancel: () => false,
  text: vi.fn(),
  log: mockLog,
}));

// A drizzle-kit 0.x snapshot (format 6), as `drizzle-kit generate` 0.x wrote it.
const SNAPSHOT_V6 = {
  version: '6',
  dialect: 'sqlite',
  id: 'ccc9547b-6781-44a2-8880-37effa1cce86',
  prevId: '00000000-0000-0000-0000-000000000000',
  tables: {
    users: {
      name: 'users',
      columns: {
        id: { name: 'id', type: 'integer', primaryKey: true, notNull: true, autoincrement: true },
        email: {
          name: 'email',
          type: 'text',
          primaryKey: false,
          notNull: true,
          autoincrement: false,
        },
      },
      indexes: {},
      foreignKeys: {},
      compositePrimaryKeys: {},
      uniqueConstraints: {},
      checkConstraints: {},
    },
  },
  views: {},
  enums: {},
  _meta: { schemas: {}, tables: {}, columns: {} },
  internal: { indexes: {} },
};
const CREATE_USERS =
  'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL);';
const WHEN = 1_784_708_395_851;

const roots: Array<string> = [];

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'void-db-upgrade-'));
  roots.push(root);
  writeFileSync(join(root, 'void.json'), '{}');
  mkdirSync(join(root, 'db', 'migrations'), { recursive: true });
  writeFileSync(
    join(root, 'db', 'schema.ts'),
    "import { sqliteTable, integer, text } from 'void/schema-d1';\n" +
      "export const users = sqliteTable('users', { id: integer('id').primaryKey({ autoIncrement: true }), email: text('email').notNull() });\n",
  );
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, 'db', 'migrations', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return root;
}

/** SNAPSHOT_V6 with a column type drizzle-kit up cannot convert. */
function brokenSnapshot(): unknown {
  const snapshot = structuredClone(SNAPSHOT_V6);
  (snapshot.tables.users.columns.email as { type: unknown }).type = 123;
  return snapshot;
}

function journalProject(): string {
  return project({
    '001_create_users.sql': CREATE_USERS,
    'meta/001_snapshot.json': JSON.stringify(SNAPSHOT_V6, null, 2),
    'meta/_journal.json': JSON.stringify({
      version: '7',
      dialect: 'sqlite',
      entries: [{ idx: 0, version: '6', when: WHEN, tag: '001_create_users', breakpoints: true }],
    }),
  });
}

async function localDatabase(root: string, names: Array<string>): Promise<string> {
  const { getLocalD1Target } = await import('../../src/cli/db.ts');
  const { databasePath } = getLocalD1Target(root);
  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE _void_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const name of names) {
    db.prepare('INSERT INTO _void_migrations (name, applied_at) VALUES (?, ?)').run(name, 'then');
  }
  db.close();
  return databasePath;
}

function recordedNames(databasePath: string): Array<string> {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return (
      db.prepare('SELECT name FROM _void_migrations ORDER BY name').all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
  } finally {
    db.close();
  }
}

describe('void db upgrade', () => {
  let runDbCommand: typeof import('../../src/cli/db.ts').runDbCommand;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as never);
    runDbCommand = (await import('../../src/cli/db.ts')).runDbCommand;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('moves a journal with drizzle-kit up, records the map, and renames the local records', async () => {
    const root = journalProject();
    const databasePath = await localDatabase(root, ['001_create_users.sql']);
    const folder = upgradedFolderName('001_create_users', WHEN);
    expect(folder).toBe('20260722081955_create_users');

    await runDbCommand(root, { action: 'upgrade' });

    const migrationsDir = join(root, 'db', 'migrations');
    expect(existsSync(join(migrationsDir, 'meta'))).toBe(false);
    expect(existsSync(join(migrationsDir, '001_create_users.sql'))).toBe(false);
    expect(readFileSync(join(migrationsDir, folder, 'migration.sql'), 'utf8')).toBe(CREATE_USERS);
    expect(existsSync(join(migrationsDir, folder, 'snapshot.json'))).toBe(true);
    expect(readUpgradeMap(migrationsDir)).toEqual({
      version: 1,
      renames: [
        {
          from: '001_create_users.sql',
          to: `${folder}/migration.sql`,
          sha256: sha256(CREATE_USERS),
        },
      ],
    });
    expect(recordedNames(databasePath)).toEqual([`${folder}/migration.sql`]);
    expect(collectMigrations(migrationsDir).map((migration) => migration.name)).toEqual([
      `${folder}/migration.sql`,
    ]);
    expect(mockLog.error).not.toHaveBeenCalled();

    // A second run changes nothing.
    await runDbCommand(root, { action: 'upgrade' });
    expect(recordedNames(databasePath)).toEqual([`${folder}/migration.sql`]);
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it('moves hand-written files without a journal into folders of the same name', async () => {
    const root = project({ '0001_init.sql': CREATE_USERS, 'seed.sql': 'SELECT 1;' });

    await runDbCommand(root, { action: 'upgrade' });

    const migrationsDir = join(root, 'db', 'migrations');
    expect(readFileSync(join(migrationsDir, '0001_init', 'migration.sql'), 'utf8')).toBe(
      CREATE_USERS,
    );
    expect(existsSync(join(migrationsDir, 'seed.sql'))).toBe(true);
    expect(readUpgradeMap(migrationsDir)?.renames.map(({ from, to }) => [from, to])).toEqual([
      ['0001_init.sql', '0001_init/migration.sql'],
    ]);
  });

  it("renames a teammate's local records once the files are already moved", async () => {
    const root = project({
      '0001_init/migration.sql': CREATE_USERS,
      [UPGRADE_MAP_FILE]: JSON.stringify({
        version: 1,
        renames: [
          { from: '0001_init.sql', to: '0001_init/migration.sql', sha256: sha256(CREATE_USERS) },
        ],
      }),
    });
    const databasePath = await localDatabase(root, ['0001_init.sql']);

    await runDbCommand(root, { action: 'upgrade' });

    expect(recordedNames(databasePath)).toEqual(['0001_init/migration.sql']);
  });

  it('status shows records under 0.x names as applied and points to void db upgrade', async () => {
    const root = project({
      '0001_init/migration.sql': CREATE_USERS,
      '0002_more/migration.sql': 'SELECT 1;',
      [UPGRADE_MAP_FILE]: JSON.stringify({
        version: 1,
        renames: [
          { from: '0001_init.sql', to: '0001_init/migration.sql', sha256: sha256(CREATE_USERS) },
        ],
      }),
    });
    await localDatabase(root, ['0001_init.sql']);

    await runDbCommand(root, { action: 'status' });

    const listing = String(mockLog.info.mock.calls.at(-1)?.[0]);
    expect(listing).toContain('0001_init/migration.sql');
    expect(listing).toContain('applied under its 0.x name');
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('Run `void db upgrade`'));
    const { outro } = await import('@voidzero-dev/vite-plus-prompts');
    expect(outro).toHaveBeenCalledWith('2 migrations, 1 pending locally');
  });

  it('refuses a database that records both names, and leaves it as it was', async () => {
    const root = project({ '0001_init.sql': CREATE_USERS });
    const databasePath = await localDatabase(root, ['0001_init.sql', '0001_init/migration.sql']);

    await expect(runDbCommand(root, { action: 'upgrade' })).rejects.toThrow('process.exit:1');

    expect(mockLog.error).toHaveBeenCalledWith(
      expect.stringContaining('records these migrations under both the old and the new name'),
    );
    expect(recordedNames(databasePath)).toEqual(['0001_init.sql', '0001_init/migration.sql']);
  });

  it('refuses SQL outside the journal before changing any file', async () => {
    const root = journalProject();
    writeFileSync(join(root, 'db', 'migrations', '002_orphan.sql'), 'SELECT 1;');

    await expect(runDbCommand(root, { action: 'upgrade' })).rejects.toThrow('process.exit:1');

    expect(mockLog.error).toHaveBeenCalledWith(
      expect.stringContaining('db/migrations/002_orphan.sql is not listed in meta/_journal.json'),
    );
    expect(existsSync(join(root, 'db', 'migrations', '001_create_users.sql'))).toBe(true);
    expect(existsSync(join(root, 'db', 'migrations', UPGRADE_MAP_FILE))).toBe(false);
  });

  it('refuses a journal entry without its snapshot, which drizzle-kit up needs', () => {
    const root = journalProject();
    rmSync(join(root, 'db', 'migrations', 'meta', '001_snapshot.json'));

    expect(() => planMigrationUpgrade(join(root, 'db', 'migrations'), 'db/migrations')).toThrow(
      'db/migrations/meta/001_snapshot.json is missing',
    );
  });

  it('refuses a move that would change the order the migrations run in', () => {
    // `a.sql` sorts after `a-b.sql`, but folder `a` sorts before `a-b`.
    const root = project({ 'a.sql': 'SELECT 1;', 'a-b.sql': 'SELECT 2;' });

    expect(() => planMigrationUpgrade(join(root, 'db', 'migrations'), 'db/migrations')).toThrow(
      'would run the migrations in another order',
    );
  });

  it('adds migrations_pattern to the D1 binding', async () => {
    const root = project({ '0001_init.sql': CREATE_USERS });
    writeFileSync(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'app',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'app',
            database_id: 'local',
            migrations_dir: 'db/migrations',
          },
        ],
      }),
    );
    writeFileSync(
      join(root, 'db', 'schema.ts'),
      "import { sqliteTable, text } from 'void/schema-d1';\n" +
        "export const users = sqliteTable('users', {\n  email: text('email').unique(),\n});\n",
    );

    await runDbCommand(root, { action: 'upgrade' });

    const wrangler = JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'));
    expect(wrangler.d1_databases[0].migrations_pattern).toBe('db/migrations/*/migration.sql');
    // Hand-written SQL has no snapshot, so drizzle-kit has no unique index to keep.
    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  it('leaves migrations_pattern out while the deployed D1 database still records 0.x names', async () => {
    const root = project({ '0001_init.sql': CREATE_USERS });
    writeFileSync(join(root, 'void.json'), JSON.stringify({ platform: 'cloudflare' }));
    writeFileSync(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'app',
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'app',
            database_id: '00000000-0000-0000-0000-000000000000',
            migrations_dir: 'db/migrations',
          },
        ],
      }),
    );
    // No account is pinned, so the deployed records cannot be renamed.
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '');

    try {
      await expect(runDbCommand(root, { action: 'upgrade' })).rejects.toThrow('process.exit:1');
    } finally {
      vi.unstubAllEnvs();
    }

    const wrangler = JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'));
    expect(wrangler.d1_databases[0].migrations_pattern).toBeUndefined();
    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('No Cloudflare account'));
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('`migrations_pattern` was not added'),
    );
  });

  it.each([
    ['sqlite', '{}', '7'],
    ['postgresql', '{"database":"pg"}', '10'],
    ['mysql', '{"database":"mysql"}', '6'],
  ])(
    '%s: names each unique constraint that drizzle-kit 0.x made a unique index, only on SQLite',
    async (dialect, config, version) => {
      const snapshot = {
        version,
        dialect,
        ddl: [
          'users_email_unique',
          'users_handle_key',
          'users_org_slug',
          'users_org_id_slug_unique',
        ].map((name) => ({ entityType: 'indexes', table: 'users', name, isUnique: true })),
      };
      const root = project({
        '0001_init/migration.sql': CREATE_USERS,
        '0001_init/snapshot.json': JSON.stringify(snapshot),
      });
      writeFileSync(join(root, 'void.json'), config);
      writeFileSync(
        join(root, 'db', 'schema.ts'),
        [
          "import { sqliteTable, integer, text, unique } from 'void/schema-d1';",
          "// email: text('email').unique() in a comment does not count",
          "export const users = sqliteTable('users', {",
          "  email: text('email').notNull().unique(),",
          "  handle: text().unique('users_handle_key'),",
          '  orgId: integer().notNull(),',
          '  slug: text().notNull(),',
          '  // A unique constraint drizzle-kit 1.0 created: the snapshot has no index for it.',
          '  name: text().unique(),',
          "}, (t) => [unique('users_org_slug').on(t.orgId, t.slug), unique().on(t.orgId, t.slug)]);",
          '',
        ].join('\n'),
      );

      await runDbCommand(root, { action: 'upgrade' });

      const schema = join(root, 'db', 'schema.ts').replaceAll('\\', '/');
      const warnings = mockLog.warn.mock.calls.map(([message]) => String(message)).join('\n');
      if (dialect !== 'sqlite') {
        expect(warnings).not.toContain('unique');
        return;
      }
      expect(warnings).toContain(
        `${schema}:4: .unique() → uniqueIndex('users_email_unique').on(table.email)`,
      );
      expect(warnings).toContain(
        `${schema}:5: .unique('users_handle_key') → uniqueIndex('users_handle_key').on(table.handle)`,
      );
      expect(warnings).toContain(
        `${schema}:10: unique('users_org_slug').on(t.orgId, t.slug) → uniqueIndex('users_org_slug').on(t.orgId, t.slug)`,
      );
      expect(warnings).toContain(
        `${schema}:10: unique().on(t.orgId, t.slug) → uniqueIndex('users_org_id_slug_unique').on(t.orgId, t.slug)`,
      );
      expect(warnings).not.toContain(':2:');
      expect(warnings).not.toContain('users_name_unique');
    },
  );

  it('warns about the drizzle-orm 0.x relations() import and names defineRelations', async () => {
    const root = project({ '0001_init/migration.sql': CREATE_USERS });
    writeFileSync(
      join(root, 'db', 'schema.ts'),
      "import { relations, sql } from 'drizzle-orm';\nimport { sqliteTable } from 'void/schema-d1';\n",
    );

    await runDbCommand(root, { action: 'upgrade' });

    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `${join(root, 'db', 'schema.ts').replaceAll('\\', '/')}:1 (from 'drizzle-orm')`,
      ),
    );
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('export const relations = defineRelations('),
    );
  });

  it('converts the snapshots a failed drizzle-kit up left after it moved the folders', async () => {
    const root = project({
      '001_create_users.sql': CREATE_USERS,
      // drizzle-kit up moves the folder, then fails to convert this snapshot.
      'meta/001_snapshot.json': JSON.stringify(brokenSnapshot(), null, 2),
      'meta/_journal.json': JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: [{ idx: 0, version: '6', when: WHEN, tag: '001_create_users', breakpoints: true }],
      }),
    });
    const migrationsDir = join(root, 'db', 'migrations');
    const folder = upgradedFolderName('001_create_users', WHEN);
    const snapshotPath = join(migrationsDir, folder, 'snapshot.json');

    await expect(runDbCommand(root, { action: 'upgrade' })).rejects.toThrow('process.exit:1');
    expect(mockLog.error).toHaveBeenCalledWith(
      expect.stringContaining('continues from where it stopped'),
    );
    expect(existsSync(join(migrationsDir, 'meta'))).toBe(false);
    expect(JSON.parse(readFileSync(snapshotPath, 'utf8')).version).toBe('6');

    // The user fixes the snapshot and runs the upgrade again.
    writeFileSync(snapshotPath, JSON.stringify(SNAPSHOT_V6, null, 2));
    mockLog.error.mockClear();
    await runDbCommand(root, { action: 'upgrade' });

    expect(mockLog.error).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(snapshotPath, 'utf8')).version).toBe('7');
    expect(findOutdatedSnapshots(migrationsDir, 'sqlite')).toEqual([]);
  });

  it.each([
    ['after it wrote a folder in full', true],
    ['while it wrote a folder', false],
  ])('finishes a drizzle-kit up that stopped %s', async (_, complete) => {
    const root = journalProject();
    const migrationsDir = join(root, 'db', 'migrations');
    const plan = planMigrationUpgrade(migrationsDir, 'db/migrations');
    writeUpgradeMap(migrationsDir, { version: 1, renames: plan.renames });
    // drizzle-kit up writes snapshot.json, then migration.sql, then deletes the flat file.
    const folder = upgradedFolderName('001_create_users', WHEN);
    mkdirSync(join(migrationsDir, folder));
    writeFileSync(join(migrationsDir, folder, 'snapshot.json'), JSON.stringify(SNAPSHOT_V6));
    if (complete) {
      writeFileSync(join(migrationsDir, folder, 'migration.sql'), CREATE_USERS);
    }

    await runDbCommand(root, { action: 'upgrade' });

    expect(mockLog.error).not.toHaveBeenCalled();
    expect(mockLog.info).toHaveBeenCalledWith(expect.stringContaining('Finishing the move'));
    expect(existsSync(join(migrationsDir, '001_create_users.sql'))).toBe(false);
    expect(existsSync(join(migrationsDir, 'meta'))).toBe(false);
    expect(readFileSync(join(migrationsDir, folder, 'migration.sql'), 'utf8')).toBe(CREATE_USERS);
    expect(findOutdatedSnapshots(migrationsDir, 'sqlite')).toEqual([]);
    expect(readUpgradeMap(migrationsDir)?.renames).toEqual(plan.renames);
  });

  it('still refuses a folder that a move did not write', () => {
    const root = journalProject();
    const migrationsDir = join(root, 'db', 'migrations');
    const plan = planMigrationUpgrade(migrationsDir, 'db/migrations');
    writeUpgradeMap(migrationsDir, { version: 1, renames: plan.renames });
    const folder = upgradedFolderName('001_create_users', WHEN);
    mkdirSync(join(migrationsDir, folder));
    writeFileSync(join(migrationsDir, folder, 'notes.md'), 'mine');

    expect(() => planMigrationUpgrade(migrationsDir, 'db/migrations')).toThrow(
      'but that folder already exists',
    );
  });

  it('keeps an upgraded folder whose SQL was edited when its flat file comes back', () => {
    const root = journalProject();
    const migrationsDir = join(root, 'db', 'migrations');
    const plan = planMigrationUpgrade(migrationsDir, 'db/migrations');
    writeUpgradeMap(migrationsDir, { version: 1, renames: plan.renames });
    const folder = upgradedFolderName('001_create_users', WHEN);
    mkdirSync(join(migrationsDir, folder));
    writeFileSync(join(migrationsDir, folder, 'snapshot.json'), JSON.stringify(SNAPSHOT_V6));
    const edited = `${CREATE_USERS}\n-- edited after the upgrade\n`;
    writeFileSync(join(migrationsDir, folder, 'migration.sql'), edited);

    expect(() => planMigrationUpgrade(migrationsDir, 'db/migrations')).toThrow(
      'already exists and holds different SQL',
    );
    expect(readFileSync(join(migrationsDir, folder, 'migration.sql'), 'utf8')).toBe(edited);
    expect(existsSync(join(migrationsDir, '001_create_users.sql'))).toBe(true);
  });

  it('every other db command points a 0.x layout to void db upgrade', async () => {
    const root = journalProject();

    await expect(runDbCommand(root, { action: 'migrate' })).rejects.toThrow(
      '`<timestamp>_<name>/migration.sql` folder per journal entry',
    );
  });

  it('tells a project of flat files without a journal that each keeps its name', async () => {
    const root = project({ '0001_create_notes.sql': CREATE_USERS });

    await expect(runDbCommand(root, { action: 'migrate' })).rejects.toThrow(
      'each flat file moves to a folder of the same name (`<name>.sql` to `<name>/migration.sql`)',
    );
  });
});

describe('records that still use drizzle-kit 0.x names', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('are found from void-upgrade.json, so a migration does not run twice', () => {
    const root = project({
      '0001_init/migration.sql': CREATE_USERS,
      [UPGRADE_MAP_FILE]: JSON.stringify({
        version: 1,
        renames: [{ from: '0001_init.sql', to: '0001_init/migration.sql', sha256: 'x' }],
      }),
    });
    const migrationsDir = join(root, 'db', 'migrations');

    expect(findUnrenamedMigrations(migrationsDir, ['0001_init.sql'])).toHaveLength(1);
    expect(findUnrenamedMigrations(migrationsDir, ['0001_init/migration.sql'])).toEqual([]);
    const migrations = withPreviousNames(migrationsDir, collectMigrations(migrationsDir));
    expect(migrations).toEqual([
      { name: '0001_init/migration.sql', sql: CREATE_USERS, previousName: '0001_init.sql' },
    ]);
    // A deploy renames (PostgreSQL, MySQL) or refuses (D1) exactly these pairs.
    expect(findUnrenamedEntries(migrations, new Set(['0001_init.sql']))).toEqual([
      ['0001_init.sql', '0001_init/migration.sql'],
    ]);
    expect(findUnrenamedEntries(migrations, new Set())).toEqual([]);
  });

  it('pendingRenames skips records already renamed and reports both names as a conflict', () => {
    const renames = [
      { from: 'a.sql', to: 'a/migration.sql', sha256: '' },
      { from: 'b.sql', to: 'b/migration.sql', sha256: '' },
      { from: 'c.sql', to: 'c/migration.sql', sha256: '' },
    ];
    const result = pendingRenames(renames, [
      'a.sql',
      'b/migration.sql',
      'c.sql',
      'c/migration.sql',
    ]);
    expect(result.renames.map((rename) => rename.from)).toEqual(['a.sql']);
    expect(result.conflicts.map((rename) => rename.from)).toEqual(['c.sql']);
  });
});

describe('direct Cloudflare deploy after void db upgrade', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function upgradedProject(): string {
    return project({
      '0001_init/migration.sql': CREATE_USERS,
      [UPGRADE_MAP_FILE]: JSON.stringify({
        version: 1,
        renames: [{ from: '0001_init.sql', to: '0001_init/migration.sql', sha256: 'x' }],
      }),
    });
  }

  it('stops when D1 still records the 0.x name, which wrangler would apply again', async () => {
    const { checkRemoteD1MigrationNames } = await import('../../src/cli/deploy-migrations.ts');
    const root = upgradedProject();
    const runWrangler = vi.fn(() => ({
      status: 0,
      stdout: '',
      stderr: '',
      data: [{ results: [{ name: '0001_init.sql' }] }],
    }));

    const error = await checkRemoteD1MigrationNames(
      join(root, 'db', 'migrations'),
      'app-db',
      'd1_migrations',
      join(root, 'wrangler.jsonc'),
      runWrangler,
    );

    expect(runWrangler).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'd1.execute', sql: 'SELECT name FROM "d1_migrations"' }),
      { capture: true },
    );
    expect(error).toContain('0001_init.sql (now 0001_init/migration.sql)');
    expect(error).toContain('Run `void db upgrade`');
  });

  it('reads nothing without renames, and passes once the records are renamed', async () => {
    const { checkRemoteD1MigrationNames } = await import('../../src/cli/deploy-migrations.ts');
    const plain = project({ '0001_init/migration.sql': CREATE_USERS });
    const runWrangler = vi.fn(() => ({
      status: 0,
      stdout: '',
      stderr: '',
      data: [{ results: [{ name: '0001_init/migration.sql' }] }],
    }));

    expect(
      await checkRemoteD1MigrationNames(
        join(plain, 'db', 'migrations'),
        'app-db',
        'd1_migrations',
        join(plain, 'wrangler.jsonc'),
        runWrangler as never,
      ),
    ).toBeUndefined();
    expect(runWrangler).not.toHaveBeenCalled();

    const root = upgradedProject();
    expect(
      await checkRemoteD1MigrationNames(
        join(root, 'db', 'migrations'),
        'app-db',
        'd1_migrations',
        join(root, 'wrangler.jsonc'),
        runWrangler as never,
      ),
    ).toBeUndefined();
  });
});
