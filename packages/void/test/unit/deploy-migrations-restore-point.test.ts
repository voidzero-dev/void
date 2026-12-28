import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  log: { error: vi.fn(), info: vi.fn(), message: vi.fn(), step: vi.fn(), warn: vi.fn() },
}));

const { log } = await import('@voidzero-dev/vite-plus-prompts');
const { applyAndVerifyRemoteD1Migrations } = await import('../../src/cli/deploy-migrations.ts');

const bookmark = '00000085-0000024c-00004ef2-0a83ea2fceebc654de0640c422be4653';
const clean = { status: 0, stdout: '', stderr: '' };

type Answers = Partial<Record<CloudflareOperation['type'], Array<CloudflareCommandResult>>>;

function recordingRunner(answers: Answers) {
  const calls: Array<CloudflareOperation['type']> = [];
  const run = (operation: CloudflareOperation): CloudflareCommandResult => {
    calls.push(operation.type);
    return answers[operation.type]?.shift() ?? clean;
  };
  return { calls, run };
}

const pending = (names: Array<string>) => ({ ...clean, data: { pending: names } });

function errorText(): string {
  return vi
    .mocked(log.error)
    .mock.calls.map(([message]) => String(message))
    .join('\n');
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the D1 restore point a deploy takes before migrating', () => {
  it('saves a restore point before applying pending migrations, and names how to restore it', async () => {
    const runner = recordingRunner({
      'd1.migrations.list': [
        pending(['0001_add_column.sql']),
        pending(['0001_add_column.sql']),
        pending([]),
      ],
      'd1.time-travel.bookmark': [{ ...clean, data: { bookmark } }],
    });

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => true,
    );

    expect(applied).toEqual({ restoreCommand: `void db restore --bookmark=${bookmark}` });
    expect(runner.calls).toEqual([
      'd1.migrations.list',
      'd1.time-travel.bookmark',
      'd1.migrations.list',
      'd1.migrations.apply',
      'd1.migrations.list',
    ]);
    expect(vi.mocked(log.message)).toHaveBeenCalledWith(
      expect.stringContaining(`void db restore --bookmark=${bookmark}`),
      expect.anything(),
    );
  });

  it.each([
    {
      status: 1,
      stdout: '',
      stderr: 'Time Travel is unavailable for this database.',
      data: { bookmark },
    },
    { ...clean, data: {} },
  ])('refuses to migrate when the restore point cannot be saved (%o)', async (answer) => {
    const runner = recordingRunner({
      'd1.migrations.list': [pending(['0001_add_column.sql'])],
      'd1.time-travel.bookmark': [answer],
    });

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => true,
    );

    expect(applied).toBe(false);
    expect(runner.calls).toEqual(['d1.migrations.list', 'd1.time-travel.bookmark']);
    expect(errorText()).toContain('Refusing to migrate without a restore point');
    if (answer.stderr) {
      expect(errorText()).toContain(`Cloudflare: ${answer.stderr}`);
    } else {
      expect(errorText()).not.toContain('\nCloudflare:');
    }
    expect(vi.mocked(log.info)).not.toHaveBeenCalled();
  });

  it.each([
    { status: 1, stdout: '', stderr: 'Authentication error', data: { pending: [] } },
    { ...clean, data: {} },
  ])('refuses to migrate when the pending list cannot be read (%o)', async (answer) => {
    const runner = recordingRunner({ 'd1.migrations.list': [answer] });

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => true,
    );

    expect(applied).toBe(false);
    expect(runner.calls).toEqual(['d1.migrations.list']);
    expect(errorText()).toContain(
      answer.status ? 'Cloudflare refused the request' : 'returned no pending migration list',
    );
  });

  it('checks the uploader again after the restore point, before applying', async () => {
    const runner = recordingRunner({
      'd1.migrations.list': [pending(['0001_add_column.sql']), pending(['0001_add_column.sql'])],
      'd1.time-travel.bookmark': [{ ...clean, data: { bookmark } }],
    });
    const stillPinned = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      stillPinned,
    );

    expect(applied).toBe(false);
    expect(runner.calls).toEqual([
      'd1.migrations.list',
      'd1.time-travel.bookmark',
      'd1.migrations.list',
    ]);
  });

  it.each([
    { name: 'the apply fails', apply: { status: 1, stdout: '', stderr: '' } },
    { name: 'the check cannot run', verify: { status: 1, stdout: '', stderr: '' } },
    { name: 'migrations are still pending', verify: pending(['0001_add_column.sql']) },
    { name: 'the check returns no list', verify: { ...clean, data: {} } },
    { name: 'the uploader changed after the apply', pinnedChecks: 2 },
  ])('repeats the restore command when $name', async ({ apply, verify, pinnedChecks }) => {
    const runner = recordingRunner({
      'd1.migrations.list': [
        pending(['0001_add_column.sql']),
        pending(['0001_add_column.sql']),
        verify ?? pending([]),
      ],
      'd1.time-travel.bookmark': [{ ...clean, data: { bookmark } }],
      'd1.migrations.apply': [apply ?? clean],
    });
    let checks = 0;

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => pinnedChecks === undefined || checks++ < pinnedChecks,
    );

    expect(applied).toBe(false);
    expect(errorText()).toContain(`void db restore --bookmark=${bookmark}`);
  });

  it('names the platform in the restore command after a one-off Cloudflare deploy', async () => {
    const runner = recordingRunner({
      'd1.migrations.list': [
        pending(['0001_add_column.sql']),
        pending(['0001_add_column.sql']),
        pending([]),
      ],
      'd1.time-travel.bookmark': [{ ...clean, data: { bookmark } }],
    });

    await applyAndVerifyRemoteD1Migrations('app-db', 'wrangler.json', runner.run, () => true, true);

    expect(vi.mocked(log.message)).toHaveBeenCalledWith(
      expect.stringContaining(`void db restore --platform cloudflare --bookmark=${bookmark}`),
      expect.anything(),
    );
  });

  it('names only the migrations still pending after the restore point', async () => {
    // An overlapping deploy applied 0001 between the first read and the bookmark.
    const runner = recordingRunner({
      'd1.migrations.list': [
        pending(['0001_add_column.sql', '0002_add_index.sql']),
        pending(['0002_add_index.sql']),
        pending([]),
      ],
      'd1.time-travel.bookmark': [{ ...clean, data: { bookmark } }],
    });

    await applyAndVerifyRemoteD1Migrations('app-db', 'wrangler.json', runner.run, () => true);

    expect(vi.mocked(log.info)).toHaveBeenCalledWith(
      expect.stringContaining('Saved a D1 restore point before applying 1 migration.'),
    );
  });

  it('offers no restore point when an overlapping deploy applied every pending migration', async () => {
    const runner = recordingRunner({
      'd1.migrations.list': [pending(['0001_add_column.sql']), pending([]), pending([])],
      'd1.time-travel.bookmark': [{ ...clean, data: { bookmark } }],
      'd1.migrations.apply': [{ status: 1, stdout: '', stderr: '' }],
    });

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => true,
    );

    // The bookmark is later than those migrations, so restoring it would not undo them.
    expect(applied).toBe(false);
    expect(vi.mocked(log.info)).not.toHaveBeenCalled();
    expect(errorText()).not.toContain('void db restore');
  });

  it('refuses to migrate when the pending list cannot be read after the restore point', async () => {
    const runner = recordingRunner({
      'd1.migrations.list': [
        pending(['0001_add_column.sql']),
        { status: 1, stdout: '', stderr: 'Authentication error' },
      ],
      'd1.time-travel.bookmark': [{ ...clean, data: { bookmark } }],
    });

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => true,
    );

    expect(applied).toBe(false);
    expect(runner.calls).not.toContain('d1.migrations.apply');
    expect(errorText()).toContain('Cloudflare: Authentication error');
  });

  it('saves no restore point when no migration is pending', async () => {
    const runner = recordingRunner({ 'd1.migrations.list': [pending([]), pending([])] });

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => true,
    );

    expect(applied).toEqual({ restoreCommand: undefined });
    expect(runner.calls).not.toContain('d1.time-travel.bookmark');
  });
});

