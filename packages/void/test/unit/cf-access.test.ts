import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { cfAccessHeaders } from '../../src/shared/cf-access.ts';
import { platformDiscoveryResponse } from '../helpers/platform-discovery.ts';

const keyring = vi.hoisted(() => ({
  read: vi.fn((): string | null => null),
  write: vi.fn(() => true),
}));
vi.mock('../../src/cli/keyring.ts', () => ({
  readKeyringPassword: keyring.read,
  writeKeyringPassword: keyring.write,
}));

describe('cfAccessHeaders', () => {
  it('returns empty when nothing is set', () => {
    expect(cfAccessHeaders({}, 'https://api.staging.void.cloud')).toEqual({});
  });

  it('prefers service-token pair over CF_ACCESS_TOKEN', () => {
    expect(
      cfAccessHeaders(
        {
          CF_ACCESS_CLIENT_ID: 'id',
          CF_ACCESS_CLIENT_SECRET: 'secret',
          CF_ACCESS_TOKEN: 'jwt',
          VOID_ACCESS_ORIGIN: 'https://api.staging.void.cloud',
        },
        'https://api.staging.void.cloud',
      ),
    ).toEqual({
      'CF-Access-Client-Id': 'id',
      'CF-Access-Client-Secret': 'secret',
    });
  });

  it('falls back to CF_ACCESS_TOKEN when service token is incomplete', () => {
    expect(
      cfAccessHeaders(
        {
          CF_ACCESS_CLIENT_ID: 'id',
          CF_ACCESS_TOKEN: 'jwt',
          VOID_ACCESS_ORIGIN: 'https://proxy.staging.void.cloud',
        },
        'https://proxy.staging.void.cloud',
      ),
    ).toEqual({ 'cf-access-token': 'jwt' });
  });

  it('ignores empty strings', () => {
    expect(
      cfAccessHeaders(
        {
          CF_ACCESS_CLIENT_ID: '',
          CF_ACCESS_CLIENT_SECRET: '',
          CF_ACCESS_TOKEN: '',
        },
        'https://api.staging.void.cloud',
      ),
    ).toEqual({});
  });

  it('ignores non-string values', () => {
    expect(
      cfAccessHeaders(
        {
          CF_ACCESS_CLIENT_ID: 123,
          CF_ACCESS_CLIENT_SECRET: { a: 1 },
          CF_ACCESS_TOKEN: null,
        },
        'https://api.staging.void.cloud',
      ),
    ).toEqual({});
  });

  it('never sends shared Access credentials to a connected third-party origin', () => {
    expect(
      cfAccessHeaders(
        {
          CF_ACCESS_CLIENT_ID: 'staging-id',
          CF_ACCESS_CLIENT_SECRET: 'staging-secret',
          CF_ACCESS_TOKEN: 'staging-jwt',
        },
        'https://platform.example.test',
      ),
    ).toEqual({});
  });

  it('requires explicit exact-origin scoping before sending CI credentials to a self-hosted platform', () => {
    const env = {
      CF_ACCESS_CLIENT_ID: 'ci-id',
      CF_ACCESS_CLIENT_SECRET: 'ci-secret',
      VOID_ACCESS_ORIGIN: 'https://platform.example.com',
    };
    expect(cfAccessHeaders(env, 'https://platform.example.com/projects')).toEqual({
      'CF-Access-Client-Id': 'ci-id',
      'CF-Access-Client-Secret': 'ci-secret',
    });
    for (const target of [
      'https://other.example.com',
      'https://platform.example.com.evil.net',
      'http://platform.example.com',
      'https://user:password@platform.example.com',
      'https://api.staging.void.cloud',
    ]) {
      expect(cfAccessHeaders(env, target)).toEqual({});
    }
  });

  it('supports separate API and proxy credentials without sharing them across origins', () => {
    const env = {
      VOID_ACCESS_CREDENTIALS: JSON.stringify({
        'https://api.example.com': { CF_ACCESS_TOKEN: 'api-token' },
        'https://proxy.example.com': {
          CF_ACCESS_CLIENT_ID: 'proxy-id',
          CF_ACCESS_CLIENT_SECRET: 'proxy-secret',
        },
      }),
    };
    expect(cfAccessHeaders(env, 'https://api.example.com/me')).toEqual({
      'cf-access-token': 'api-token',
    });
    expect(cfAccessHeaders(env, 'https://proxy.example.com/kv')).toEqual({
      'CF-Access-Client-Id': 'proxy-id',
      'CF-Access-Client-Secret': 'proxy-secret',
    });
    expect(cfAccessHeaders(env, 'https://api.example.com:444/me')).toEqual({});
  });

  it('does not fall back to broad credentials when explicit scoping is malformed', () => {
    for (const encoded of [
      'invalid',
      '[]',
      'null',
      JSON.stringify({ 'https://api.staging.void.cloud': 'invalid' }),
    ]) {
      expect(
        cfAccessHeaders(
          { CF_ACCESS_TOKEN: 'shared-secret', VOID_ACCESS_CREDENTIALS: encoded },
          'https://api.staging.void.cloud',
        ),
      ).toEqual({});
    }
  });
});

