import { assert, afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { PlatformCloudflareSession } from '../../src/cli/platform-auth.ts';
import {
  assertPlatformOperatorCredentialCanApplyPlan,
  resolvePlatformCloudflareCredential,
  resolvePlatformCloudflareCredentialWithInput,
  platformOperatorNeedsManagementToken,
  verifyPlatformManagementAccess,
  verifyPlatformCloudflareCredential,
} from '../../src/cli/platform-auth.ts';
import {
  PlatformCloudflareApiError,
  PlatformCloudflareClient,
} from '../../src/cli/platform-cloudflare.ts';

const expectedRejection = (): never => {
  throw new Error('expected a rejection');
};

/** A browser session whose reads return `tokens` in turn, recording what it was asked to do. */
function fakeSession(...tokens: Array<string | null | Promise<string | null>>) {
  const calls: Array<string> = [];
  const session: PlatformCloudflareSession = {
    readOAuthToken: vi.fn(async () => {
      calls.push('read');
      return await (tokens.shift() ?? null);
    }),
    login: vi.fn(async () => {
      calls.push('login');
    }),
  };
  return { session, calls };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

afterEach(() => {
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CF_API_TOKEN;
  vi.restoreAllMocks();
});

describe('platform Cloudflare authentication', () => {
  it('verifies the selected account, Workers and installed R2 buckets using only reads', async () => {
    const paths: Array<string> = [];
    const client = new PlatformCloudflareClient('token', {
      fetcher: async (url, init) => {
        expect(init?.method ?? 'GET').toBe('GET');
        const path = new URL(String(url)).pathname;
        paths.push(path);
        const result = path.endsWith('/accounts')
          ? [{ id: 'account', name: 'Account' }]
          : path.endsWith('/workers/scripts')
            ? []
            : { name: 'assets' };
        return Response.json({ success: true, result });
      },
    });
    await verifyPlatformCloudflareCredential(client, {
      account: { id: 'account', name: 'Account' },
      source: 'saved',
      r2Buckets: ['assets'],
    });
    expect(paths).toEqual([
      '/client/v4/accounts',
      '/client/v4/accounts/account/workers/scripts',
      '/client/v4/accounts/account/r2/buckets/assets',
    ]);
  });

  it('rejects credentials scoped to another account before reading its resources', async () => {
    const client = {
      listAccounts: async () => [{ id: 'other', name: 'Other' }],
      listWorkerNames: vi.fn(),
      request: vi.fn(),
    };
    await expect(
      verifyPlatformCloudflareCredential(client as never, {
        account: { id: 'account', name: 'Account' },
        source: 'environment',
        r2Buckets: [],
      }),
    ).rejects.toThrow('cannot access Cloudflare account "Account" (account)');
    expect(client.listWorkerNames).not.toHaveBeenCalled();
    expect(client.request).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 503])(
    'reports an R2 credential check failure with HTTP %s without echoing provider secrets',
    async (status) => {
      const client = new PlatformCloudflareClient('token', {
        fetcher: async (url) => {
          const path = new URL(String(url)).pathname;
          return path.includes('/r2/')
            ? Response.json({ success: false, errors: [{ message: 'secret-token' }] }, { status })
            : Response.json({
                success: true,
                result: path.endsWith('/accounts') ? [{ id: 'account', name: 'Account' }] : [],
              });
        },
      });
      const error = await verifyPlatformCloudflareCredential(client, {
        account: { id: 'account', name: 'Account' },
        source: 'saved',
        r2Buckets: ['assets'],
      }).catch((error: unknown) => error);
      assert.instanceOf(error, Error);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(error.message).toContain('management token saved on this machine');
      expect(error.message).not.toContain('secret-token');
      expect(error.message).toContain(
        status === 401 || status === 403 ? 'Workers R2 Storage → Edit' : 'Retry',
      );
    },
  );

  it('lists every denied permission in one error that names the credential', async () => {
    const paths: Array<string> = [];
    const client = new PlatformCloudflareClient('token', {
      fetcher: async (url) => {
        const path = new URL(String(url)).pathname;
        paths.push(path);
        if (path.endsWith('/accounts')) {
          return Response.json({ success: true, result: [{ id: 'account', name: 'Account' }] });
        }
        return Response.json(
          { success: false, errors: [{ message: 'Authentication error' }] },
          { status: 403 },
        );
      },
    });
    const error = await verifyPlatformCloudflareCredential(client, {
      account: { id: 'account', name: 'Account' },
      source: 'environment',
      environmentVariable: 'CF_API_TOKEN',
      r2Buckets: ['assets', 'cache'],
    }).then(expectedRejection, (error: unknown) => error);
    expect(paths).toEqual([
      '/client/v4/accounts',
      '/client/v4/accounts/account/workers/scripts',
      '/client/v4/accounts/account/r2/buckets/assets',
      '/client/v4/accounts/account/r2/buckets/cache',
    ]);
    assert.instanceOf(error, Error);
    expect(error.message).toBe(
      [
        'platform: Cloudflare denied the management token from CF_API_TOKEN:',
        '- Account → Workers → Admin (HTTP 403; Cloudflare Workers access)',
        '- Account → Workers R2 Storage → Edit (HTTP 403; R2 bucket "assets")',
        '- Account → Workers R2 Storage → Edit (HTTP 403; R2 bucket "cache")',
        'HTTP 403 means the token works but is missing the permissions listed above, or is not scoped to this account or zone. Add them to the token in the Cloudflare dashboard (the token value stays the same), or set CF_API_TOKEN to a management token that has them, then retry.',
      ].join('\n'),
    );
    // Callers read the status and path of the first denied request.
    expect(error.cause).toBeInstanceOf(PlatformCloudflareApiError);
    expect((error.cause as PlatformCloudflareApiError).status).toBe(403);
  });

  it('keeps a denial seen before a later check fails for another reason', async () => {
    const client = new PlatformCloudflareClient('token', {
      fetcher: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/accounts')) {
          return Response.json({ success: true, result: [{ id: 'account', name: 'Account' }] });
        }
        return path.includes('/r2/')
          ? Response.json({ success: false, errors: [{ message: 'Slow down' }] }, { status: 429 })
          : Response.json(
              { success: false, errors: [{ message: 'Authentication error' }] },
              { status: 403 },
            );
      },
    });
    const error = await verifyPlatformCloudflareCredential(client, {
      account: { id: 'account', name: 'Account' },
      source: 'saved',
      r2Buckets: ['assets'],
    }).then(expectedRejection, (error: unknown) => error);
    assert.instanceOf(error, Error);
    expect(error.message).toBe(
      [
        'platform: Cloudflare denied the management token saved on this machine:',
        '- Account → Workers → Admin (HTTP 403; Cloudflare Workers access)',
        'HTTP 403 means the token works but is missing Account → Workers → Admin, or is not scoped to this account or zone. Add it to the token in the Cloudflare dashboard (the token value stays the same), or set CLOUDFLARE_API_TOKEN to a management token that has it, then retry.',
      ].join('\n'),
    );
    expect(error.cause).toBeInstanceOf(PlatformCloudflareApiError);
    expect((error.cause as PlatformCloudflareApiError).status).toBe(403);
  });

  it('keeps checking after the account list is denied, and says a 401 token is not valid', async () => {
    const client = {
      listAccounts: async () => {
        throw new PlatformCloudflareApiError('Authentication error', 401);
      },
      listWorkerNames: vi.fn(async () => {
        throw new PlatformCloudflareApiError('Authentication error', 401);
      }),
      request: vi.fn(),
    };
    const error = await verifyPlatformCloudflareCredential(client as never, {
      account: { id: 'account', name: 'Account' },
      source: 'saved',
      r2Buckets: [],
    }).then(expectedRejection, (error: unknown) => error);
    expect(client.listWorkerNames).toHaveBeenCalledOnce();
    assert.instanceOf(error, Error);
    expect(error.message).toContain('Cloudflare denied the management token saved on this machine');
    expect(error.message).toContain('- Account → Account Settings → Read (HTTP 401');
    expect(error.message).toContain('- Account → Workers → Admin (HTTP 401');
    expect(error.message).toContain(
      'HTTP 401 means Cloudflare did not accept the token: it is not valid, has expired, or was replaced. Set CLOUDFLARE_API_TOKEN to a valid management token, then retry.',
    );
    expect(error.message).not.toContain('HTTP 403 means');
  });

  it.each([false, true])(
    'only permits a missing bucket when repairing (repair: %s)',
    async (repair) => {
      const client = new PlatformCloudflareClient('token', {
        fetcher: async (url) => {
          const path = new URL(String(url)).pathname;
          return path.includes('/r2/')
            ? Response.json({ success: false }, { status: 404 })
            : Response.json({
                success: true,
                result: path.endsWith('/accounts') ? [{ id: 'account', name: 'Account' }] : [],
              });
        },
      });
      const promise = verifyPlatformCloudflareCredential(client, {
        account: { id: 'account', name: 'Account' },
        source: 'saved',
        r2Buckets: ['assets'],
        allowMissingR2Buckets: repair,
      });
      if (repair) {
        await expect(promise).resolves.toBeUndefined();
      } else {
        await expect(promise).rejects.toThrow('R2 bucket "assets" is unavailable (HTTP 404)');
      }
    },
  );

  it('requires a management token for Access even without DNS writes', () => {
    const credential = { source: 'oauth' as const, token: 'browser' };
    const plan = { actions: [] };
    expect(platformOperatorNeedsManagementToken(credential, plan)).toBe(false);
    expect(
      platformOperatorNeedsManagementToken(credential, plan, { protection: true, readOnly: false }),
    ).toBe(true);
    expect(() =>
      assertPlatformOperatorCredentialCanApplyPlan(credential, plan, {
        protection: true,
        readOnly: false,
      }),
    ).toThrow('Access: Service Tokens → Edit');
    expect(
      platformOperatorNeedsManagementToken({ source: 'environment', token: 'manager' }, plan, {
        protection: true,
        readOnly: false,
      }),
    ).toBe(false);
  });
  it.each([false, true])(
    'checks Access permissions using only reads, with protection: %s',
    async (protection) => {
      const request = vi.fn(async (_path: string) => ({}));
      await verifyPlatformManagementAccess({ request } as never, 'account', {
        protection,
        readOnly: false,
      });
      expect(request.mock.calls.map(([path]) => path)).toEqual([
        '/accounts/account/access/organizations',
        '/accounts/account/access/identity_providers?per_page=1',
        '/accounts/account/access/groups?per_page=1',
        '/accounts/account/access/policies?per_page=1',
        '/accounts/account/access/apps?per_page=1',
        ...(protection ? ['/accounts/account/access/service_tokens?per_page=1'] : []),
      ]);
      expect(request.mock.calls.every((call) => call.length === 1)).toBe(true);
    },
  );
  const action = (kind: 'dns-record' | 'zone', action: 'adopt' | 'create' | 'reuse') => ({
    action,
    id: action === 'create' ? null : `${kind}-id`,
    key: kind,
    kind,
    name: 'example.com',
    reason: 'test',
  });

  it('requires an API token before browser OAuth applies zone or DNS writes', () => {
    expect(() =>
      assertPlatformOperatorCredentialCanApplyPlan(
        { source: 'oauth', token: 'browser-token' },
        { actions: [action('zone', 'create'), action('dns-record', 'create')] },
      ),
    ).toThrow('Account → Zone → Edit and Zone → DNS → Edit');
    expect(() =>
      assertPlatformOperatorCredentialCanApplyPlan(
        { source: 'oauth', token: 'browser-token' },
        { actions: [action('zone', 'reuse'), action('dns-record', 'reuse')] },
      ),
    ).not.toThrow();
    expect(() =>
      assertPlatformOperatorCredentialCanApplyPlan(
        { source: 'environment', token: 'scoped-token' },
        { actions: [action('zone', 'create'), action('dns-record', 'create')] },
      ),
    ).not.toThrow();
  });

  it('does not require an API token for a DNS record the install only adopts', () => {
    const oauth = { source: 'oauth' as const, token: 'browser-token' };

    const adopt = { actions: [action('zone', 'reuse'), action('dns-record', 'adopt')] };
    expect(platformOperatorNeedsManagementToken(oauth, adopt)).toBe(false);
    expect(() => assertPlatformOperatorCredentialCanApplyPlan(oauth, adopt)).not.toThrow();
    const create = { actions: [action('zone', 'reuse'), action('dns-record', 'create')] };
    expect(platformOperatorNeedsManagementToken(oauth, create)).toBe(true);
    expect(() => assertPlatformOperatorCredentialCanApplyPlan(oauth, create)).toThrow(
      'Zone → DNS → Edit',
    );
    const reuse = { actions: [action('zone', 'reuse'), action('dns-record', 'reuse')] };
    expect(platformOperatorNeedsManagementToken(oauth, reuse)).toBe(false);
    const zone = { actions: [action('zone', 'create'), action('dns-record', 'adopt')] };
    expect(platformOperatorNeedsManagementToken(oauth, zone)).toBe(true);
    expect(() => assertPlatformOperatorCredentialCanApplyPlan(oauth, zone)).toThrow(
      'Account → Zone → Edit',
    );
  });

  it.each([false, true])(
    'uses saved management authority before browser login (interactive: %s)',
    async (interactive) => {
      const { session, calls } = fakeSession();
      const credential = await resolvePlatformCloudflareCredential({
        interactive,
        session,
        savedManagementToken: ' saved-manager ',
      });
      expect(credential).toEqual({ source: 'saved', token: 'saved-manager' });
      expect(calls).toEqual([]);
      expect(() =>
        assertPlatformOperatorCredentialCanApplyPlan(
          credential,
          { actions: [] },
          {
            protection: true,
            readOnly: false,
          },
        ),
      ).not.toThrow();
    },
  );

  it.each(['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'])(
    'keeps explicit %s ahead of the saved token',
    async (name) => {
      process.env[name] = 'explicit-manager';
      const { session, calls } = fakeSession();
      await expect(
        resolvePlatformCloudflareCredential({
          interactive: false,
          session,
          savedManagementToken: 'saved-manager',
        }),
      ).resolves.toEqual({
        source: 'environment',
        environmentVariable: name,
        token: 'explicit-manager',
      });
      expect(calls).toEqual([]);
    },
  );

  it('reads the OAuth session of the cf profile', async () => {
    const { session, calls } = fakeSession(' oauth-token ');
    await expect(
      resolvePlatformCloudflareCredential({ interactive: true, session }),
    ).resolves.toEqual({ source: 'oauth', token: 'oauth-token' });
    expect(calls).toEqual(['read']);
  });

  it('signs in through the browser when no session exists', async () => {
    const { session, calls } = fakeSession(null, 'browser-token');
    const credential = await resolvePlatformCloudflareCredential({ interactive: true, session });
    expect(credential).toEqual({ source: 'oauth', token: 'browser-token' });
    expect(calls).toEqual(['read', 'login', 'read']);
  });

  it('reports a browser sign-in that did not complete', async () => {
    const { session } = fakeSession(null);
    vi.mocked(session.login).mockRejectedValue(new Error('Device code expired'));
    await expect(
      resolvePlatformCloudflareCredential({ interactive: true, session }),
    ).rejects.toThrow('platform: Cloudflare browser login did not complete.');
  });

  it('requires an explicit environment token in non-interactive environments', async () => {
    const { session, calls } = fakeSession('oauth-token');
    await expect(
      resolvePlatformCloudflareCredential({
        interactive: false,
        session,
      }),
    ).rejects.toThrow('set CLOUDFLARE_API_TOKEN in CI');
    expect(calls).toEqual([]);
  });
});

