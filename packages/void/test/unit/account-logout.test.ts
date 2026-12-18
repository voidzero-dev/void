import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { parseAccountArgs } from '../../src/cli/account-args.ts';

const apiUrl = 'https://api.example.test';
const state = vi.hoisted(() => ({
  home: '',
  passwords: new Map<string, string>(),
  signOutEverywhere: vi.fn(async () => {}),
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    readonly account: string;
    constructor(service: string, account: string) {
      this.account = `${service}:${account}`;
    }
    deletePassword() {
      return state.passwords.delete(this.account);
    }
    getPassword() {
      return state.passwords.get(this.account) ?? null;
    }
    setPassword(password: string) {
      state.passwords.set(this.account, password);
    }
  },
}));
vi.mock('../../src/cli/client.ts', () => ({
  PlatformClient: class {
    signOutEverywhere = state.signOutEverywhere;
  },
}));
vi.mock('../../src/cli/output.ts', () => ({
  printSuccess: vi.fn(),
  log: { info: vi.fn(), error: vi.fn() },
}));

beforeEach(async () => {
  vi.clearAllMocks();
  state.home = await mkdtemp(join(tmpdir(), 'void-account-logout-'));
  state.passwords.clear();
  delete process.env.VOID_API_URL;
  delete process.env.VOID_TOKEN;
  process.env.VOID_PLATFORM_REGISTRY_DIR = join(state.home, 'registry');
  vi.resetModules();
  const { savePlatformConnection } = await import('../../src/cli/platform-registry.ts');
  savePlatformConnection({
    accountId: null,
    apiUrl,
    applicationDomain: 'apps.example.test',
    displayName: 'Example',
    installationId: null,
    kind: 'connected',
    proxyUrl: 'https://proxy.example.test',
  });
  const { savePlatformToken } = await import('../../src/cli/auth.ts');
  savePlatformToken('saved-token', apiUrl);
});

afterEach(async () => {
  delete process.env.VOID_PLATFORM_REGISTRY_DIR;
  delete process.env.VOID_API_URL;
  delete process.env.VOID_TOKEN;
  await rm(state.home, { force: true, recursive: true });
});

async function logout(everywhere: boolean) {
  const { runAccountCommand } = await import('../../src/cli/account-cmd.ts');
  await runAccountCommand(state.home, { subcommand: 'logout', everywhere });
}

async function savedToken() {
  const { readPlatformToken } = await import('../../src/cli/auth.ts');
  return readPlatformToken(apiUrl);
}

describe('void account logout', () => {
  it('parses --everywhere and rejects other arguments', () => {
    expect(parseAccountArgs(['logout'])).toEqual({ subcommand: 'logout', everywhere: false });
    expect(parseAccountArgs(['logout', '--everywhere'])).toEqual({
      subcommand: 'logout',
      everywhere: true,
    });
    expect(() => parseAccountArgs(['logout', '--all'])).toThrow("Unknown option '--all'");
  });

  it('ends every session on the platform before removing the local token', async () => {
    state.signOutEverywhere.mockImplementationOnce(async () => {
      expect(await savedToken()).toBe('saved-token');
    });
    await logout(true);
    expect(state.signOutEverywhere).toHaveBeenCalledOnce();
    expect(await savedToken()).toBeNull();
  });

  it('reports successful sign-out everywhere with only an environment token', async () => {
    const { removeToken } = await import('../../src/cli/auth.ts');
    const { printSuccess } = await import('../../src/cli/output.ts');
    removeToken(state.home);
    process.env.VOID_API_URL = apiUrl;
    process.env.VOID_TOKEN = 'ci-token';

    await logout(true);

    expect(state.signOutEverywhere).toHaveBeenCalledOnce();
    expect(printSuccess).toHaveBeenCalledWith('Signed out everywhere.');
  });

  it('keeps the local token when the platform cannot sign out everywhere', async () => {
    state.signOutEverywhere.mockRejectedValueOnce(new Error('offline'));
    await expect(logout(true)).rejects.toThrow('offline');
    expect(await savedToken()).toBe('saved-token');
  });

  it('only removes the local token without --everywhere', async () => {
    await logout(false);
    expect(state.signOutEverywhere).not.toHaveBeenCalled();
    expect(await savedToken()).toBeNull();
  });

  it('removes the local token when VOID_TOKEN is set without VOID_API_URL', async () => {
    // The environment token can't be resolved, but plain logout never needs it.
    process.env.VOID_TOKEN = 'ci-token';
    await logout(false);
    expect(await savedToken()).toBeNull();
  });
});