const spawnSyncMock =
  vi.fn<
    (
      command: string,
      args: Array<string>,
      options: import('node:child_process').SpawnSyncOptionsWithStringEncoding,
    ) => { status: number | null; stdout: string; signal?: NodeJS.Signals; error?: Error }
  >();
vi.mock('node:child_process', () => ({
  spawnSync: (...args: Parameters<typeof spawnSyncMock>) => spawnSyncMock(...args),
}));

describe('origin-scoped self-hosted Access login', () => {
  const jwt = (expiry: number) =>
    `e30.${Buffer.from(JSON.stringify({ exp: expiry })).toString('base64url')}.signature`;
  beforeEach(() => {
    vi.resetModules();
    spawnSyncMock.mockReset();
    keyring.read.mockReset().mockReturnValue(null);
    keyring.write.mockReset().mockReturnValue(true);
    for (const name of [
      'CF_ACCESS_CLIENT_ID',
      'CF_ACCESS_CLIENT_SECRET',
      'CF_ACCESS_TOKEN',
      'VOID_ACCESS_CREDENTIALS',
      'VOID_ACCESS_ORIGIN',
    ]) {
      vi.stubEnv(name, '');
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  /** Run `run` with each standard stream a terminal or not, as `terminals` says. */
  async function withTerminals(
    terminals: Record<'stdin' | 'stdout' | 'stderr', boolean>,
    run: () => Promise<void>,
  ): Promise<void> {
    const names = ['stdin', 'stdout', 'stderr'] as const;
    const before = names.map((name) => process[name].isTTY);
    for (const name of names) {
      Object.defineProperty(process[name], 'isTTY', { configurable: true, value: terminals[name] });
    }
    try {
      await run();
    } finally {
      names.forEach((name, index) => {
        Object.defineProperty(process[name], 'isTTY', { configurable: true, value: before[index] });
      });
    }
  }

  it('loads a keychain token only for its selected origin', async () => {
    const token = jwt(Math.floor(Date.now() / 1000) + 600);
    keyring.read.mockReturnValue(token);
    const { ensurePlatformAccessToken } = await import('../../src/cli/cf-access.ts');
    ensurePlatformAccessToken('https://api.example.com');
    expect(cfAccessHeaders(process.env, 'https://api.example.com')).toEqual({
      'cf-access-token': token,
    });
    expect(cfAccessHeaders(process.env, 'https://other.example.com')).toEqual({});
    expect(process.env.CF_ACCESS_TOKEN).toBe('');
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('reuses a valid cached human token when Access is known to be required', async () => {
    const token = jwt(Math.floor(Date.now() / 1000) + 600);
    keyring.read.mockReturnValue(token);
    await withTerminals({ stdin: false, stdout: false, stderr: false }, async () => {
      const { ensurePlatformAccessToken } = await import('../../src/cli/cf-access.ts');
      ensurePlatformAccessToken('https://api.example.com', true);
    });
    expect(cfAccessHeaders(process.env, 'https://api.example.com')).toEqual({
      'cf-access-token': token,
    });
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('acquires a separate proxy token for development and never reuses the API audience', async () => {
    const apiToken = jwt(Math.floor(Date.now() / 1000) + 600);
    const proxyToken = jwt(Math.floor(Date.now() / 1000) + 900);
    process.env.VOID_ACCESS_CREDENTIALS = JSON.stringify({
      'https://api.example.com': { CF_ACCESS_TOKEN: apiToken },
    });
    spawnSyncMock.mockReturnValue({ status: 0, stdout: proxyToken });
    const { ensurePlatformProxyAccess } = await import('../../src/cli/cf-access.ts');
    ensurePlatformProxyAccess('https://api.example.com', 'https://proxy.example.com');
    expect(spawnSyncMock.mock.calls[0]?.[1]).toEqual([
      'access',
      'token',
      '-app=https://proxy.example.com',
    ]);
    expect(cfAccessHeaders(process.env, 'https://proxy.example.com')).toEqual({
      'cf-access-token': proxyToken,
    });
    expect(cfAccessHeaders(process.env, 'https://api.example.com')).toEqual({
      'cf-access-token': apiToken,
    });
  });
  it('does not probe Access for ordinary unprotected development', async () => {
    const { ensurePlatformProxyAccess } = await import('../../src/cli/cf-access.ts');
    ensurePlatformProxyAccess('https://api.example.com', 'https://proxy.example.com');
    expect(spawnSyncMock).not.toHaveBeenCalled();
    expect(process.env.VOID_ACCESS_CREDENTIALS).toBe('');
  });
  it('refreshes an expired cached token without storing it in a project file', async () => {
    const token = jwt(Math.floor(Date.now() / 1000) + 600);
    keyring.read.mockReturnValue(jwt(1));
    spawnSyncMock.mockReturnValue({ status: 0, stdout: token });
    const { ensurePlatformAccessToken } = await import('../../src/cli/cf-access.ts');
    ensurePlatformAccessToken('https://api.example.com');
    expect(spawnSyncMock.mock.calls[0]?.[1]).toEqual([
      'access',
      'token',
      '-app=https://api.example.com',
    ]);
    expect(keyring.write).toHaveBeenCalledWith('dev.void.cli.access', expect.any(String), token);
    expect(cfAccessHeaders(process.env, 'https://api.example.com')).toEqual({
      'cf-access-token': token,
    });
  });

  it('forces interactive renewal after Access rejects an otherwise unexpired cached token', async () => {
    const rejected = jwt(Math.floor(Date.now() / 1000) + 600);
    const fresh = jwt(Math.floor(Date.now() / 1000) + 900);
    keyring.read.mockReturnValue(rejected);
    // `cloudflared` has the rejected token in its cache until the sign-in.
    let cached = rejected;
    spawnSyncMock.mockImplementation((_command, args: Array<string>) => {
      if (args[1] === 'login') {
        cached = fresh;
        return { status: 0, stdout: '' };
      }
      return { status: 0, stdout: cached };
    });
    const answer = new Response('ok');
    // With stdout piped, the sign-in writes to stderr.
    await withTerminals({ stdin: true, stdout: false, stderr: true }, async () => {
      const { retryWithAccessSignIn } = await import('../../src/cli/cf-access.ts');
      expect(
        await retryWithAccessSignIn('https://api.example.com', rejected, async () => answer),
      ).toBe(answer);
    });
    expect(spawnSyncMock.mock.calls.map((call) => call[1])).toEqual([
      ['access', 'token', '-app=https://api.example.com'],
      ['access', 'login', '--quiet', 'https://api.example.com'],
      ['access', 'token', '-app=https://api.example.com'],
    ]);
    expect(spawnSyncMock.mock.calls[1]?.[2]).toMatchObject({ stdio: ['inherit', 2, 'inherit'] });
    expect(cfAccessHeaders(process.env, 'https://api.example.com')).toEqual({
      'cf-access-token': fresh,
    });
    expect(keyring.write).toHaveBeenCalledWith('dev.void.cli.access', expect.any(String), fresh);
  });

  it('signs in on stdout, or on stderr while stdout is redirected', async () => {
    const fresh = jwt(Math.floor(Date.now() / 1000) + 900);
    const cases: Array<{
      terminals: Record<'stdin' | 'stdout' | 'stderr', boolean>;
      output: 1 | 2 | undefined;
    }> = [
      // An interactive command with its messages in a file (`void db execute ... 2>log`).
      { terminals: { stdin: true, stdout: true, stderr: false }, output: 1 },
      { terminals: { stdin: true, stdout: true, stderr: true }, output: 1 },
      { terminals: { stdin: true, stdout: false, stderr: true }, output: 2 },
      {
        terminals: { stdin: false, stdout: true, stderr: true },
        output: undefined,
      },
      {
        terminals: { stdin: true, stdout: false, stderr: false },
        output: undefined,
      },
    ];
    for (const { terminals, output } of cases) {
      const rejected = jwt(Math.floor(Date.now() / 1000) + 600);
      keyring.read.mockReturnValue(rejected);
      vi.stubEnv('VOID_ACCESS_CREDENTIALS', '');
      let cached = rejected;
      spawnSyncMock.mockReset().mockImplementation((_command, args: Array<string>) => {
        if (args[1] === 'login') {
          cached = fresh;
          return { status: 0, stdout: '' };
        }
        return { status: 0, stdout: cached };
      });
      vi.resetModules();
      await withTerminals(terminals, async () => {
        const { retryWithAccessSignIn } = await import('../../src/cli/cf-access.ts');
        const renew = retryWithAccessSignIn(
          'https://api.example.com',
          rejected,
          async () => new Response('ok'),
        );
        if (output === undefined) {
          await expect(renew).rejects.toThrow('Run this command in a terminal to sign in');
        } else {
          await renew;
        }
      });
      const login = spawnSyncMock.mock.calls.find(([, args]) => args[1] === 'login');
      if (output === undefined) {
        expect(login).toBeUndefined();
      } else {
        expect(login?.[2]).toMatchObject({
          stdio: ['inherit', output, 'inherit'],
        });
      }
    }

    // Nor does an expired credential start a sign-in without a terminal to write to.
    keyring.read.mockReturnValue(jwt(1));
    spawnSyncMock.mockReset().mockReturnValue({ status: 0, stdout: '' });
    await withTerminals({ stdin: true, stdout: false, stderr: false }, async () => {
      vi.resetModules();
      const { ensurePlatformAccessToken } = await import('../../src/cli/cf-access.ts');
      expect(() => ensurePlatformAccessToken('https://api.example.com')).toThrow(
        'Cloudflare Access requires a sign-in for',
      );
    });
    expect(spawnSyncMock.mock.calls.map((call) => call[1])).toEqual([
      ['access', 'token', '-app=https://api.example.com'],
    ]);
  });

  it('opens the browser once for a platform request when Access rejects the cached sign-in', async () => {
    const [cached, fresh] = [600, 900].map((seconds) =>
      jwt(Math.floor(Date.now() / 1000) + seconds),
    );
    let printed = cached;
    spawnSyncMock.mockImplementation((_command, args: Array<string>) => {
      if (args[1] === 'login') {
        printed = fresh;
      }
      return { status: 0, stdout: printed };
    });
    const request = vi.fn<typeof fetch>(async (_url, init) =>
      new Headers(init?.headers).get('cf-access-token') === fresh
        ? Response.json([])
        : new Response(null, {
            status: 302,
            headers: { Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x' },
          }),
    );
    vi.stubGlobal('fetch', request);
    try {
      await withTerminals({ stdin: true, stdout: true, stderr: true }, async () => {
        const { PlatformClient } = await import('../../src/cli/client.ts');
        const client = new PlatformClient('token', {
          apiUrl: 'https://api.example.com',
          checkPlatformVersion: false,
        });
        expect(await client.listProjects()).toEqual([]);
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(
      request.mock.calls.map(([, init]) => new Headers(init?.headers).get('cf-access-token')),
    ).toEqual([null, cached, fresh]);
    expect(spawnSyncMock.mock.calls.filter(([, args]) => args[1] === 'login')).toHaveLength(1);
  });

  describe('one browser sign-in for each origin in a command', () => {
    const challenge = () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x' },
      });
    /** `void project list`, with the version check before the request. */
    async function listProjects(request: typeof fetch, apiUrl = 'https://api.example.com') {
      vi.stubGlobal('fetch', vi.fn(request));
      try {
        await withTerminals({ stdin: true, stdout: true, stderr: true }, async () => {
          const { PlatformClient } = await import('../../src/cli/client.ts');
          await new PlatformClient('token', { apiUrl }).listProjects();
        });
      } finally {
        vi.unstubAllGlobals();
      }
    }
    const logins = () => spawnSyncMock.mock.calls.filter(([, args]) => args[1] === 'login').length;

    it('does not sign in again when Access rejects the cached and the new sign-in', async () => {
      const [cached, fresh] = [600, 900].map((seconds) =>
        jwt(Math.floor(Date.now() / 1000) + seconds),
      );
      let printed = cached;
      spawnSyncMock.mockImplementation((_command, args: Array<string>) => {
        printed = args[1] === 'login' ? fresh : printed;
        return { status: 0, stdout: printed };
      });

      await expect(listProjects(async () => challenge())).rejects.toThrow(
        'Cloudflare Access rejected the new sign-in for https://api.example.com.',
      );

      expect(logins()).toBe(1);
    });

    it('does not sign in again when Access accepts the new sign-in for discovery only', async () => {
      const fresh = jwt(Math.floor(Date.now() / 1000) + 900);
      let printed = '';
      spawnSyncMock.mockImplementation((_command, args: Array<string>) => {
        printed = args[1] === 'login' ? fresh : printed;
        return { status: 0, stdout: printed };
      });

      await expect(
        listProjects(async (url, init) =>
          String(url).includes('/.well-known/') &&
          new Headers(init?.headers).get('cf-access-token') === fresh
            ? platformDiscoveryResponse(String(url))
            : challenge(),
        ),
      ).rejects.toThrow('Cloudflare Access rejected the new sign-in');

      expect(logins()).toBe(1);
    });

    it('does not sign in again when the first sign-in did not finish', async () => {
      spawnSyncMock.mockReturnValue({ status: 1, stdout: '' });

      await expect(listProjects(async () => challenge())).rejects.toThrow(
        'The Cloudflare Access sign-in for https://api.example.com failed. Run this command again to sign in, or set VOID_ACCESS_CREDENTIALS',
      );

      expect(logins()).toBe(1);
    });

    it('says to install cloudflared when it is missing', async () => {
      spawnSyncMock.mockReturnValue({
        status: null,
        stdout: '',
        error: Object.assign(new Error('spawnSync cloudflared ENOENT'), { code: 'ENOENT' }),
      });

      await expect(listProjects(async () => challenge())).rejects.toThrow(
        'Cloudflare Access requires a sign-in for https://api.example.com. Install cloudflared and run this command in a terminal, or set VOID_ACCESS_CREDENTIALS',
      );

      expect(logins()).toBe(0);
    });

    it('stops the command when Ctrl+C ends the sign-in of the version check', async () => {
      spawnSyncMock.mockImplementation((_command, args: Array<string>) =>
        args[1] === 'login'
          ? { status: 1, stdout: '', signal: 'SIGINT' }
          : { status: 1, stdout: '' },
      );

      await expect(listProjects(async () => challenge())).rejects.toThrow('platform: Cancelled.');

      expect(logins()).toBe(1);
      expect(spawnSyncMock).toHaveBeenCalledTimes(2);
    });

    it('signs in again when the new sign-in expired during a long command', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        let printed = '';
        spawnSyncMock.mockImplementation((_command, args: Array<string>) => {
          if (args[1] === 'login') {
            printed = jwt(Math.floor(Date.now() / 1000) + 900);
          }
          return { status: 0, stdout: printed };
        });
        await withTerminals({ stdin: true, stdout: true, stderr: true }, async () => {
          const { ensurePlatformAccessToken } = await import('../../src/cli/cf-access.ts');
          ensurePlatformAccessToken('https://api.example.com', true);
          ensurePlatformAccessToken('https://api.example.com', true);
          expect(logins()).toBe(1);
          vi.setSystemTime(Date.now() + 900_000);
          ensurePlatformAccessToken('https://api.example.com', true);
        });
        expect(logins()).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('explains that Access needs HTTPS instead of signing in to an HTTP address', async () => {
      const { requestPlatformDiscovery } = await import('../../src/cli/platform-discovery.ts');
      const request = vi.fn(async () => challenge());
      spawnSyncMock.mockReturnValue({ status: 1, stdout: '' });

      await withTerminals({ stdin: true, stdout: true, stderr: true }, async () => {
        await expect(requestPlatformDiscovery('http://localhost:8787', request)).rejects.toThrow(
          'platform: Cloudflare Access protects http://localhost:8787, and its sign-in needs HTTPS. Use the https:// address.',
        );
      });

      expect(spawnSyncMock).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledOnce();
    });
  });

  it('does not treat arbitrary redirects as company authentication challenges', async () => {
    const { isCloudflareAccessChallenge } = await import('../../src/cli/cf-access.ts');
    expect(
      isCloudflareAccessChallenge(
        new Response(null, {
          status: 302,
          headers: {
            Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/api.example.com',
          },
        }),
      ),
    ).toBe(true);
    for (const location of [
      'https://team.cloudflareaccess.com.attacker.example/cdn-cgi/access/login',
      'https://attacker.example/login',
      'http://team.cloudflareaccess.com/cdn-cgi/access/login',
    ]) {
      expect(
        isCloudflareAccessChallenge(
          new Response(null, { status: 302, headers: { Location: location } }),
        ),
      ).toBe(false);
    }
  });

  it('retries only discovery at the original origin after acquiring its Access token', async () => {
    const token = jwt(Math.floor(Date.now() / 1000) + 600);
    spawnSyncMock.mockReturnValue({ status: 0, stdout: token });
    const discovery = {
      schemaVersion: 1,
      apiUrl: 'https://api.example.com',
      proxyUrl: 'https://proxy.example.com',
      applicationDomain: 'apps.example.com',
      displayName: 'Company',
      installationId: 'company',
      platformVersion: '0.20.0',
      authenticationProviders: ['github'],
      capabilities: {
        ai: true,
        email: false,
        customDomains: false,
        githubActions: false,
        githubOAuth: true,
        googleOAuth: false,
        managedBuilds: false,
        sandbox: false,
      },
    };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/api.example.com',
          },
        }),
      )
      .mockResolvedValueOnce(Response.json(discovery));
    const { discoverPlatform } = await import('../../src/cli/platform-cmd.ts');
    expect(await discoverPlatform('https://api.example.com', request)).toMatchObject({
      apiUrl: discovery.apiUrl,
    });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'https://api.example.com/.well-known/void-platform',
      'https://api.example.com/.well-known/void-platform',
    ]);
    const [firstRequest, secondRequest] = request.mock.calls;
    expect(new Headers(firstRequest?.[1]?.headers).has('cf-access-token')).toBe(false);
    expect(new Headers(secondRequest?.[1]?.headers).get('cf-access-token')).toBe(token);
    expect(request.mock.calls.every(([, options]) => options?.redirect === 'manual')).toBe(true);
  });
});

describe('ensurePlatformAccessToken defaults', () => {
  it.each([
    'https://api.void.cloud',
    'https://api.staging.void.cloud',
    'https://proxy.staging.void.cloud',
  ])('does not implicitly authenticate a former hosted origin: %s', async (origin) => {
    vi.resetModules();
    spawnSyncMock.mockReset();
    keyring.read.mockReset().mockReturnValue(null);
    vi.stubEnv('CF_ACCESS_TOKEN', 'unscoped-token');
    vi.stubEnv('VOID_ACCESS_ORIGIN', '');
    vi.stubEnv('VOID_ACCESS_CREDENTIALS', '');
    const { ensurePlatformAccessToken } = await import('../../src/cli/cf-access.ts');
    ensurePlatformAccessToken(origin);
    expect(spawnSyncMock).not.toHaveBeenCalled();
    expect(cfAccessHeaders(process.env, origin)).toEqual({});
    vi.unstubAllEnvs();
  });
});
