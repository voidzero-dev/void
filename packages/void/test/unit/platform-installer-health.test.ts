import { setImmediate as nextTurn } from 'node:timers/promises';
import { PLATFORM_HEALTH_HOSTNAME_LABEL } from '@void/platform';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { verifyPlatformHealth } from '../../src/cli/platform-installer-health.ts';
import type { PlatformHealthCheckUrls } from '../../src/cli/platform-installer-health.ts';
import type { PlatformHealthCheckContext } from '../../src/cli/platform-installer-types.ts';

const wait = vi.hoisted(() => vi.fn(async (_milliseconds: number) => {}));
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:timers/promises')>()),
  setTimeout: wait,
}));

beforeEach(() => wait.mockClear());
afterEach(() => vi.unstubAllEnvs());

const api = 'https://api.example.com';
const proxy = 'https://proxy.example.com';
const dispatch = `https://${PLATFORM_HEALTH_HOSTNAME_LABEL}.apps.example.com/health`;
const urls: PlatformHealthCheckUrls = {
  api: `${api}/health`,
  discovery: `${api}/.well-known/void-platform`,
  proxy: `${proxy}/health`,
  dispatch,
};
const check = (
  fetcher: typeof fetch,
  context?: PlatformHealthCheckContext,
  checked: PlatformHealthCheckUrls = urls,
) => verifyPlatformHealth(checked, 'installation', '1.2.1', 2, 'private-probe', fetcher, context);
const healthy = (url: string) =>
  Response.json(
    url.endsWith('/.well-known/void-platform')
      ? { installationId: 'installation', platformVersion: '1.2.1', usageProtocolVersion: 2 }
      : { ok: true },
  );

const discovery = `${api}/.well-known/void-platform`;
const mail = 'https://mail.example.com';
const withEmail = { ...urls, emailGateway: `${mail}/health` };
const upgrade = {
  accountName: 'Team',
  workers: [],
  previousVersion: '1.2.0',
};
const previous = { installationId: 'installation', platformVersion: '1.2.0' };
const current = { installationId: 'installation', platformVersion: '1.2.1' };
const ready = (url: string) =>
  url === `${mail}/health` ? Response.json({ ...current, emailProtocolVersion: 1 }) : healthy(url);

it.each([discovery, `${mail}/health`])('waits only for the previous Worker at %s', async (url) => {
  const calls: Array<string> = [];
  const onProgress = vi.fn();
  await check(
    async (input) => {
      const target = String(input);
      calls.push(target);
      return target === url && calls.filter((call) => call === url).length < 3
        ? Response.json(previous)
        : ready(target);
    },
    { ...upgrade, onProgress },
    withEmail,
  );
  expect(calls).toHaveLength(7);
  expect(calls.slice(-2)).toEqual([url, url]);
  expect(wait.mock.calls.map(([ms]) => ms)).toEqual([2000, 2000]);
  expect(onProgress).toHaveBeenCalledExactlyOnceWith(
    'Waiting for Cloudflare to propagate platform version 1.2.1 (currently serving 1.2.0)…',
  );
});

it('does not wait when both Workers already serve the requested version', async () => {
  await check(async (input) => ready(String(input)), upgrade, withEmail);
  expect(wait).not.toHaveBeenCalled();
});

it.each([
  [discovery, { ...previous, installationId: 'another' }, 'identity'],
  [discovery, { ...previous, platformVersion: '1.1.9' }, 'version'],
  [discovery, { ...current, usageProtocolVersion: 1 }, 'usage protocol'],
  [`${mail}/health`, { ...previous, installationId: 'another' }, 'identity'],
  [`${mail}/health`, { ...current, emailProtocolVersion: 0 }, 'protocol'],
] as const)('rejects an unexpected response from %s immediately', async (url, body, error) => {
  await expect(
    check(
      async (input) => (String(input) === url ? Response.json(body) : ready(String(input))),
      upgrade,
      withEmail,
    ),
  ).rejects.toThrow(error);
  expect(wait).not.toHaveBeenCalled();
});

it('stops waiting after a minute when discovery keeps serving the previous version', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  wait.mockImplementation(async (ms) => {
    if (wait.mock.calls.length > 30) {
      throw new Error('Exceeded the rollout deadline');
    }
    vi.advanceTimersByTime(ms);
  });
  try {
    await expect(
      check(
        async (input) =>
          String(input) === discovery ? Response.json(previous) : ready(String(input)),
        upgrade,
        withEmail,
      ),
    ).rejects.toThrow(/1\.2\.1.*1\.2\.0/);
    expect(wait).toHaveBeenCalledTimes(30);
  } finally {
    wait.mockReset();
    vi.useRealTimers();
  }
});

