import { createHash } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  setInstallationEndpoints,
} from '@void/platform';
import { toSlash } from 'pathslash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import {
  acquirePlatformLifecycleLock,
  assertPlatformInstallationSlugAvailable,
  getActivePlatformConnection,
  findPlatformConnections,
  platformConnectionSlug,
  listInstallationManifests,
  listPlatformConnections,
  normalizePlatformApiUrl,
  platformCredentialAccount,
  savePlatformConnection,
  selectPlatformConnection,
  promoteInstallationSecrets,
  readInstallationRecoverySecrets,
  removeInstallationRecoverySecrets,
  resolveInstallationManifest,
  writePendingInstallationSecrets,
  writeInstallationManifest,
} from '../../src/cli/platform-registry.ts';

// Runs once, right after the next stat of a file: another process acting between a check and the
// change that relies on it.
const race = vi.hoisted(() => ({ afterStat: null as (() => void) | null }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const afterStat =
    <A extends Array<unknown>, R>(stat: (...args: A) => R) =>
    (...args: A): R => {
      const result = stat(...args);
      const hook = race.afterStat;
      race.afterStat = null;
      hook?.();
      return result;
    };
  return { ...fs, fstatSync: afterStat(fs.fstatSync), statSync: afterStat(fs.statSync) };
});

const keychain = vi.hoisted(() => ({
  locked: false,
  passwords: new Map<string, string>(),
}));

vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    readonly account: string;

    constructor(service: string, account: string) {
      this.account = `${service}:${account}`;
    }

    getPassword() {
      if (keychain.locked) {
        throw new Error('User interaction is not allowed');
      }
      return keychain.passwords.get(this.account) ?? null;
    }

    setPassword(password: string) {
      keychain.passwords.set(this.account, password);
    }
  },
}));

const roots: Array<string> = [];

beforeEach(() => {
  process.env.VOID_PLATFORM_RECOVERY_KEY = Buffer.alloc(32, 7).toString('base64');
});

async function temporaryRegistry(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'void-platform-registry-'));
  roots.push(directory);
  return directory;
}

