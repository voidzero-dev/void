import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getWorkerBundleDir, getWorkerConfigPath } from '@cloudflare/build-output-utils';
import type { CloudflareConfig } from '@cloudflare/vite-plugin';
import { createBuilder, createServer, preview, resolveConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import {
  VOID_BROWSER_PROXY_ENTRYPOINT,
  VOID_BROWSER_PROXY_WORKER_NAME,
  applyPreviewBrowserRemoteConfig,
} from '../../src/plugin-browser-proxy.ts';
import { cloudflare } from '../../src/plugin-cloudflare.ts';

const roots: Array<string> = [];

function createTempProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'void-browser-proxy-'));
  roots.push(root);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', name: 'void-browser-proxy-test' }),
  );
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  return root;
}

async function startMockVoidProxy() {
  const received: Array<{
    url: string;
    authorization: string | undefined;
    body: Record<string, unknown>;
  }> = [];
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 7, 8, 9]);
  const server = createHttpServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      received.push({
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      });
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(pngBytes);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock proxy server');
  }
  return {
    proxyUrl: `http://127.0.0.1:${address.port}`,
    received,
    pngBytes,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

describe('applyPreviewBrowserRemoteConfig', () => {
  it('sets dev.remote on direct Cloudflare preview according to browser.remote', () => {
    const root = createTempProject();
    const previewDir = createTempProject();

    const remoteWorker: Pick<CloudflareConfig['worker'], 'env'> = {
      env: { BROWSER: { type: 'browser' } },
    };
    applyPreviewBrowserRemoteConfig(previewDir, root, remoteWorker, {
      browserRemote: 'build',
      directCloudflareDestination: true,
    });
    expect(remoteWorker.env?.BROWSER).toEqual({ type: 'browser', dev: { remote: true } });

    const localWorker: Pick<CloudflareConfig['worker'], 'env'> = {
      env: { BROWSER: { type: 'browser', dev: { remote: true } } },
    };
    applyPreviewBrowserRemoteConfig(previewDir, root, localWorker, {
      browserRemote: 'never',
      directCloudflareDestination: true,
    });
    expect(localWorker.env?.BROWSER).toEqual({ type: 'browser', dev: { remote: false } });
  });

  it('wires the isolated Void Browser Run proxy auxiliary worker in preview and falls back when unlinked', () => {
    const root = createTempProject();
    const previewDir = createTempProject();

    const linkedWorker: Pick<CloudflareConfig['worker'], 'env'> & { compatibilityDate?: string } = {
      compatibilityDate: '2026-03-24',
      env: { BROWSER: { type: 'browser' } },
    };
    applyPreviewBrowserRemoteConfig(previewDir, root, linkedWorker, {
      browserRemote: 'build',
      directCloudflareDestination: false,
      readVoidCredentials: () => ({
        status: 'ok',
        token: 'void-secret',
        projectId: 'proj_preview',
        proxyUrl: 'https://proxy.void.test',
      }),
    });
    expect(linkedWorker.env?.BROWSER).toEqual({
      type: 'worker',
      worker: VOID_BROWSER_PROXY_WORKER_NAME,
      exportName: VOID_BROWSER_PROXY_ENTRYPOINT,
    });
    expect(linkedWorker.env).not.toHaveProperty('__VOID_TOKEN');
    expect(linkedWorker.env).not.toHaveProperty('__VOID_PROJECT_ID');

    const proxyConfig = JSON.parse(
      readFileSync(getWorkerConfigPath(previewDir, VOID_BROWSER_PROXY_WORKER_NAME), 'utf8'),
    ) as { env: Record<string, { type: string; value: string }>; name: string };
    expect(proxyConfig.name).toBe(VOID_BROWSER_PROXY_WORKER_NAME);
    expect(proxyConfig.env.__VOID_BROWSER_TOKEN).toEqual({ type: 'text', value: 'void-secret' });
    expect(proxyConfig.env.__VOID_BROWSER_PROJECT_ID).toEqual({
      type: 'text',
      value: 'proj_preview',
    });
    expect(
      existsSync(join(getWorkerBundleDir(previewDir, VOID_BROWSER_PROXY_WORKER_NAME), 'index.mjs')),
    ).toBe(true);

    const unlinkedPreviewDir = createTempProject();
    const unlinkedWorker: Pick<CloudflareConfig['worker'], 'env'> = {
      env: { BROWSER: { type: 'browser', dev: { remote: true } } },
    };
    applyPreviewBrowserRemoteConfig(unlinkedPreviewDir, root, unlinkedWorker, {
      browserRemote: 'build',
      directCloudflareDestination: false,
      readVoidCredentials: () => ({ status: 'no-token' }),
    });
    expect(unlinkedWorker.env?.BROWSER).toEqual({ type: 'browser', dev: { remote: false } });
    expect(
      existsSync(getWorkerConfigPath(unlinkedPreviewDir, VOID_BROWSER_PROXY_WORKER_NAME)),
    ).toBe(false);
  });
});

describe('Void Browser Run proxy auxiliary worker in vp dev and vp preview', () => {
  it.each([
    ['void account login', { status: 'no-token' }],
    [
      'void project link',
      { status: 'no-project', apiUrl: 'https://void.test', token: 'dev-token' },
    ],
  ] as const)(
    'keeps a legacy remote browser binding local in dev and suggests `%s`',
    async (hint, credentials) => {
      const root = createTempProject();
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const browserBinding = vi.fn();
      const plugins = cloudflare({
        config: () => ({
          name: 'app',
          main: 'virtual:entry',
          browser: { binding: 'RENDERER', remote: true },
        }),
        viteEnvironment: { name: 'ssr' },
        browserRemote: {
          directCloudflareDestination: false,
          enableVoidDevBrowserProxy: true,
          readVoidCredentials: () => credentials,
        },
        auxiliaryWorkers: [
          {
            config(_config, { entryWorkerConfig }) {
              browserBinding(entryWorkerConfig.browser);
              return { name: 'helper', main: 'virtual:helper' };
            },
          },
        ],
      });

      const config = await resolveConfig({ root, configFile: false, plugins }, 'serve');
      expect(browserBinding).toHaveBeenCalledExactlyOnceWith({
        binding: 'RENDERER',
        remote: false,
      });
      expect(config.environments).toHaveProperty('helper');
      expect(config.environments).not.toHaveProperty(
        VOID_BROWSER_PROXY_WORKER_NAME.replaceAll('-', '_'),
      );
      expect(log).toHaveBeenCalledWith(expect.stringContaining(hint));
      expect(log).toHaveBeenCalledWith(expect.stringContaining('local Chromium'));
    },
  );

  it('routes direct env.BROWSER.quickAction() through the Void proxy in vp dev without exposing Void tokens to the app worker', async () => {
    const root = createTempProject();
    const proxy = await startMockVoidProxy();
    writeFileSync(
      join(root, 'worker.js'),
      `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/env') {
      return Response.json({
        hasVoidToken: '__VOID_TOKEN' in env,
        hasVoidProjectId: '__VOID_PROJECT_ID' in env,
        hasBrowserToken: '__VOID_BROWSER_TOKEN' in env,
      });
    }
    if (url.pathname === '/session') {
      return env.BROWSER.fetch(new Request('http://browser/session'));
    }
    const res = await env.BROWSER.quickAction('screenshot', { html: '<h1>dev</h1>' });
    return new Response(await res.arrayBuffer(), {
      status: res.status,
      headers: { 'content-type': res.headers.get('content-type') || 'application/octet-stream' },
    });
  },
};
`,
    );

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { port: 0 },
      plugins: cloudflare({
        config: () => ({
          name: 'dev-browser-app',
          main: './worker.js',
          compatibility_date: '2026-03-24',
          browser: { binding: 'BROWSER' },
        }),
        viteEnvironment: { name: 'ssr' },
        browserRemote: {
          browserRemote: 'always',
          directCloudflareDestination: false,
          enableVoidDevBrowserProxy: true,
          readVoidCredentials: () => ({
            status: 'ok',
            token: 'dev-void-token',
            projectId: 'proj_dev',
            proxyUrl: proxy.proxyUrl,
          }),
        },
      }),
    });

    try {
      await server.listen();
      const baseUrl = server.resolvedUrls!.local[0].replace(/\/$/, '');

      const envRes = await fetch(`${baseUrl}/env`);
      expect(await envRes.json()).toEqual({
        hasVoidToken: false,
        hasVoidProjectId: false,
        hasBrowserToken: false,
      });

      const shotRes = await fetch(`${baseUrl}/shot`);
      expect(shotRes.status).toBe(200);
      expect(shotRes.headers.get('content-type')).toBe('image/png');
      expect(new Uint8Array(await shotRes.arrayBuffer())).toEqual(proxy.pngBytes);
      expect(proxy.received).toEqual([
        {
          url: '/browser/quick-action',
          authorization: 'Bearer dev-void-token',
          body: {
            projectId: 'proj_dev',
            action: 'screenshot',
            options: { html: '<h1>dev</h1>' },
          },
        },
      ]);

      const sessionRes = await fetch(`${baseUrl}/session`);
      expect(sessionRes.status).toBe(501);
      const sessionBody = await sessionRes.json<{ errors: Array<{ message: string }> }>();
      expect(sessionBody.errors[0].message).toContain('VOID_BROWSER_REMOTE=never');
    } finally {
      await server.close();
      await proxy.close();
    }
  }, 60_000);

  it('routes live env.BROWSER.quickAction() through the Void proxy in vp preview while omitting dev proxy from build output', async () => {
    const root = createTempProject();
    const proxy = await startMockVoidProxy();
    writeFileSync(
      join(root, 'worker.js'),
      `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/env') {
      return Response.json({
        hasVoidToken: '__VOID_TOKEN' in env,
        hasBrowserToken: '__VOID_BROWSER_TOKEN' in env,
      });
    }
    const res = await env.BROWSER.quickAction('screenshot', { html: '<h1>preview</h1>' });
    return new Response(await res.arrayBuffer(), {
      status: res.status,
      headers: { 'content-type': res.headers.get('content-type') || 'application/octet-stream' },
    });
  },
};
`,
    );

    const browserRemote = {
      browserRemote: 'always' as const,
      directCloudflareDestination: false,
      enableVoidDevBrowserProxy: true,
      readVoidCredentials: () => ({
        status: 'ok' as const,
        token: 'preview-void-token',
        projectId: 'proj_preview',
        proxyUrl: proxy.proxyUrl,
      }),
    };

    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: cloudflare({
        config: () => ({
          name: 'preview-browser-app',
          main: './worker.js',
          compatibility_date: '2026-03-24',
          browser: { binding: 'BROWSER' },
        }),
        viteEnvironment: { name: 'ssr' },
        browserRemote,
      }),
    });
    await builder.buildApp();

    // Build Output itself must NOT contain the dev-only browser proxy worker.
    expect(existsSync(getWorkerConfigPath(root, VOID_BROWSER_PROXY_WORKER_NAME))).toBe(false);

    const previewServer = await preview({
      root,
      configFile: false,
      logLevel: 'silent',
      preview: { port: 0 },
      plugins: cloudflare({
        config: () => ({
          name: 'preview-browser-app',
          main: './worker.js',
          compatibility_date: '2026-03-24',
          browser: { binding: 'BROWSER' },
        }),
        viteEnvironment: { name: 'ssr' },
        browserRemote,
      }),
    });

    try {
      const baseUrl = previewServer.resolvedUrls!.local[0].replace(/\/$/, '');

      const envRes = await fetch(`${baseUrl}/env`);
      expect(await envRes.json()).toEqual({
        hasVoidToken: false,
        hasBrowserToken: false,
      });

      const shotRes = await fetch(`${baseUrl}/shot`);
      expect(shotRes.status).toBe(200);
      expect(new Uint8Array(await shotRes.arrayBuffer())).toEqual(proxy.pngBytes);
      expect(proxy.received).toEqual([
        {
          url: '/browser/quick-action',
          authorization: 'Bearer preview-void-token',
          body: {
            projectId: 'proj_preview',
            action: 'screenshot',
            options: { html: '<h1>preview</h1>' },
          },
        },
      ]);
    } finally {
      await previewServer.close();
      await proxy.close();
    }
  }, 60_000);
});
