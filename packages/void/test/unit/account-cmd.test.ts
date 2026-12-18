import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';

const apiUrl = 'https://platform.example.test';

const state = vi.hoisted(() => ({
  entries: 0,
  home: '',
  failure: null as 'read' | 'delete' | 'unavailable' | null,
  passwords: new Map<string, string>(),
}));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => state.home,
}));

// The keyring contract: null when no entry exists, false when there was nothing to delete, and
// a throw when the credential store itself cannot be used (locked or unavailable).
// Opening the browser goes through execFile; the clipboard copy uses the real execFileSync.
const browser = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: browser.execFile,
}));

vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    readonly account: string;

    constructor(service: string, account: string) {
      state.entries++;
      this.account = `${service}:${account}`;
    }

    getPassword() {
      if (state.failure === 'read' || state.failure === 'unavailable') {
        throw new Error('The user name or passphrase you entered is not correct');
      }
      return state.passwords.get(this.account) ?? null;
    }

    setPassword(password: string) {
      state.passwords.set(this.account, password);
    }

    deletePassword() {
      if (state.failure === 'delete' || state.failure === 'unavailable') {
        throw new Error('The user name or passphrase you entered is not correct');
      }
      return state.passwords.delete(this.account);
    }
  },
}));

const directories: Array<string> = [];
const originalPath = process.env.PATH;
const originalPlatform = process.platform;
let stdout: Array<string> = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

async function setup() {
  const { platformCredentialAccount, savePlatformConnection } =
    await import('../../src/cli/platform-registry.ts');
  savePlatformConnection({
    accountId: null,
    apiUrl,
    applicationDomain: 'apps.example.test',
    displayName: 'Example',
    installationId: null,
    kind: 'connected',
    proxyUrl: null,
  });
  const { runAccountCommand } = await import('../../src/cli/account-cmd.ts');
  return {
    account: `dev.void.cli:${platformCredentialAccount(apiUrl)}`,
    run: (subcommand: 'logout' | 'token' | 'whoami') =>
      runAccountCommand(state.home, { subcommand }),
  };
}

function output(): string {
  return stripVTControlCharacters(stdout.join(''));
}

beforeEach(async () => {
  state.home = await temporaryDirectory('void-account-home-');
  state.entries = 0;
  state.failure = null;
  state.passwords.clear();
  stdout = [];
  process.env.VOID_PLATFORM_REGISTRY_DIR = join(state.home, 'registry');
  process.env.VOID_API_URL = apiUrl;
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', { value: originalPlatform });
  process.env.PATH = originalPath;
  delete process.env.VOID_API_URL;
  delete process.env.VOID_PLATFORM_REGISTRY_DIR;
  delete process.env.VOID_TOKEN;
  await Promise.all(
    directories.splice(0).map(async (directory) => {
      await rm(directory, { force: true, recursive: true });
    }),
  );
});

describe.skipIf(process.platform === 'win32')('void account token', () => {
  async function fakeXclip(): Promise<string> {
    const bin = await temporaryDirectory('void-fake-xclip-');
    // Like the real xclip, serve the selection from a background child that inherits stdio.
    await writeFile(
      join(bin, 'xclip'),
      [
        '#!/bin/sh',
        'printf "%s" "$*" > "$(dirname "$0")/args"',
        'cat > "$(dirname "$0")/input"',
        '(sleep 3; : > "$(dirname "$0")/background-exited") &',
        '',
      ].join('\n'),
    );
    await chmod(join(bin, 'xclip'), 0o755);
    return bin;
  }

  it('returns while the clipboard owner keeps running in the background', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env.VOID_TOKEN = 'secret-token';
    const bin = await fakeXclip();
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    const { run } = await setup();

    await run('token');

    expect(await pathExists(join(bin, 'background-exited'))).toBe(false);
    expect(await readFile(join(bin, 'args'), 'utf8')).toBe('-selection clipboard');
    expect(await readFile(join(bin, 'input'), 'utf8')).toBe('secret-token');
    expect(output()).toContain('✓ Token copied to clipboard.');
  }, 10_000);

  it('falls back to wl-copy when xclip is unavailable', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env.VOID_TOKEN = 'secret-token';
    const bin = await temporaryDirectory('void-fake-wl-copy-');
    await writeFile(join(bin, 'wl-copy'), '#!/bin/sh\ncat > "$(dirname "$0")/input"\n');
    await chmod(join(bin, 'wl-copy'), 0o755);
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    const { run } = await setup();

    await run('token');

    expect(await readFile(join(bin, 'input'), 'utf8')).toBe('secret-token');
    expect(output()).toContain('✓ Token copied to clipboard.');
  });

  it('gives up on a clipboard tool that never exits', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env.VOID_TOKEN = 'secret-token';
    const bin = await temporaryDirectory('void-stuck-xclip-');
    await writeFile(join(bin, 'xclip'), '#!/bin/sh\nexec sleep 60\n');
    await chmod(join(bin, 'xclip'), 0o755);
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    const { run } = await setup();

    await run('token');

    expect(output()).toContain('Could not copy to clipboard.');
  }, 15_000);

  it('warns when no clipboard tool is installed', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env.VOID_TOKEN = 'secret-token';
    process.env.PATH = await temporaryDirectory('void-empty-path-');
    const { run } = await setup();

    await run('token');

    expect(output()).toContain('Could not copy to clipboard.');
    expect(output()).not.toContain('Token copied');
  });
});