describe('a pending D1 migration that would delete rows of related tables', () => {
  const migrations = [
    {
      name: '0001_init.sql',
      sql: `CREATE TABLE users (id INTEGER PRIMARY KEY);
CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE);`,
    },
    {
      name: '0002_rebuild.sql',
      sql: `CREATE TABLE new_users (id INTEGER PRIMARY KEY, name TEXT);
INSERT INTO new_users (id) SELECT id FROM users;
DROP TABLE users;
ALTER TABLE new_users RENAME TO users;`,
    },
  ];

  it('stops the deploy before a restore point is saved or anything is applied', async () => {
    const runner = recordingRunner({ 'd1.migrations.list': [pending(['0002_rebuild.sql'])] });

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => true,
      false,
      { migrations, migrationsDir: 'db/migrations', directory: 'db/migrations' },
    );

    expect(applied).toBe(false);
    expect(runner.calls).toEqual(['d1.migrations.list']);
    expect(errorText()).toContain('0002_rebuild.sql drops users');
    expect(errorText()).toContain('posts');
  });

  it('is applied to a database without migrations', async () => {
    const names = migrations.map((migration) => migration.name);
    const runner = recordingRunner({
      'd1.migrations.list': [pending(names), pending(names), pending([])],
      'd1.time-travel.bookmark': [{ ...clean, data: { bookmark } }],
    });

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => true,
      false,
      { migrations, migrationsDir: 'db/migrations', directory: 'db/migrations' },
    );

    expect(applied).toEqual({ restoreCommand: `void db restore --bookmark=${bookmark}` });
  });
});

describe('the advice a failed D1 migration gives', () => {
  it('says which table rebuilds keep the rows of referencing tables', async () => {
    const runner = recordingRunner({
      'd1.migrations.list': [pending([]), pending([])],
      'd1.migrations.apply': [{ status: 1, stdout: '', stderr: '' }],
    });

    const applied = await applyAndVerifyRemoteD1Migrations(
      'app-db',
      'wrangler.json',
      runner.run,
      () => true,
    );

    // Only rebuilds this version generates set the rows aside, down the whole chain.
    expect(applied).toBe(false);
    expect(errorText()).toContain('foreign_keys=OFF has no effect');
    expect(errorText()).toContain('Table rebuilds from `void db generate` set the rows');
    expect(errorText()).toContain('ON DELETE CASCADE deletes rows');
    expect(errorText()).toContain('Generate such a migration again before applying it');
  });
});
