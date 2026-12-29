import { summarizeCloudflareMigrations } from '@void/deploy-cloudflare';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mockReadDeploymentPlatform = vi.fn();
const mockReadCloudflareWorkerStatus = vi.fn();
const mockActivateCloudflareExistingVersion = vi.fn();
const mockGetToken = vi.fn<() => string | null>();
const mockReadProjectConfig = vi.fn<() => { projectId: string; slug: string } | null>();
const mockListDeployments = vi.fn();
const mockRollback = vi.fn();
const spinner = { start: vi.fn(), stop: vi.fn() };

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  cancel: vi.fn(),
  confirm: vi.fn(async () => true),
  isCancel: () => false,
  log: { error: vi.fn(), info: vi.fn(), message: vi.fn(), warn: vi.fn() },
  outro: vi.fn(),
  select: vi.fn(),
}));
vi.mock('../../src/cli/project.ts', () => ({
  readDeploymentPlatform: mockReadDeploymentPlatform,
  readProjectConfig: () => mockReadProjectConfig(),
}));
vi.mock('../../src/cli/auth.ts', () => ({ getToken: () => mockGetToken() }));
vi.mock('../../src/cli/client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/client.ts')>()),
  PlatformClient: class {
    listDeployments = mockListDeployments;
    rollback = mockRollback;
  },
}));
vi.mock('../../src/cli/cloudflare-operations.ts', () => ({
  activateCloudflareExistingVersion: mockActivateCloudflareExistingVersion,
  readCloudflareWorkerStatus: mockReadCloudflareWorkerStatus,
  resolveCloudflareWorkerVersion: (_context: unknown, version: unknown) => version,
  resolveCloudflareOperationContext: () => ({ workerName: 'app' }),
}));

const { confirm, log } = await import('@voidzero-dev/vite-plus-prompts');
const { PlatformApiError } = await import('../../src/cli/client.ts');
const output = await import('../../src/cli/output.ts');
const { runRollbackCommand } = await import('../../src/cli/rollback.ts');

const metadata = (migrations: Array<string> | null) => ({
  schema: 2,
  migrations,
  triggerConfig: { preserve: false },
});