describe('platform authentication during input', () => {
  it('shows input while the saved-login check is still pending', async () => {
    const check = deferred<string | null>();
    const { session, calls } = fakeSession(check.promise);
    const readInput = vi.fn(async () => 'team');
    const result = resolvePlatformCloudflareCredentialWithInput(readInput, {
      interactive: true,
      session,
    });
    expect(readInput).toHaveBeenCalledOnce();
    expect(calls).toEqual(['read']);
    check.resolve('browser-token');
    await expect(result).resolves.toEqual({
      input: 'team',
      credential: { source: 'oauth', token: 'browser-token' },
    });
    expect(calls).toEqual(['read']);
  });

  it('waits for the name before opening browser login', async () => {
    const input = deferred<string>();
    const { session, calls } = fakeSession(null, 'browser-token');
    const result = resolvePlatformCloudflareCredentialWithInput(() => input.promise, {
      interactive: true,
      session,
    });
    await vi.waitFor(() => expect(calls).toEqual(['read']));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(calls).toEqual(['read']);
    input.resolve('team');
    await expect(result).resolves.toEqual({
      input: 'team',
      credential: { source: 'oauth', token: 'browser-token' },
    });
    expect(calls).toEqual(['read', 'login', 'read']);
  });

  it('does not sign in after input is cancelled', async () => {
    const check = deferred<string | null>();
    const { session, calls } = fakeSession(check.promise);
    await expect(
      resolvePlatformCloudflareCredentialWithInput(
        async () => {
          throw new Error('platform: Cancelled.');
        },
        { interactive: true, session },
      ),
    ).rejects.toThrow('Cancelled.');
    check.resolve(null);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(calls).toEqual(['read']);
  });

  it('reports cancellation while waiting for the browser', async () => {
    const { session } = fakeSession(null);
    vi.mocked(session.login).mockImplementation(
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          process.emit('SIGINT');
        }),
    );
    await expect(
      resolvePlatformCloudflareCredentialWithInput(async () => 'team', {
        interactive: true,
        session,
      }),
    ).rejects.toThrow('platform: Cancelled.');
  });

  it('handles background auth failure without interrupting the name prompt', async () => {
    const input = deferred<string>();
    const { session, calls } = fakeSession(Promise.reject(new Error('secure storage unavailable')));
    let settled = false;
    const result = resolvePlatformCloudflareCredentialWithInput(() => input.promise, {
      interactive: true,
      session,
    }).finally(() => {
      settled = true;
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(settled).toBe(false);
    input.resolve('team');
    await expect(result).rejects.toThrow('secure storage unavailable');
    expect(calls).toEqual(['read']);
  });

  it('still collects input when an environment credential skips authentication', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'ci-token';
    const { session, calls } = fakeSession();
    await expect(
      resolvePlatformCloudflareCredentialWithInput(async () => 'team', {
        interactive: false,
        session,
      }),
    ).resolves.toEqual({
      input: 'team',
      credential: {
        source: 'environment',
        environmentVariable: 'CLOUDFLARE_API_TOKEN',
        token: 'ci-token',
      },
    });
    expect(calls).toEqual([]);
  });
});