function exampleInstallation() {
  return setInstallationEndpoints(
    createPlatformInstallationManifest({
      account: { id: 'account_123', name: 'Developer Platform Experience' },
      createdAt: '2026-09-14T00:00:00.000Z',
      deployment: createPlatformDeploymentManifest({
        application: { baseDomain: 'example.com', zoneName: 'example.com' },
        displayName: 'Example',
        installationSlug: 'example',
      }),
      id: 'example-a1b2c3d4',
      ownershipNonce: '0123456789abcdef0123456789abcdef',
      platformVersion: '0.10.13',
    }),
    { apiUrl: 'https://api.example.com', dashboardUrl: null, proxyUrl: null },
    '2026-09-14T00:00:00.000Z',
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  race.afterStat = null;
  keychain.locked = false;
  keychain.passwords.clear();
  delete process.env.VOID_PLATFORM_RECOVERY_KEY;
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('platform registry', () => {
  it('serializes mutating lifecycle operations per installation', async () => {
    const directory = await temporaryRegistry();
    const release = acquirePlatformLifecycleLock('account_123', 'example', directory);
    expect(() => acquirePlatformLifecycleLock('account_123', 'example', directory)).toThrow(
      'Another lifecycle operation is active',
    );
    const releaseOther = acquirePlatformLifecycleLock('account_123', 'other', directory);
    releaseOther();
    release();
    const releaseAgain = acquirePlatformLifecycleLock('account_123', 'example', directory);
    releaseAgain();
  });

  describe('stale lock takeover', () => {
    const deadPid = 999_999;
    const owner = (pid: number) =>
      `${JSON.stringify({ host: hostname(), pid, startedAt: new Date().toISOString() })}\n`;

    // Another taker, this test process, holds the guard for removing the lock.
    function expectHeldGuard(error: unknown): void {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(
        new RegExp(
          `^platform: Another lifecycle operation is active for example in account account_123\\. It is held by pid ${process.pid}\\. If no void process is running, delete .+\\.takeover-[0-9a-f]{16}\\.$`,
        ),
      );
    }

    it('names the holder and the lock file when a lifecycle lock is busy', async () => {
      const directory = await temporaryRegistry();
      const release = acquirePlatformLifecycleLock('account_123', 'example', directory);

      expect(() => acquirePlatformLifecycleLock('account_123', 'example', directory)).toThrow(
        new Error(
          `platform: Another lifecycle operation is active for example in account account_123. It is held by pid ${process.pid}. If no void process is running, delete ${toSlash(join(directory, 'locks', 'account_123-example.lock'))}.`,
        ),
      );
      release();
    });

    // Windows can't remove a directory while the lock file in it is open.
    it.skipIf(process.platform === 'win32')(
      'releases a lock whose directory was removed',
      async () => {
        const directory = await temporaryRegistry();
        const release = acquirePlatformLifecycleLock('account_123', 'example', directory);
        await rm(join(directory, 'locks'), { recursive: true });

        expect(release).not.toThrow();
      },
    );

    async function lifecycleLockPath(directory: string): Promise<string> {
      await mkdir(join(directory, 'locks'), { recursive: true });
      return join(directory, 'locks', 'account_123-example.lock');
    }

    // A file system may give the replacement lock the inode number of the one just removed.
    // Overwriting in place models that exactly.
    const replace = {
      'a new file': (path: string, contents: string) => {
        rmSync(path);
        writeFileSync(path, contents);
      },
      'a new file with the old inode number': (path: string, contents: string) =>
        writeFileSync(path, contents),
    };

    it.each(Object.keys(replace) as Array<keyof typeof replace>)(
      'lets only one of two racing processes take over a lifecycle lock, replaced by %s',
      async (replacement) => {
        const directory = await temporaryRegistry();
        const lockPath = await lifecycleLockPath(directory);
        await writeFile(lockPath, owner(deadPid));
        const other = owner(process.pid);
        const kill = process.kill.bind(process);
        // Another CLI process also finds the owner dead, and takes the lock over first.
        vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          if (pid !== deadPid) {
            return kill(pid, signal);
          }
          replace[replacement](lockPath, other);
          throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        });

        expect(() => acquirePlatformLifecycleLock('account_123', 'example', directory)).toThrow(
          'platform: Another lifecycle operation is active for example in account account_123.',
        );
        expect(await readFile(lockPath, 'utf8')).toBe(other);
      },
    );

    it('lets only one of two processes remove the same stale lifecycle lock', async () => {
      const directory = await temporaryRegistry();
      const lockPath = await lifecycleLockPath(directory);
      await writeFile(lockPath, owner(deadPid));
      const kill = process.kill.bind(process);
      let other: (() => void) | Error | undefined;
      let raced = false;
      vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (pid !== deadPid) {
          return kill(pid, signal);
        }
        // Once the first process has judged the lock stale, a second one does the same, and
        // runs its takeover while the first is between checking the lock and removing it.
        if (!raced) {
          raced = true;
          race.afterStat = () => {
            try {
              other = acquirePlatformLifecycleLock('account_123', 'example', directory);
            } catch (error) {
              other = error as Error;
            }
          };
        }
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      });

      const release = acquirePlatformLifecycleLock('account_123', 'example', directory);

      expectHeldGuard(other);
      expect(JSON.parse(await readFile(lockPath, 'utf8')).pid).toBe(process.pid);
      release();
      expect(await readdir(join(directory, 'locks'))).toEqual([]);
    });

    it('takes over a lifecycle lock left by a crashed process', async () => {
      const directory = await temporaryRegistry();
      const lockPath = await lifecycleLockPath(directory);
      await writeFile(lockPath, owner(deadPid));
      const kill = process.kill.bind(process);
      vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (pid === deadPid) {
          throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        }
        return kill(pid, signal);
      });

      const release = acquirePlatformLifecycleLock('account_123', 'example', directory);
      expect(JSON.parse(await readFile(lockPath, 'utf8')).pid).toBe(process.pid);
      release();
      expect(await pathExists(lockPath)).toBe(false);
      expect(await readdir(join(directory, 'locks'))).toEqual([]);
    });

    describe('with a takeover guard', () => {
      const busy =
        'platform: Another lifecycle operation is active for example in account account_123.';

      // Runs each step after the next stat call, in turn.
      function afterStats(...steps: Array<() => void>): void {
        const [step, ...rest] = steps;
        race.afterStat = step
          ? () => {
              afterStats(...rest);
              step();
            }
          : null;
      }

      // A taker guards its removal of a stale file with a file named for that exact file.
      async function guardPathFor(path: string): Promise<string> {
        const id = createHash('sha256')
          .update(`${(await stat(path, { bigint: true })).ino}\n${await readFile(path, 'utf8')}`)
          .digest('hex')
          .slice(0, 16);
        return `${path}.takeover-${id}`;
      }

      async function crashedGuard(path: string): Promise<string> {
        const guardPath = await guardPathFor(path);
        await writeFile(guardPath, `${deadPid} crashed\n`);
        const minuteAgo = new Date(Date.now() - 60 * 1000);
        await utimes(guardPath, minuteAgo, minuteAgo);
        return guardPath;
      }

      function replaceFile(path: string, contents: string): void {
        rmSync(path);
        writeFileSync(path, contents);
      }

      // Sets up a stale lifecycle lock, and runs `steps` once this process has judged it stale.
      async function staleLifecycleLock(...steps: Array<() => void>) {
        const directory = await temporaryRegistry();
        const lockPath = await lifecycleLockPath(directory);
        const crashed = owner(deadPid);
        await writeFile(lockPath, crashed);
        const kill = process.kill.bind(process);
        let judged = false;
        vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          if (pid !== deadPid) {
            return kill(pid, signal);
          }
          if (!judged) {
            judged = true;
            afterStats(...steps);
          }
          throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        });
        return { crashed, directory, lockPath };
      }

      it('takes over a lifecycle lock after a crash during an earlier takeover', async () => {
        const { directory, lockPath } = await staleLifecycleLock();
        await crashedGuard(lockPath);
        // The crashed takeover's own guard was left by a second crash.
        await crashedGuard(await crashedGuard(lockPath));

        const release = acquirePlatformLifecycleLock('account_123', 'example', directory);

        expect(JSON.parse(await readFile(lockPath, 'utf8')).pid).toBe(process.pid);
        expect(await readdir(join(directory, 'locks'))).toEqual(['account_123-example.lock']);
        release();
        expect(await readdir(join(directory, 'locks'))).toEqual([]);
      });

      it('keeps the guard of a takeover that replaced a crashed guard', async () => {
        let guardPath = '';
        // While this process reads the crashed guard, another removes it and starts a takeover.
        const { crashed, directory, lockPath } = await staleLifecycleLock(() =>
          replaceFile(guardPath, 'other takeover\n'),
        );
        guardPath = await crashedGuard(lockPath);

        expect(() => acquirePlatformLifecycleLock('account_123', 'example', directory)).toThrow(
          busy,
        );
        expect(await readFile(guardPath, 'utf8')).toBe('other takeover\n');
        expect(await readFile(lockPath, 'utf8')).toBe(crashed);
        expect((await readdir(join(directory, 'locks'))).sort()).toEqual([
          'account_123-example.lock',
          basename(guardPath),
        ]);
      });

      it('lets only one of two processes remove the same crashed guard', async () => {
        let other: (() => void) | Error | undefined;
        const { directory, lockPath } = await staleLifecycleLock(
          // This process reads the crashed guard, then creates and reads its own guard.
          () => {},
          () => {},
          // Between checking the crashed guard and removing it, a second process tries.
          () => {
            try {
              other = acquirePlatformLifecycleLock('account_123', 'example', directory);
            } catch (error) {
              other = error as Error;
            }
          },
        );
        await crashedGuard(lockPath);

        const release = acquirePlatformLifecycleLock('account_123', 'example', directory);

        expectHeldGuard(other);
        expect(JSON.parse(await readFile(lockPath, 'utf8')).pid).toBe(process.pid);
        release();
        expect(await readdir(join(directory, 'locks'))).toEqual([]);
      });

      it('keeps the guard of a taker that stalls inside it', async () => {
        let other: (() => void) | Error | undefined;
        const { directory, lockPath } = await staleLifecycleLock(
          // This process creates and reads its own guard.
          () => {},
          // It has read the stale lock and stalls before removing it. Meanwhile a second process
          // also finds the lock stale, along with this process's guard, which is now old.
          () => {
            const now = Date.now();
            vi.spyOn(Date, 'now').mockReturnValue(now + 60 * 1000);
            try {
              other = acquirePlatformLifecycleLock('account_123', 'example', directory);
            } catch (error) {
              other = error as Error;
            }
          },
        );

        const release = acquirePlatformLifecycleLock('account_123', 'example', directory);

        expectHeldGuard(other);
        expect(JSON.parse(await readFile(lockPath, 'utf8')).pid).toBe(process.pid);
        release();
        expect(await readdir(join(directory, 'locks'))).toEqual([]);
      });

      it('leaves a lock to the process taking it over when its owner releases it', async () => {
        const directory = await temporaryRegistry();
        const lockPath = await lifecycleLockPath(directory);
        const releaseOwner = acquirePlatformLifecycleLock('account_123', 'example', directory);
        let created = false;
        const kill = process.kill.bind(process);
        let judged = false;
        vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          if (judged) {
            return kill(pid, signal);
          }
          // A second process wrongly judges the owner gone. While it creates its guard and reads
          // the lock, the owner releases the lock, and a third process tries to create it.
          judged = true;
          afterStats(
            () => {},
            () => {
              releaseOwner();
              try {
                writeFileSync(lockPath, 'third process\n', { flag: 'wx' });
                created = true;
              } catch {
                // The lock is still there.
              }
            },
          );
          throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        });

        const release = acquirePlatformLifecycleLock('account_123', 'example', directory);

        expect(created).toBe(false);
        expect(JSON.parse(await readFile(lockPath, 'utf8')).pid).toBe(process.pid);
        release();
        expect(await readdir(join(directory, 'locks'))).toEqual([]);
      });

      it('releases only its own guard', async () => {
        let guardPath = '';
        // After this process creates its guard, another process replaces it.
        const { directory, lockPath } = await staleLifecycleLock(
          () => {},
          () => replaceFile(guardPath, 'other takeover\n'),
        );
        guardPath = await guardPathFor(lockPath);

        const release = acquirePlatformLifecycleLock('account_123', 'example', directory);

        expect(JSON.parse(await readFile(lockPath, 'utf8')).pid).toBe(process.pid);
        expect(await readFile(guardPath, 'utf8')).toBe('other takeover\n');
        release();
      });
    });

    it.each(Object.keys(replace) as Array<keyof typeof replace>)(
      'releases only its own lifecycle lock, replaced by %s',
      async (replacement) => {
        const directory = await temporaryRegistry();
        const lockPath = await lifecycleLockPath(directory);
        const release = acquirePlatformLifecycleLock('account_123', 'example', directory);
        // Another host judged this lock stale and replaced it.
        const other = `${JSON.stringify({ host: 'other-host', pid: 1, startedAt: new Date().toISOString() })}\n`;
        replace[replacement](lockPath, other);

        release();

        expect(await readFile(lockPath, 'utf8')).toBe(other);
        expect(await readdir(join(directory, 'locks'))).toEqual(['account_123-example.lock']);
      },
    );

    const connection = {
      accountId: null,
      apiUrl: 'https://platform.example.com',
      applicationDomain: null,
      displayName: 'Example',
      installationId: null,
      kind: 'connected',
      proxyUrl: null,
    } as const;

    async function staleRegistryLock(directory: string): Promise<string> {
      const lockPath = join(directory, '.registry.lock');
      await writeFile(lockPath, '');
      const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
      await utimes(lockPath, hourAgo, hourAgo);
      return lockPath;
    }

    it('lets only one of two racing processes take over the registry lock', async () => {
      const directory = await temporaryRegistry();
      const lockPath = await staleRegistryLock(directory);
      const crashed = join(directory, 'crashed.lock');
      // Another CLI process also finds the lock stale, and takes it over first. It moves the
      // file aside rather than deleting it, since Windows keeps an open file's name.
      race.afterStat = () => {
        renameSync(lockPath, crashed);
        writeFileSync(lockPath, 'other process\n');
      };

      expect(() => savePlatformConnection(connection, directory)).toThrow(
        'platform: Another process is updating the platform registry.',
      );
      await rm(crashed);
      expect(await readdir(directory)).toEqual(['.registry.lock']);
      expect(listPlatformConnections(directory)).toEqual([]);
    });

    it('takes over a registry lock left by a crashed process', async () => {
      const directory = await temporaryRegistry();
      await staleRegistryLock(directory);

      savePlatformConnection(connection, directory);

      expect(await readdir(directory)).toEqual(['registry.json']);
      expect(listPlatformConnections(directory).map(({ apiUrl }) => apiUrl)).toEqual([
        'https://platform.example.com',
      ]);
    });
  });

  it('never replaces the recovery key when the keychain cannot be read', async () => {
    delete process.env.VOID_PLATFORM_RECOVERY_KEY;
    const directory = await temporaryRegistry();
    const first = exampleInstallation();
    writeInstallationManifest(first, directory);
    writePendingInstallationSecrets(first, { databaseUrl: 'postgres://first' }, directory);
    promoteInstallationSecrets(first, directory);
    const savedKeys = new Map(keychain.passwords);
    expect(savedKeys.size).toBe(1);
    const second = { ...exampleInstallation(), id: 'second-a1b2c3d4' };
    writeInstallationManifest(second, directory);

    keychain.locked = true;
    expect(() =>
      writePendingInstallationSecrets(second, { databaseUrl: 'postgres://second' }, directory),
    ).toThrow(
      `platform: The system keychain is locked or unavailable, so the platform recovery key can't be read. Unlock or set up a system keychain, or set VOID_PLATFORM_RECOVERY_KEY from your secret manager in headless environments.`,
    );
    expect(() => readInstallationRecoverySecrets(first, directory)).toThrow(
      new Error(
        `platform: The system keychain is locked or unavailable, so the platform recovery key can't be read. Unlock or set up a system keychain, or set VOID_PLATFORM_RECOVERY_KEY from your secret manager in headless environments.`,
      ),
    );

    keychain.locked = false;
    expect(keychain.passwords).toEqual(savedKeys);
    expect(readInstallationRecoverySecrets(first, directory)).toEqual({
      databaseUrl: 'postgres://first',
    });
  });

  it('rejects a fresh installation slug after a competing checkpoint appears', async () => {
    const directory = await temporaryRegistry();
    writeInstallationManifest({ ...exampleInstallation(), status: 'planned' }, directory);

    expect(() => assertPlatformInstallationSlugAvailable('example', directory)).toThrow(
      'already uses this name',
    );
    expect(() => assertPlatformInstallationSlugAvailable('other', directory)).not.toThrow();
  });

  it('normalizes and validates API origins', () => {
    expect(normalizePlatformApiUrl('https://platform.example.com/')).toBe(
      'https://platform.example.com',
    );
    expect(normalizePlatformApiUrl('http://localhost:8787')).toBe('http://localhost:8787');
    expect(normalizePlatformApiUrl('http://[::1]:8787')).toBe('http://[::1]:8787');
    expect(() => normalizePlatformApiUrl('http://platform.example.com')).toThrow('HTTPS');
    expect(() => normalizePlatformApiUrl('https://user@example.com')).toThrow('credentials');
    expect(() => normalizePlatformApiUrl('https://example.com/api')).toThrow(
      'must not contain a path',
    );
  });

  it('stores credentials under an origin-scoped key', () => {
    expect(platformCredentialAccount('https://one.example.com')).not.toBe(
      platformCredentialAccount('https://two.example.com'),
    );
  });

  it('automatically selects one connection and persists an explicit selection', async () => {
    const directory = await temporaryRegistry();
    const first = savePlatformConnection(
      {
        accountId: null,
        apiUrl: 'https://one.example.com',
        applicationDomain: null,
        displayName: 'One',
        installationId: null,
        kind: 'connected',
        proxyUrl: 'https://proxy.one.example.com',
      },
      directory,
    );
    expect(getActivePlatformConnection(directory)).toEqual(first);
    savePlatformConnection(
      {
        accountId: null,
        apiUrl: 'https://two.example.com',
        applicationDomain: null,
        displayName: 'Two',
        installationId: null,
        kind: 'connected',
        proxyUrl: 'https://proxy.two.example.com',
      },
      directory,
    );
    expect(selectPlatformConnection('One', directory).id).toBe(first.id);
    expect(getActivePlatformConnection(directory)?.displayName).toBe('One');
    expect(listPlatformConnections(directory)).toHaveLength(2);
    expect(await readFile(join(directory, 'registry.json'), 'utf8')).not.toContain('token');
  });

  it('writes and discovers exact installation manifests', async () => {
    const directory = await temporaryRegistry();
    const manifest = exampleInstallation();
    writeInstallationManifest(manifest, directory);
    expect(listInstallationManifests(directory)).toEqual([manifest]);
  });

  it('keeps an installed platform selectable by slug after changing its API origin', async () => {
    const directory = await temporaryRegistry();
    const manifest = exampleInstallation();
    writeInstallationManifest(manifest, directory);
    const old = savePlatformConnection(
      {
        accountId: manifest.account.id,
        installationId: manifest.id,
        displayName: 'Example',
        kind: 'installed',
        apiUrl: 'https://old.example.org',
        applicationDomain: null,
        proxyUrl: null,
      },
      directory,
    );
    const current = savePlatformConnection(
      { ...old, apiUrl: 'https://new.example.org' },
      directory,
    );
    expect(findPlatformConnections('example', directory)).toEqual([current]);
  });

  it('resolves a local installation slug for selection without changing the default on lookup', async () => {
    const directory = await temporaryRegistry();
    const manifest = exampleInstallation();
    writeInstallationManifest(manifest, directory);
    const connection = savePlatformConnection(
      {
        accountId: manifest.account.id,
        apiUrl: manifest.endpoints.apiUrl!,
        applicationDomain: 'example.com',
        displayName: 'Friendly platform name',
        installationId: manifest.id,
        kind: 'installed',
        proxyUrl: null,
      },
      directory,
    );
    const before = await readFile(join(directory, 'registry.json'), 'utf8');
    expect(platformConnectionSlug(connection, [manifest])).toBe('example');
    expect(findPlatformConnections('example', directory)).toEqual([connection]);
    expect(await readFile(join(directory, 'registry.json'), 'utf8')).toBe(before);
    expect(selectPlatformConnection('example', directory).id).toBe(connection.id);
    expect(
      platformConnectionSlug({ ...connection, accountId: 'another-account' }, [manifest]),
    ).toBeNull();
    expect(platformConnectionSlug(connection, [{ ...manifest, status: 'uninstalled' }])).toBeNull();
  });

  it('refuses an ambiguous slug and lets an API URL select the intended account', async () => {
    const directory = await temporaryRegistry();
    const first = exampleInstallation();
    const second = {
      ...first,
      account: { id: 'account_456', name: 'Other account' },
      id: 'example-other',
    };
    for (const [index, manifest] of [first, second].entries()) {
      writeInstallationManifest(manifest, directory);
      savePlatformConnection(
        {
          accountId: manifest.account.id,
          apiUrl: `https://api-${index}.example.com`,
          applicationDomain: 'example.com',
          displayName: `Platform ${index}`,
          installationId: manifest.id,
          kind: 'installed',
          proxyUrl: null,
        },
        directory,
      );
    }
    expect(findPlatformConnections('example', directory)).toHaveLength(2);
    expect(() => selectPlatformConnection('example', directory)).toThrow('More than one platform');
    expect(selectPlatformConnection('https://api-0.example.com', directory).installationId).toBe(
      first.id,
    );
  });

  it('resolves connection IDs to local installations without changing the active connection', async () => {
    const directory = await temporaryRegistry();
    const manifest = exampleInstallation();
    writeInstallationManifest(manifest, directory);
    const connection = savePlatformConnection(
      {
        accountId: manifest.account.id,
        apiUrl: manifest.endpoints.apiUrl!,
        applicationDomain: 'example.com',
        displayName: 'Saved connection name',
        installationId: manifest.id,
        kind: 'installed',
        proxyUrl: null,
      },
      directory,
    );
    const otherConnection = savePlatformConnection(
      {
        accountId: null,
        apiUrl: 'https://other.example.com',
        applicationDomain: null,
        displayName: 'Other',
        installationId: null,
        kind: 'connected',
        proxyUrl: null,
      },
      directory,
    );
    const registryBeforeLookup = await readFile(join(directory, 'registry.json'), 'utf8');
    for (const selector of [manifest.id, 'example', 'Example', connection.id]) {
      expect(resolveInstallationManifest(selector, directory)).toEqual(manifest);
    }
    expect(await readFile(join(directory, 'registry.json'), 'utf8')).toBe(registryBeforeLookup);
    expect(getActivePlatformConnection(directory)?.id).toBe(otherConnection.id);
    expect(() => resolveInstallationManifest(otherConnection.id, directory)).toThrow(
      'No local installation matches',
    );
  });

  it('rejects connection IDs with mismatched, uninstalled, or missing local installations', async () => {
    const directory = await temporaryRegistry();
    const manifest = exampleInstallation();
    writeInstallationManifest(manifest, directory);
    const connection = savePlatformConnection(
      {
        accountId: manifest.account.id,
        apiUrl: manifest.endpoints.apiUrl!,
        applicationDomain: 'example.com',
        displayName: 'Example',
        installationId: manifest.id,
        kind: 'installed',
        proxyUrl: null,
      },
      directory,
    );
    savePlatformConnection({ ...connection, accountId: 'another_account' }, directory);
    expect(() => resolveInstallationManifest(connection.id, directory)).toThrow(
      'No local installation matches',
    );
    savePlatformConnection({ ...connection, accountId: null }, directory);
    expect(resolveInstallationManifest(connection.id, directory)).toEqual(manifest);
    writeInstallationManifest({ ...manifest, status: 'uninstalled' }, directory);
    expect(() => resolveInstallationManifest(connection.id, directory)).toThrow(
      'No local installation matches',
    );
    await rm(join(directory, manifest.account.id), { recursive: true });
    expect(() => resolveInstallationManifest(connection.id, directory)).toThrow(
      'No local installation matches',
    );
  });

  it('keeps recovery material private and removes it explicitly', async () => {
    const directory = await temporaryRegistry();
    const manifest = exampleInstallation();
    writeInstallationManifest(manifest, directory);
    writePendingInstallationSecrets(manifest, { databaseUrl: 'postgres://secret' }, directory);
    expect(readInstallationRecoverySecrets(manifest, directory)).toEqual({
      databaseUrl: 'postgres://secret',
    });
    promoteInstallationSecrets(manifest, directory);
    const recoveryPath = join(directory, 'account_123', 'example-a1b2c3d4.recovery.enc');
    if (process.platform !== 'win32') {
      expect((await stat(recoveryPath)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(recoveryPath, 'utf8')).not.toContain('postgres://secret');
    expect(readInstallationRecoverySecrets(manifest, directory)).toEqual({
      databaseUrl: 'postgres://secret',
    });
    writePendingInstallationSecrets(manifest, { databaseUrl: 'postgres://replacement' }, directory);
    promoteInstallationSecrets(manifest, directory);
    expect(readInstallationRecoverySecrets(manifest, directory)).toEqual({
      databaseUrl: 'postgres://replacement',
    });
    removeInstallationRecoverySecrets(manifest, directory);
    expect(readInstallationRecoverySecrets(manifest, directory)).toBeNull();
  });

  it('migrates legacy plaintext recovery material to an encrypted envelope', async () => {
    const directory = await temporaryRegistry();
    const manifest = exampleInstallation();
    writeInstallationManifest(manifest, directory);
    const legacyPath = join(directory, 'account_123', 'example-a1b2c3d4.recovery');
    await writeFile(legacyPath, JSON.stringify({ databaseUrl: 'postgres://legacy-secret' }), {
      mode: 0o600,
    });

    expect(readInstallationRecoverySecrets(manifest, directory)).toEqual({
      databaseUrl: 'postgres://legacy-secret',
    });
    expect(await pathExists(legacyPath)).toBe(false);
    expect(
      await readFile(join(directory, 'account_123', 'example-a1b2c3d4.recovery.enc'), 'utf8'),
    ).not.toContain('legacy-secret');
  });

  it('authenticates encrypted recovery material to the installation identity', async () => {
    const directory = await temporaryRegistry();
    const manifest = exampleInstallation();
    writeInstallationManifest(manifest, directory);
    writePendingInstallationSecrets(manifest, { databaseUrl: 'postgres://secret' }, directory);
    promoteInstallationSecrets(manifest, directory);

    expect(() =>
      readInstallationRecoverySecrets(
        { ...manifest, ownershipNonce: 'fedcba9876543210fedcba9876543210' },
        directory,
      ),
    ).toThrow('Could not read encrypted recovery material');
  });
});
