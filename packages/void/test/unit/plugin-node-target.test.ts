import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Plugin, PreviewServer, ViteBuilder, ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import type { DevAppPaths } from '../../src/plugin-dev-requests.ts';
import { nodeTargetPlugin } from '../../src/plugin-node-target.ts';
import { serveNodeRequest } from '../../src/runtime/routing/index.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

const tempDirs: Array<string> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

const NO_PATHS: DevAppPaths = {
  publicDir: null,
  isPublicFile: () => false,
  isRedirected: () => false,
  isRouted: () => false,
  hasHeaderRule: () => false,
  isNamedByMiddleware: () => false,
};

function servePlugin(): Plugin {
  const plugin = nodeTargetPlugin('node', { precompress: false, appPaths: () => NO_PATHS }).find(
    (p) => p.configureServer,
  );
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
      config: { root: '/app', publicDir: '' },
      environments: {
        client: {
          moduleGraph: { getModulesByFile: () => undefined, urlToModuleMap: new Map() },
        },
      },
      middlewares: { use: (fn: Middleware) => (middleware = fn) },
      ssrLoadModule: async () => ({
        __voidFileList: { policies: [], files: {} },
        __voidFiles: { isBuildFile: () => false },
        __voidServeNode: (request: Request, env: Record<string, unknown>) =>
          serveNodeRequest(app, request, env, undefined),
      }),
    } as unknown as ViteDevServer;
    await getHookHandler(servePlugin().configureServer).call({} as never, server);

    const response = await requestThrough(middleware!, '/login');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.getSetCookie()).toEqual(['session=abc; Path=/', 'csrf=xyz; Path=/']);
    expect(app.fetch).toHaveBeenCalledWith(expect.any(Request), {
      ASSETS: expect.objectContaining({ fetch: expect.any(Function) }),
    });
  });

  it('keeps every Set-Cookie header in preview', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-node-target-'));
    tempDirs.push(root);
    await mkdir(join(root, 'dist', 'ssr'), { recursive: true });
    await writeFile(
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
      const root = await mkdtemp(join(tmpdir(), 'void-node-target-'));
      tempDirs.push(root);
      const assets = join(root, 'dist', 'client', 'assets');
      const plugin = nodeTargetPlugin('node', { precompress, appPaths: () => NO_PATHS }).find(
        (p) => p.buildApp,
      );
      const client = { config: { root, build: { outDir: 'dist/client' }, plugins: [] } };
      const builder = {
        environments: { ssr: { config: { root, build: { outDir: 'dist/ssr' } } }, client },
        build: async (environment: unknown) => {
          if (environment === client) {
            await mkdir(assets, { recursive: true });
            await writeFile(join(assets, 'entry.js'), 'export const value = 1;\n'.repeat(100));
          }
        },
      } as unknown as ViteBuilder;

      await getHookHandler(plugin?.buildApp).call({} as never, builder);

      expect(await pathExists(join(root, 'dist/ssr/.void-precompressed/br/assets/entry.js'))).toBe(
        expected,
      );
      expect(
        await pathExists(join(root, 'dist/ssr/.void-precompressed/gzip/assets/entry.js')),
      ).toBe(expected);
      expect(await pathExists(join(assets, 'entry.js.br'))).toBe(false);
      expect(await pathExists(join(assets, 'entry.js.gz'))).toBe(false);
    },
  );
});