it('retries a transient transport failure without repeating successful health probes', async () => {
  const calls: Array<string> = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    expect(new Headers(init?.headers).get('X-Void-Platform-Probe')).toBe('private-probe');
    expect(init?.redirect).toBe('manual');
    if (url === `${proxy}/health` && calls.filter((value) => value === url).length === 1) {
      throw new TypeError('fetch failed');
    }
    return healthy(url);
  }) as typeof fetch;
  await expect(check(fetcher)).resolves.toBeUndefined();
  expect(calls.filter((url) => url === `${proxy}/health`)).toHaveLength(2);
  expect(calls.filter((url) => url === `${api}/health`)).toHaveLength(1);
  expect(wait.mock.calls.map(([ms]) => ms)).toEqual([250]);
});

it('identifies the unreachable endpoint after bounded transport retries', async () => {
  const failure = new TypeError('fetch failed');
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === `${proxy}/health`) {
      throw failure;
    }
    return healthy(url);
  }) as typeof fetch;
  const error = await check(fetcher).catch((value: unknown) => value);
  expect(error).toMatchObject({
    message: `platform: Health check could not reach ${proxy}/health after 3 attempts.`,
    cause: failure,
  });
  expect(String(error)).not.toContain('private-probe');
  expect(wait.mock.calls.map(([ms]) => ms)).toEqual([250, 500]);
});

const defaultDeny = () =>
  new Response(
    '<title>Blocked by this account&#39;s &#60;strong&#62;Default-Deny&#60;/strong&#62; policy.</title><script>var b={errorCode: 1050};</script>untrusted-response-content',
    {
      status: 403,
      headers: { server: 'cloudflare', 'content-type': 'text/html; charset=UTF-8' },
    },
  );

const accessLogin = () =>
  new Response(null, {
    status: 302,
    headers: { Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/dispatch' },
  });

it('reports the first Access retry once across concurrent health checks', async () => {
  const onProgress = vi.fn();
  const blocked = new Set<string>();
  await verifyPlatformHealth(
    urls,
    'installation',
    '1.2.1',
    2,
    'private-probe',
    async (input) => {
      const url = String(input);
      if (blocked.has(url)) {
        return healthy(url);
      }
      blocked.add(url);
      return url === dispatch ? accessLogin() : defaultDeny();
    },
    { accountName: 'Team', workers: [], onProgress },
  );
  expect(blocked.size).toBeGreaterThan(1);
  expect(onProgress).toHaveBeenCalledTimes(1);
  expect(onProgress).toHaveBeenCalledWith('Waiting for Cloudflare Access rules to propagate…');
});

it.each(['Access', 'transport', 'rollout'])(
  'stops a pending %s retry when another probe fails',
  async (kind) => {
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      wait.mockImplementationOnce(async () => {
        resolve();
        await paused;
      });
    });
    const retryUrl = kind === 'rollout' ? discovery : `${api}/health`;
    let apiCalls = 0;
    const verification = check(
      async (input) => {
        const url = String(input);
        if (url === retryUrl && ++apiCalls === 1) {
          if (kind === 'rollout') {
            return Response.json(previous);
          }
          if (kind === 'Access') {
            return defaultDeny();
          }
          throw new TypeError('temporary failure');
        }
        if (url === `${proxy}/health`) {
          await waiting;
          throw new TypeError('proxy unavailable');
        }
        return ready(url);
      },
      upgrade,
      withEmail,
    );
    await expect(verification).rejects.toThrow(`could not reach ${proxy}/health`);
    resume();
    await nextTurn();
    expect(apiCalls).toBe(1);
  },
);

it('cancels other probes on a terminal HTTP failure', async () => {
  let attempts = 0;
  let dispatchSignal: AbortSignal | null | undefined;
  await expect(
    check(async (input, init) => {
      const url = String(input);
      if (url === dispatch) {
        dispatchSignal = init?.signal;
        attempts++;
        return accessLogin();
      }
      return url === `${proxy}/health` ? new Response(null, { status: 500 }) : healthy(url);
    }),
  ).rejects.toThrow('Proxy health check failed');
  expect(dispatchSignal?.aborted).toBe(true);
  expect(attempts).toBeLessThan(31);
});

