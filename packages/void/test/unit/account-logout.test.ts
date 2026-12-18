import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { parseAccountArgs } from '../helpers/cli-args.ts';

const apiUrl = 'https://api.example.test';
const state = vi.hoisted(() => ({
  home: '',
  passwords: new Map<string, string>(),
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
vi.mock('../../src/cli/output.ts', () => ({
  printSuccess: vi.fn(),
  log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

type PlatformRequest = { method: string; path: string; authorization: string | null };
// The real PlatformClient talks to this fake platform, so the test sees the requests logout sends.
let platformRequests: Array<PlatformRequest>;
let platformResponse: (path: string) => Promise<Response>;
const fetchPlatform = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname === '/.well-known/void-platform') {
    // An unreadable discovery document lets the version check pass.
    return new Response('unavailable', { status: 503 });
  }
  platformRequests.push({
    method: init?.method ?? 'GET',
    path: url.pathname,
    authorization: new Headers(init?.headers).get('authorization'),
  });
  return platformResponse(url.pathname);
});

beforeEach(async () => {
  vi.clearAllMocks();
  platformRequests = [];
  platformResponse = async () => Response.json({ ok: true });
  vi.stubGlobal('fetch', fetchPlatform);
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
  vi.unstubAllGlobals();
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
    platformResponse = async () => {
      expect(await savedToken()).toBe('saved-token');
      return Response.json({ ok: true });
    };
    await logout(true);
    expect(platformRequests).toEqual([
      { method: 'POST', path: '/me/sessions/revoke', authorization: 'Bearer saved-token' },
    ]);
    expect(await savedToken()).toBeNull();
  });

  it('reports successful sign-out everywhere with only an environment token', async () => {
    const { removeToken } = await import('../../src/cli/auth.ts');
    const { printSuccess } = await import('../../src/cli/output.ts');
    removeToken(state.home);
    process.env.VOID_API_URL = apiUrl;
    process.env.VOID_TOKEN = 'ci-token';

    await logout(true);

    expect(platformRequests).toEqual([
      { method: 'POST', path: '/me/sessions/revoke', authorization: 'Bearer ci-token' },
    ]);
    expect(printSuccess).toHaveBeenCalledWith('Signed out everywhere.');
  });

  it('keeps the local token when the platform cannot sign out everywhere', async () => {
    platformResponse = async () => {
      throw new TypeError('offline');
    };
    await expect(logout(true)).rejects.toThrow('offline');
    expect(await savedToken()).toBe('saved-token');
  });

  it('ends the saved session on the platform, then removes the local token', async () => {
    const { log, printSuccess } = await import('../../src/cli/output.ts');
    platformResponse = async () => {
      expect(await savedToken()).toBe('saved-token');
      return Response.json({ ok: true });
    };
    await logout(false);
    expect(platformRequests).toEqual([
      { method: 'POST', path: '/auth/logout', authorization: 'Bearer saved-token' },
    ]);
    expect(await savedToken()).toBeNull();
    expect(log.warn).not.toHaveBeenCalled();
    expect(printSuccess).toHaveBeenCalledWith('Logged out.');
  });

  it.each([
    [
      'an unreachable platform',
      async (): Promise<Response> => {
        throw new TypeError('fetch failed');
      },
    ],
    ['a platform without logout', async () => new Response('Not Found', { status: 404 })],
  ])('still removes the local token from %s and warns', async (_case, response) => {
    const { log, printSuccess } = await import('../../src/cli/output.ts');
    platformResponse = response;
    await logout(false);
    expect(platformRequests).toHaveLength(1);
    expect(await savedToken()).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('the platform may accept it until it expires'),
    );
    expect(printSuccess).toHaveBeenCalledWith('Logged out.');
  });

  it('sends nothing to the platform when there is no saved login', async () => {
    const { removeToken } = await import('../../src/cli/auth.ts');
    const { log } = await import('../../src/cli/output.ts');
    removeToken(state.home);
    await logout(false);
    expect(fetchPlatform).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith('Not logged in.');
  });

  it('removes the local token when VOID_TOKEN is set without VOID_API_URL', async () => {
    // The environment token can't be resolved, but plain logout never needs it. It ends the saved
    // login, never the environment token, which belongs to whoever set it.
    process.env.VOID_TOKEN = 'ci-token';
    await logout(false);
    expect(platformRequests).toEqual([
      { method: 'POST', path: '/auth/logout', authorization: 'Bearer saved-token' },
    ]);
    expect(await savedToken()).toBeNull();
  });
});