describe('void account logout', () => {
  it('removes the saved token', async () => {
    const { account, run } = await setup();
    state.passwords.set(account, 'saved-token');

    await run('logout');

    expect(state.passwords.has(account)).toBe(false);
    expect(output()).toContain('✓ Logged out.');
  });

  it('says so when no token was saved', async () => {
    const { run } = await setup();

    await run('logout');

    expect(output()).toContain('Not logged in.');
    expect(output()).not.toContain('Logged out.');
  });

  it('fails when the keychain cannot delete the saved token', async () => {
    const { account, run } = await setup();
    state.passwords.set(account, 'saved-token');
    state.failure = 'delete';

    await expect(run('logout')).rejects.toThrow(
      'keychain: The system keychain is locked or unavailable (The user name or passphrase you entered is not correct). Unlock it, or set one up, and try again.',
    );
    expect(state.passwords.get(account)).toBe('saved-token');
    expect(output()).not.toContain('Not logged in.');
  });
});

describe('void account logout without a keychain', () => {
  it('still removes a legacy config token, then reports the keychain error', async () => {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(state.home, '.void'));
    const configPath = join(state.home, '.void', 'config.json');
    await writeFile(
      configPath,
      JSON.stringify({
        tokens: { [apiUrl]: 'legacy-token', 'https://other.example.test': 'other' },
      }),
    );
    const { run } = await setup();
    state.failure = 'unavailable';

    await expect(run('logout')).rejects.toThrow(
      'keychain: The system keychain is locked or unavailable (The user name or passphrase you entered is not correct). Unlock it, or set one up, and try again.',
    );
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({
      tokens: { 'https://other.example.test': 'other' },
    });
    const { getToken } = await import('../../src/cli/auth.ts');
    expect(() => getToken(state.home)).toThrow("so your saved login can't be read");
  });
});

describe('void auth login', () => {
  it('fails without a keychain before contacting the platform or opening a browser', async () => {
    await setup();
    state.failure = 'read';
    const fetcher = vi.spyOn(globalThis, 'fetch');
    const { runAuthRouter } = await import('../../src/cli/auth-router.ts');

    await expect(
      runAuthRouter(state.home, { subcommand: 'login', platform: 'void' }, false),
    ).rejects.toThrow(
      "auth: The system keychain is locked or unavailable, so your saved login can't be read. Unlock or set up a system keychain, or set VOID_TOKEN and VOID_API_URL from a secret manager in headless environments.",
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(browser.execFile).not.toHaveBeenCalled();
  });
});

describe('saved token reads', () => {
  it('fail when the keychain cannot be read, instead of reporting no login', async () => {
    const { run } = await setup();
    state.failure = 'read';

    await expect(run('whoami')).rejects.toThrow(
      "auth: The system keychain is locked or unavailable, so your saved login can't be read. Unlock or set up a system keychain, or set VOID_TOKEN and VOID_API_URL from a secret manager in headless environments.",
    );
  });

  it('never touch the keychain when VOID_TOKEN is set', async () => {
    await setup();
    process.env.VOID_TOKEN = 'ci-token';
    state.failure = 'read';
    const { getAccountCredential, getToken } = await import('../../src/cli/auth.ts');

    expect(getToken(state.home)).toBe('ci-token');
    expect(getAccountCredential()).toEqual({ apiUrl, token: 'ci-token' });
    expect(state.entries).toBe(0);
  });

  it('fall back to a legacy config token when the keychain cannot be read', async () => {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(state.home, '.void'));
    await writeFile(
      join(state.home, '.void', 'config.json'),
      JSON.stringify({ tokens: { [apiUrl]: 'legacy-token' } }),
    );
    const { account } = await setup();
    state.passwords.set(account, 'unreadable-token');
    state.failure = 'read';
    const { getToken } = await import('../../src/cli/auth.ts');

    expect(getToken(state.home)).toBe('legacy-token');
    expect(state.passwords.get(account)).toBe('unreadable-token');
  });
});