it.each([
  `${api}/health`,
  `${api}/.well-known/void-platform`,
  `${proxy}/health`,
  dispatch,
  'https://mail.example.com/health',
])('retries only the probe blocked by Default-Deny at %s', async (blocked) => {
  const calls: Array<string> = [];
  const fetcher = async (input: string | URL | Request) => {
    const url = String(input);
    const first = !calls.includes(url);
    calls.push(url);
    if (url === blocked && first) {
      return defaultDeny();
    }
    return url === 'https://mail.example.com/health'
      ? Response.json({
          installationId: 'installation',
          platformVersion: '1.2.1',
          emailProtocolVersion: 1,
        })
      : healthy(url);
  };
  await verifyPlatformHealth(withEmail, 'installation', '1.2.1', 2, 'private-probe', fetcher, {
    accountName: 'Team',
    workers: [],
  });
  expect(calls).toHaveLength(6);
  expect(calls.at(-1)).toBe(blocked);
  expect(wait.mock.calls.map(([ms]) => ms)).toEqual([2000]);
});

it('shares the dispatch retry limit across Default-Deny and Access redirects', async () => {
  let attempts = 0;
  await expect(
    check(async (input) => {
      if (String(input) !== dispatch) {
        return healthy(String(input));
      }
      return ++attempts % 2 ? defaultDeny() : accessLogin();
    }),
  ).rejects.toThrow('Default-Deny, error 1050');
  expect(attempts).toBe(31);
  expect(wait).toHaveBeenCalledTimes(30);
});

it.each([
  'https://api.example.com/health',
  'https://api.example.com/.well-known/void-platform',
  'https://proxy.example.com/health',
  'https://void-example-dispatch.account.workers.dev/health',
])(
  'explains Cloudflare account Default-Deny at %s without exposing response content',
  async (blockedUrl) => {
    vi.stubEnv('CF_ACCESS_CLIENT_ID', 'unrelated-service-id');
    vi.stubEnv('CF_ACCESS_CLIENT_SECRET', 'unrelated-service-secret');
    const requests: Array<Headers> = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push(new Headers(init?.headers));
      return url === blockedUrl ? defaultDeny() : healthy(url);
    }) as typeof fetch;
    const failure = await verifyPlatformHealth(
      { ...urls, dispatch: 'https://void-example-dispatch.account.workers.dev/health' },
      'installation',
      '1.2.1',
      2,
      'probe-token',
      fetcher,
      {
        accountName: 'Example account',
        workers: ['legacy-api-123', 'custom-proxy', 'custom-dispatch'],
        resumeCommand: 'void-dev platform install --resume --name example-a1b2c3d4',
      },
    ).catch((error: unknown) => error);

    expect(wait).toHaveBeenCalledTimes(30);
    expect(failure).toBeInstanceOf(Error);
    const message = String(failure);
    expect(message).toContain(new URL(blockedUrl).origin);
    expect(message).toContain('Cloudflare Access blocked the platform health checks');
    expect(message).toContain('error 1050');
    expect(message).toContain('account "Example account"');
    expect(message).toContain('legacy-api-123, custom-proxy, custom-dispatch');
    expect(message).toContain('void-dev platform install --resume --name example-a1b2c3d4');
    expect(message).not.toContain('untrusted-response-content');
    expect(message).not.toContain('probe-token');
    expect(message).not.toContain('https://test.account.workers.dev');
    expect(
      requests.every(
        (headers) => !headers.has('CF-Access-Client-Id') && !headers.has('CF-Access-Client-Secret'),
      ),
    ).toBe(true);
  },
);

it('waits for a new Access health exception to take effect on dispatch', async () => {
  const calls: Array<string> = [];
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    return url === dispatch && calls.filter((value) => value === url).length < 3
      ? accessLogin()
      : healthy(url);
  }) as typeof fetch;
  await expect(check(fetcher)).resolves.toBeUndefined();
  expect(calls.filter((url) => url === dispatch)).toHaveLength(3);
  expect(calls.filter((url) => url === `${api}/health`)).toHaveLength(1);
  expect(wait.mock.calls.map(([ms]) => ms)).toEqual([2000, 2000]);
});

it('reports a dispatch health check that Access keeps redirecting to login', async () => {
  const fetcher = vi.fn(async (input: string | URL | Request) =>
    String(input) === dispatch ? accessLogin() : healthy(String(input)),
  ) as typeof fetch;
  await expect(check(fetcher)).rejects.toThrow(
    `Dispatch health check failed at ${dispatch} (HTTP 302)`,
  );
  expect(wait).toHaveBeenCalledTimes(30);
});

it('does not retry HTTP failures or follow an authentication redirect', async () => {
  const fetcher = vi.fn(async (input: string | URL | Request) =>
    String(input) === `${api}/health`
      ? new Response(null, { status: 302, headers: { Location: 'https://login.example.com' } })
      : healthy(String(input)),
  ) as typeof fetch;
  await expect(check(fetcher)).rejects.toThrow(`Health check failed at ${api}/health (HTTP 302)`);
  expect(wait).not.toHaveBeenCalled();
});
