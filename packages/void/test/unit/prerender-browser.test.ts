import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { voidWarn } from '../../src/log.ts';
import {
  createBrowserRunHost,
  resolveBrowserRunBackend,
  startCloudflareBrowserBridge,
  remoteBrowserEnabled,
} from '../../src/prerender-browser.ts';
import type { BrowserRunBackend } from '../../src/prerender-browser.ts';

vi.mock('../../src/log.ts', () => ({ voidWarn: vi.fn() }));
const warn = vi.mocked(voidWarn);

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const cloudflare: BrowserRunBackend = {
  kind: 'cloudflare',
  apiBaseUrl: 'https://api.example.test/client/v4',
  accountId: 'acc',
  token: 'cf-token',
};
const tempDirs: Array<string> = [];

function quickAction(options: Record<string, unknown> = { html: '<p>hi</p>', cacheTTL: 0 }) {
  return new Request('http://browser-run/', {
    method: 'POST',
    body: JSON.stringify({ action: 'screenshot', options }),
  });
}

function png(): Response {
  return new Response(PNG, { headers: { 'content-type': 'image/png' } });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('remoteBrowserEnabled', () => {
  it.each([
    [undefined, 'build', true],
    [undefined, 'deploy', true],
    ['deploy', 'build', false],
    ['deploy', 'deploy', true],
    ['never', 'deploy', false],
  ] as const)('remote %s in %s → %s', (remote, phase, expected) => {
    expect(remoteBrowserEnabled(remote && { remote }, phase)).toBe(expected);
  });

  it('lets VOID_BROWSER_REMOTE override the config', () => {
    vi.stubEnv('VOID_BROWSER_REMOTE', 'never');
    expect(remoteBrowserEnabled({ remote: 'build' }, 'deploy')).toBe(false);
    vi.stubEnv('VOID_BROWSER_REMOTE', 'always');
    expect(() => remoteBrowserEnabled(undefined, 'build')).toThrow(/build, deploy, never/);
  });
});

describe('resolveBrowserRunBackend', () => {
  const input = {
    root: '/app',
    phase: 'build' as const,
    config: {},
    accountId: undefined,
    complianceRegion: undefined,
    voidPlatform: undefined,
  };

  it('keeps local Chromium for unlinked projects without a warning', async () => {
    await expect(resolveBrowserRunBackend({ ...input, platform: null })).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns and uses local Chromium when a linked project has no session', async () => {
    await expect(resolveBrowserRunBackend({ ...input, platform: 'void' })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('local Chromium'));
  });

  it('uses the Void platform session of a linked project', async () => {
    const voidPlatform = { proxyUrl: 'https://proxy.test', projectId: 'proj_1', token: 'jwt' };
    await expect(
      resolveBrowserRunBackend({ ...input, platform: 'void', voidPlatform }),
    ).resolves.toEqual({ kind: 'void', ...voidPlatform });
  });

  it('uses only the deploy bridge inside the credential-free deploy build', async () => {
    vi.stubEnv('VOID_CLOUDFLARE_DEPLOY_BUILD', '1');
    await expect(
      resolveBrowserRunBackend({ ...input, phase: 'deploy', platform: 'cloudflare' }),
    ).resolves.toBeUndefined();
    const bridge = { apiBaseUrl: 'http://127.0.0.1:1', accountId: 'acc', token: 'one-time' };
    vi.stubEnv('VOID_CLOUDFLARE_BROWSER_BRIDGE', JSON.stringify(bridge));
    await expect(
      resolveBrowserRunBackend({ ...input, phase: 'deploy', platform: 'cloudflare' }),
    ).resolves.toEqual({ kind: 'cloudflare', ...bridge });
  });
});

describe('createBrowserRunHost', () => {
  it('calls the Cloudflare REST API with query-string options', async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => png());
    const host = createBrowserRunHost(cloudflare, { fetch });

    const response = await host(quickAction());

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe(
      'https://api.example.test/client/v4/accounts/acc/browser-run/screenshot?cacheTTL=0',
    );
    expect(init?.headers).toMatchObject({ authorization: 'Bearer cf-token' });
    expect(JSON.parse(String(init?.body))).toEqual({ html: '<p>hi</p>' });
  });

  it('sends Void platform calls through the proxy with the project', async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => png());
    const host = createBrowserRunHost(
      { kind: 'void', proxyUrl: 'https://proxy.test/', projectId: 'proj_1', token: 'jwt' },
      { fetch },
    );

    await host(quickAction({ html: '<p>hi</p>' }));

    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://proxy.test/browser/quick-action');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer jwt' });
    expect(JSON.parse(String(init?.body))).toEqual({
      projectId: 'proj_1',
      action: 'screenshot',
      options: { html: '<p>hi</p>' },
    });
  });

  it('waits for Retry-After, then runs the remaining calls one at a time', async () => {
    let now = 0;
    const sleep = vi.fn(async (ms: number) => {
      now += ms;
    });
    let active = 0;
    let maxActive = 0;
    let limited = true;
    const fetch = vi.fn(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active--;
      if (limited) {
        limited = false;
        return new Response(null, { status: 429, headers: { 'retry-after': '10' } });
      }
      return png();
    });
    const host = createBrowserRunHost(cloudflare, { fetch, sleep, now: () => now });

    const responses = await Promise.all([
      host(quickAction({ html: 'a' })),
      host(quickAction({ html: 'b' })),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(sleep).toHaveBeenCalledWith(10_250);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not wait out a limit that lasts longer than a build should', async () => {
    const sleep = vi.fn(async () => {});
    const fetch = vi.fn(
      async () => new Response(null, { status: 429, headers: { 'retry-after': '3600' } }),
    );
    const host = createBrowserRunHost(cloudflare, { fetch, sleep });

    expect((await host(quickAction())).status).toBe(429);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('explains missing Cloudflare permissions and old Void platforms', async () => {
    const denied = createBrowserRunHost(cloudflare, {
      fetch: async () => new Response(null, { status: 403 }),
    });
    expect(await (await denied(quickAction())).json()).toEqual({
      success: false,
      errors: [{ message: expect.stringMatching(/Browser Run - Edit.*VOID_BROWSER_REMOTE=never/) }],
    });

    const old = createBrowserRunHost(
      { kind: 'void', proxyUrl: 'https://proxy.test', projectId: 'proj_1', token: 'jwt' },
      { fetch: async () => new Response(null, { status: 404 }) },
    );
    expect(await (await old(quickAction())).json()).toEqual({
      success: false,
      errors: [{ message: expect.stringMatching(/void platform upgrade/) }],
    });
  });

  it('reuses results across builds and renders remote assets again after a day', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'void-browser-run-'));
    tempDirs.push(cacheDir);
    let now = Date.now();
    const fetch = vi.fn(async () => png());
    const build = () => createBrowserRunHost(cloudflare, { cacheDir, fetch, now: () => now });
    const local = { html: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' };
    const remote = { html: '<img src="https://cdn.test/logo.png">' };

    await build()(quickAction(local));
    await build()(quickAction(remote));
    const cached = await build()(quickAction(local));
    await build()(quickAction(remote));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(cached.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await cached.arrayBuffer())).toEqual(PNG);

    now += 25 * 60 * 60 * 1000;
    await build()(quickAction(local));
    await build()(quickAction(remote));
    expect(fetch).toHaveBeenCalledTimes(3);

    vi.stubEnv('VOID_PRERENDER_CACHE', '0');
    await build()(quickAction(local));
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

describe('startCloudflareBrowserBridge', () => {
  it('forwards Browser Run calls with the deploy token only for its one-time token', async () => {
    const received: Array<{ url?: string; authorization?: string; body: string }> = [];
    const upstream = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
      }
      received.push({ url: request.url, authorization: request.headers.authorization, body });
      response.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from(PNG));
    });
    await new Promise<void>((resolve) => {
      upstream.listen(0, '127.0.0.1', resolve);
    });
    const { port } = upstream.address() as AddressInfo;
    const bridge = await startCloudflareBrowserBridge({
      apiBaseUrl: `http://127.0.0.1:${port}/client/v4`,
      accountId: 'acc',
      token: 'cf-token',
    });
    try {
      const target = JSON.parse(bridge.env) as { apiBaseUrl: string; token: string };
      expect(bridge.env).not.toContain('cf-token');
      const url = `${target.apiBaseUrl}/accounts/acc/browser-run/screenshot?cacheTTL=0`;
      const authorization = `Bearer ${target.token}`;

      const refused = await Promise.all([
        fetch(url, { method: 'POST', headers: { authorization: 'Bearer wrong' } }),
        fetch(`${target.apiBaseUrl}/accounts/acc/workers/scripts`, {
          method: 'POST',
          headers: { authorization },
        }),
        fetch(url.replace('/acc/', '/other/'), { method: 'POST', headers: { authorization } }),
      ]);
      expect(refused.map((response) => response.status)).toEqual([404, 404, 404]);
      expect(received).toEqual([]);

      const response = await fetch(url, {
        method: 'POST',
        headers: { authorization },
        body: '{"html":"<p>hi</p>"}',
      });
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
      expect(received).toEqual([
        {
          url: '/client/v4/accounts/acc/browser-run/screenshot?cacheTTL=0',
          authorization: 'Bearer cf-token',
          body: '{"html":"<p>hi</p>"}',
        },
      ]);
    } finally {
      await bridge.close();
      upstream.close();
    }
  });
});
