import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { log } from '../../src/cli/output.ts';
import { listInstallationManifests } from '../../src/cli/platform-registry.ts';
import {
  findSavedPlatformInstallPlan,
  listSavedPlatformInstallPlans,
  removeSavedPlatformInstallPlan,
  savePlatformInstallChoices,
} from '../../src/cli/platform-saved-plans.ts';
import { platformInstallCommandArguments } from '../../src/cli/platform-setup.ts';
import type { PlatformInstallCommandOptions } from '../../src/cli/platform-setup.ts';

let directory: string;
const options: PlatformInstallCommandOptions = {
  commandName: 'void-dev',
  accountId: 'account',
  installationSlug: 'team',
  displayName: "Team's Platform",
  applicationDomain: 'apps.example.com',
  zoneName: 'example.com',
  controlPlaneDomain: 'api.example.com',
  dedicatedZone: false,
  workersDev: false,
  authentication: { providers: ['cloudflare-access'], configurable: true, accessProtection: true },
  hyperdrive: 'managed-drive-id',
  runtime: '/build output',
  yes: false,
};
const argumentsFor = (changes: Partial<PlatformInstallCommandOptions> = {}) =>
  platformInstallCommandArguments({ ...options, ...changes }).slice(2);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'void-saved-plans-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe('saved platform install choices', () => {
  it('preserves names and paths without shell parsing or creating an installation', async () => {
    savePlatformInstallChoices(
      argumentsFor({ authConfig: '/auth config.json' }),
      'Team Account',
      directory,
    );
    expect(listSavedPlatformInstallPlans(directory)).toEqual([
      expect.objectContaining({
        accountName: 'Team Account',
        args: expect.objectContaining({
          name: 'team',
          displayName: "Team's Platform",
          account: 'account',
          applicationDomain: 'apps.example.com',
          controlPlaneDomain: 'api.example.com',
          hyperdrive: 'managed-drive-id',
          runtime: '/build output',
          authConfig: '/auth config.json',
          dedicatedZone: false,
          dedicatedZoneSpecified: true,
          yes: false,
          resume: false,
          plan: false,
        }),
      }),
    ]);
    expect(listInstallationManifests(directory)).toEqual([]);
    if (process.platform !== 'win32') {
      expect((await stat(join(directory, (await readdir(directory))[0]))).mode & 0o777).toBe(0o600);
    }
  });

  it('replays minimal runtime logs in a saved plan', () => {
    savePlatformInstallChoices(argumentsFor({ runtimeLogs: 'minimal' }), 'Account', directory);
    expect(listSavedPlatformInstallPlans(directory)[0].args).toMatchObject({
      runtimeLogs: 'minimal',
    });
    expect(argumentsFor()).not.toContain('--runtime-logs');
  });

  it.each(['apac', 'automatic'] as const)(
    'replays storage location %s in a saved plan',
    (storageLocation) => {
      savePlatformInstallChoices(argumentsFor({ storageLocation }), 'Account', directory);
      expect(listSavedPlatformInstallPlans(directory)[0].args.storageLocation).toBe(
        storageLocation,
      );
      expect(argumentsFor()).not.toContain('--storage-location');
    },
  );

  it('updates the same account and slug while retaining plans for other accounts', () => {
    const first = savePlatformInstallChoices(argumentsFor(), 'Account', directory);
    const other = savePlatformInstallChoices(
      argumentsFor({ accountId: 'other-account' }),
      'Other',
      directory,
    );
    const updated = savePlatformInstallChoices(
      argumentsFor({ displayName: 'Updated' }),
      'Account',
      directory,
    );
    expect(updated.id).toBe(first.id);
    expect(other.id).not.toBe(first.id);
    expect(listSavedPlatformInstallPlans(directory)).toHaveLength(2);
    expect(
      listSavedPlatformInstallPlans(directory).find((plan) => plan.id === first.id)?.args
        .displayName,
    ).toBe('Updated');
    removeSavedPlatformInstallPlan(updated.args, directory);
    expect(listSavedPlatformInstallPlans(directory).map((plan) => plan.id)).toEqual([other.id]);
  });

  it('stores login and protection selections without approval to apply them', () => {
    savePlatformInstallChoices(argumentsFor(), 'Account', directory);
    expect(listSavedPlatformInstallPlans(directory)[0]?.args).toMatchObject({
      loginMethods: ['cloudflare-access'],
      accessProtection: true,
    });
    for (const flag of ['--yes', '--plan', '--resume']) {
      expect(() =>
        savePlatformInstallChoices([...argumentsFor(), flag], 'Account', directory),
      ).toThrow('without mutation approval');
    }
  });

  it('reports a corrupt plan it was asked for with its local path', async () => {
    const saved = savePlatformInstallChoices(argumentsFor(), 'Account', directory);
    const path = join(directory, (await readdir(directory))[0]);
    await writeFile(path, '{');
    expect(() =>
      findSavedPlatformInstallPlan(saved.args.account, saved.args.name, directory),
    ).toThrow(`platform: Invalid saved installation plan ${toSlash(path)}: `);
  });

  describe('listing', () => {
    const jsonError = (text: string) => () => {
      try {
        JSON.parse(text);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error('expected invalid JSON');
    };
    type PlanCorruption = [
      name: string,
      corrupt: (path: string) => void,
      reason: (path: string) => string,
    ];
    const unreadable: PlanCorruption = [
      'an unreadable',
      (path) => chmodSync(path, 0o000),
      (path) => `EACCES: permission denied, open '${path}'`,
    ];
    const corruptions: Array<PlanCorruption> = [
      [
        'mismatched',
        (path) => {
          const value = JSON.parse(readFileSync(path, 'utf8')) as { arguments: Array<string> };
          value.arguments[value.arguments.indexOf('account')] = 'another-account';
          writeFileSync(path, JSON.stringify(value));
        },
        () => 'Plan identity does not match its file.',
      ],
      ['truncated', (path) => writeFileSync(path, '{'), jsonError('{')],
      ['empty', (path) => writeFileSync(path, ''), jsonError('')],
      ['an invalid', (path) => writeFileSync(path, '[]'), () => 'Expected an installation plan.'],
      // Windows has no POSIX read permission to remove, and root reads any file.
      ...(process.platform === 'win32' || process.getuid?.() === 0 ? [] : [unreadable]),
    ];

    it.each(corruptions)(
      'skips %s plan with a warning naming the file',
      async (_, corrupt, reason) => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        savePlatformInstallChoices(argumentsFor(), 'Account', directory);
        const path = join(directory, (await readdir(directory))[0]);
        const other = savePlatformInstallChoices(
          argumentsFor({ accountId: 'other-account' }),
          'Other',
          directory,
        );
        corrupt(path);

        expect(listSavedPlatformInstallPlans(directory).map((plan) => plan.id)).toEqual([other.id]);
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          `Skipped invalid saved installation plan ${toSlash(path)}: ${reason(toSlash(path))}`,
        );
      },
    );
  });
});