function messages(): string {
  return vi
    .mocked(log.message)
    .mock.calls.map(([message]) => String(message))
    .join('\n');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(output, 'printSuccess').mockImplementation(() => {});
  vi.spyOn(output, 'createSpinner').mockReturnValue(spinner as never);
  mockGetToken.mockReturnValue(null);
  mockReadProjectConfig.mockReturnValue(null);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code ?? 0}`);
  }) as never);
  mockReadCloudflareWorkerStatus.mockResolvedValue({
    workerName: 'app',
    activeVersionId: 'new-version',
    deployedVersionIds: ['old-version', 'new-version'],
    versions: [
      { id: 'old-version', metadata: metadata(['001_init.sql']) },
      { id: 'new-version', metadata: metadata(['001_init.sql', '002_add_email.sql']) },
    ],
  });
});

describe('void project rollback --platform cloudflare', () => {
  it.each([
    { history: null, warns: true },
    { history: ['001_init.sql'], warns: false },
    { history: ['001_other.sql'], warns: true },
  ])(
    'compares skipped or compact SQL history before rolling back ($history)',
    async ({ history, warns }) => {
      mockReadDeploymentPlatform.mockReturnValue('cloudflare');
      mockReadCloudflareWorkerStatus.mockResolvedValue({
        workerName: 'app',
        activeVersionId: 'new-version',
        deployedVersionIds: ['old-version', 'new-version'],
        versions: [
          { id: 'old-version', metadata: metadata(['001_init.sql']) },
          {
            id: 'new-version',
            metadata: {
              ...metadata(null),
              ...(history && { migrationSummary: summarizeCloudflareMigrations(history) }),
            },
          },
        ],
      });
      await runRollbackCommand('/app', 'old-version');
      expect(log.warn).toHaveBeenCalledTimes(warns ? 1 : 0);
      expect(mockActivateCloudflareExistingVersion).toHaveBeenCalledOnce();
    },
  );

  it('rolls back the Cloudflare Worker after a one-off deploy from a Void project', async () => {
    mockReadDeploymentPlatform.mockReturnValue('void');

    await runRollbackCommand('/app', 'old-version', 'cloudflare');

    expect(mockActivateCloudflareExistingVersion).toHaveBeenCalledWith(
      { workerName: 'app' },
      expect.objectContaining({ id: 'old-version' }),
      expect.objectContaining({ id: 'new-version' }),
    );
    // The bare restore command would follow the saved Void platform.
    expect(messages()).toContain('`void db restore --platform cloudflare --bookmark <bookmark>`');
    expect(output.printSuccess).toHaveBeenCalledWith('Rolled back to old-version.');
  });

  it('rolls back the Cloudflare Worker when deployment is disabled in the saved project', async () => {
    mockReadDeploymentPlatform.mockReturnValue('none');

    await runRollbackCommand('/app', 'old-version', 'cloudflare');

    expect(mockActivateCloudflareExistingVersion).toHaveBeenCalled();
  });

  it('keeps the bare restore command when Cloudflare is the saved platform', async () => {
    mockReadDeploymentPlatform.mockReturnValue('cloudflare');

    await runRollbackCommand('/app', 'old-version');

    expect(mockActivateCloudflareExistingVersion).toHaveBeenCalled();
    expect(messages()).toContain('`void db restore --bookmark <bookmark>`');
  });

  it('follows the saved Void platform without --platform', async () => {
    mockReadDeploymentPlatform.mockReturnValue('void');

    await expect(runRollbackCommand('/app', 'old-version')).rejects.toThrow(
      'Not logged in. Run `void account login` first.',
    );

    expect(mockReadCloudflareWorkerStatus).not.toHaveBeenCalled();
  });

  it('stops the spinner once and fails when the Cloudflare activation fails', async () => {
    mockReadDeploymentPlatform.mockReturnValue('cloudflare');
    mockActivateCloudflareExistingVersion.mockRejectedValueOnce(new Error('activation failed'));

    await expect(runRollbackCommand('/app', 'old-version')).rejects.toThrow('activation failed');

    expect(spinner.stop.mock.calls).toEqual([['Rollback failed.']]);
    expect(output.printSuccess).not.toHaveBeenCalled();
  });
});

describe('void project rollback on the Void platform', () => {
  beforeEach(() => {
    mockReadDeploymentPlatform.mockReturnValue('void');
    mockGetToken.mockReturnValue('token');
    mockReadProjectConfig.mockReturnValue({ projectId: 'project-1', slug: 'app' });
    mockListDeployments.mockResolvedValue({
      activeDeploymentId: 'new',
      deployments: [
        { id: 'new', status: 'live', retained: true },
        { id: 'old', status: 'live', retained: true },
      ],
    });
  });

  it('reports a rejected rollback with the server error, without rewording it', async () => {
    mockRollback.mockResolvedValueOnce({ ok: false, error: 'Deployment is no longer retained.' });

    await expect(runRollbackCommand('/app', 'old')).rejects.toThrow(
      new Error('Deployment is no longer retained.'),
    );

    expect(spinner.stop.mock.calls).toEqual([['Rollback complete.']]);
    expect(output.printSuccess).not.toHaveBeenCalled();
  });

  it('names the project in the command that undoes a migration', async () => {
    mockListDeployments.mockResolvedValue({
      activeDeploymentId: 'new',
      deployments: [
        { id: 'new', status: 'live', retained: true, applied_migrations: '["001_users.sql"]' },
        { id: 'old', status: 'live', retained: true },
      ],
    });
    mockRollback.mockResolvedValueOnce({ ok: true });

    await runRollbackCommand('/app', 'old');

    // `void db restore` also follows VOID_PROJECT, which this rollback ignored.
    expect(messages()).toContain('`void db restore --project=app --bookmark <bookmark>`');
  });

  describe('when the platform is not sure that the database has every migration', () => {
    beforeEach(() => {
      mockRollback.mockRejectedValueOnce(
        new PlatformApiError(
          'Rollback failed',
          409,
          JSON.stringify({
            error: 'rollback_migrations_unconfirmed',
            message: 'The database lacks them.',
            missingMigrations: ['002_posts.sql'],
            unreadDatabase: 'DB',
          }),
        ),
      );
    });

    it('asks, and confirms the exact migrations', async () => {
      mockRollback.mockResolvedValueOnce({ ok: true });

      await runRollbackCommand('/app', 'old');

      expect(confirm).toHaveBeenCalledOnce();
      expect(messages()).toContain('002_posts.sql');
      // It answered the first read, and not this one.
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('could not read D1 database DB'),
      );
      expect(mockRollback.mock.calls.map((call): unknown => call[2])).toEqual([
        {},
        { allowMissingMigrations: ['002_posts.sql'] },
      ]);
      expect(output.printSuccess).toHaveBeenCalledWith('Rolled back to old.');
    });

    it('sends nothing more when the user declines', async () => {
      vi.mocked(confirm).mockResolvedValueOnce(false);
      await expect(runRollbackCommand('/app', 'old')).rejects.toThrow('process.exit:0');
      expect(mockRollback).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ['', '["001_users.sql"]', 1],
    [', also without a question', '[]', 0],
  ])(
    'says that it compares with a saved list when the database could not be read%s',
    async (_, applied, questions) => {
      mockListDeployments.mockResolvedValue({
        activeDeploymentId: 'new',
        deployments: [
          { id: 'new', status: 'live', retained: true, applied_migrations: applied },
          { id: 'old', status: 'live', retained: true, unread_database: 'DB' },
        ],
      });
      mockRollback.mockResolvedValueOnce({ ok: true });

      await runRollbackCommand('/app', 'old');

      expect(confirm).toHaveBeenCalledTimes(questions);
      const warnings = vi.mocked(log.warn).mock.calls.map(([message]) => String(message));
      expect(warnings.filter((message) => message.includes('D1 database DB'))).toHaveLength(1);
      expect(warnings[0]).toContain('could not read D1 database DB');
    },
  );

  it('confirms every migration that is missing from the applied list of the deployment', async () => {
    mockListDeployments.mockResolvedValue({
      activeDeploymentId: 'new',
      deployments: [
        { id: 'new', status: 'live', retained: true, applied_migrations: '["001_users.sql"]' },
        // Its build has the migration, but was deployed with `--skip-migrations`.
        {
          id: 'old',
          status: 'live',
          retained: true,
          applied_migrations: '[]',
          manifest: JSON.stringify({ migrations: { names: ['001_users.sql'] } }),
        },
      ],
    });
    mockRollback.mockResolvedValueOnce({ ok: true });

    await runRollbackCommand('/app', 'old');

    expect(confirm).toHaveBeenCalledOnce();
    // Platform 1.21.1 compares exactly these.
    expect(mockRollback).toHaveBeenCalledWith('project-1', 'old', {
      allowDestructive: ['001_users.sql'],
    });
  });

  it('rolls back a second time, over migrations that the live deployment does not list', async () => {
    // An earlier rollback from `newest` made `middle` live. The platform still counts c.sql.
    mockListDeployments.mockResolvedValue({
      activeDeploymentId: 'middle',
      deployments: [
        ['newest', ['a.sql', 'b.sql', 'c.sql']],
        ['middle', ['a.sql', 'b.sql']],
        ['old', ['a.sql']],
      ].map(([id, applied]) => ({
        id,
        status: 'live',
        retained: true,
        applied_migrations: JSON.stringify(applied),
      })),
    });
    mockRollback
      .mockRejectedValueOnce(
        new PlatformApiError(
          'Rollback failed',
          400,
          JSON.stringify({
            error: 'destructive_rollback',
            message: 'Rollback is destructive.',
            destructiveMigrations: ['b.sql', 'c.sql'],
          }),
        ),
      )
      .mockResolvedValueOnce({ ok: true });

    await runRollbackCommand('/app', 'old');

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(messages()).toContain('c.sql');
    expect(mockRollback.mock.calls.map((call): unknown => call[2])).toEqual([
      { allowDestructive: ['b.sql'] },
      { allowDestructive: ['b.sql', 'c.sql'] },
    ]);
    expect(output.printSuccess).toHaveBeenCalledWith('Rolled back to old.');
  });

  it('stops the spinner once and fails when the rollback request fails', async () => {
    mockRollback.mockRejectedValueOnce(new Error('Rollback failed: 500'));

    await expect(runRollbackCommand('/app', 'old')).rejects.toThrow('Rollback failed: 500');

    expect(spinner.stop.mock.calls).toEqual([['Rollback failed.']]);
  });
});
