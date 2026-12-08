import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Plugin, PreviewServer, ViteBuilder, ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { nodeTargetPlugin } from '../../src/plugin-node-target.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

const tempDirs: Array<string> = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function servePlugin(): Plugin {
  const plugin = nodeTargetPlugin('node', { precompress: false }).find((p) => p.configureServer);
  if (!plugin) {
    throw new Error('Expected the node target serve plugin.');
  }
  return plugin;
}

async function requestThrough(middleware: Middleware, path: string): Promise<Response> {
  const server = createServer((req, res) => {
    middleware(req, res, () => {
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    await response.text();
    return response;
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

describe('nodeTargetPlugin request bridge', () => {
  it('keeps every Set-Cookie header in dev', async () => {
    let middleware: Middleware | undefined;
    const app = {
      fetch: vi.fn(async () => {
        const headers = new Headers({ 'content-type': 'text/plain' });
        headers.append('set-cookie', 'session=abc; Path=/');
        headers.append('set-cookie', 'csrf=xyz; Path=/');
        return new Response('ok', { headers });
      }),
    };
    const server = {
      middlewares: { use: (fn: Middleware) => (middleware = fn) },
      ssrLoadModule: async () => ({ default: app }),
    } as unknown as ViteDevServer;
    await getHookHandler(servePlugin().configureServer).call({} as never, server);

    const response = await requestThrough(middleware!, '/login');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.getSetCookie()).toEqual(['session=abc; Path=/', 'csrf=xyz; Path=/']);
    expect(app.fetch).toHaveBeenCalledWith(expect.any(Request), {
      ASSETS: { fetch: expect.any(Function) },
    });
  });

  it('keeps every Set-Cookie header in preview', async () => {
    const root = mkdtempSync(join(tmpdir(), 'void-node-target-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'dist', 'ssr'), { recursive: true });
    writeFileSync(
      join(root, 'dist', 'ssr', 'app.js'),
      `export default {
  fetch: async () => {
    const headers = new Headers();
    headers.append('set-cookie', 'session=abc; Path=/');
    headers.append('set-cookie', 'csrf=xyz; Path=/');
    return new Response('ok', { headers });
  },
};
`,
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    let middleware: Middleware | undefined;
    const server = {
      middlewares: { use: (fn: Middleware) => (middleware = fn) },
    } as unknown as PreviewServer;
    await getHookHandler(servePlugin().configurePreviewServer).call({} as never, server);

    const response = await requestThrough(middleware!, '/login');

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual(['session=abc; Path=/', 'csrf=xyz; Path=/']);
  });

  it('blocks /__void/* internal asset requests in preview instead of falling through to static files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'void-node-target-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'dist', 'ssr'), { recursive: true });
    writeFileSync(
      join(root, 'dist', 'ssr', 'app.js'),
      `export default { fetch: async () => new Response('Not Found', { status: 404 }) };\n`,
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    let middleware: Middleware | undefined;
    const server = {
      middlewares: { use: (fn: Middleware) => (middleware = fn) },
    } as unknown as PreviewServer;
    await getHookHandler(servePlugin().configurePreviewServer).call({} as never, server);

    for (const path of [
      '/__void/prerendered.json',
      '/__void/prerendered/abc123',
      '/%5F%5Fvoid/prerendered.json',
      '//__void/prerendered.json',
      '/%2f__void/prerendered.json',
      '/a/../__void/prerendered.json',
    ]) {
      const response = await requestThrough(middleware!, path);
      expect(response.status).toBe(404);
    }
  });
});

describe('nodeTargetPlugin build', () => {
  it.each([
    { precompress: true, managed: false, expected: true },
    { precompress: false, managed: false, expected: false },
    { precompress: true, managed: true, expected: false },
  ])(
    'writes server variants for precompress=$precompress and managed=$managed when expected',
    async ({ precompress, managed, expected }) => {
      vi.stubEnv('VOID_DEPLOY_BUILD', managed ? '1' : undefined);
      const root = mkdtempSync(join(tmpdir(), 'void-node-target-'));
      tempDirs.push(root);
      const assets = join(root, 'dist', 'client', 'assets');
      const plugin = nodeTargetPlugin('node', { precompress }).find((p) => p.buildApp);
      const client = { config: { root, build: { outDir: 'dist/client' } } };
      const builder = {
        environments: { ssr: { config: { root, build: { outDir: 'dist/ssr' } } }, client },
        build: async (environment: unknown) => {
          if (environment === client) {
            mkdirSync(assets, { recursive: true });
            writeFileSync(join(assets, 'entry.js'), 'export const value = 1;\n'.repeat(100));
          }
        },
      } as unknown as ViteBuilder;

      await getHookHandler(plugin?.buildApp).call({} as never, builder);

      expect(existsSync(join(root, 'dist/ssr/.void-precompressed/br/assets/entry.js'))).toBe(
        expected,
      );
      expect(existsSync(join(root, 'dist/ssr/.void-precompressed/gzip/assets/entry.js'))).toBe(
        expected,
      );
      expect(existsSync(join(assets, 'entry.js.br'))).toBe(false);
      expect(existsSync(join(assets, 'entry.js.gz'))).toBe(false);
    },
  );
});
