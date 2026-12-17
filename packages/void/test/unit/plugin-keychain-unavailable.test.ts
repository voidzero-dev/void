import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ConfigEnv, UserConfig, ViteDevServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { getHookHandler } from '../helpers/vite-hooks.ts';

const keychainError =
  "auth: The system keychain is locked or unavailable, so your saved login can't be read. Unlock or set up a system keychain, or set VOID_TOKEN and VOID_API_URL from a secret manager in headless environments.";

// A machine with a saved platform connection whose keychain can't be used.
vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    getPassword() {
      throw new Error('Platform secure storage failure: no keychain');
    }
  },
}));
vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const roots: Array<string> = [];
let printed: Array<string> = [];

async function temporaryRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function output(): string {
  return stripVTControlCharacters(printed.join('\n'));
}

beforeEach(async () => {
  vi.resetModules();
  printed = [];
  vi.spyOn(console, 'log').mockImplementation((...args) => {
    printed.push(args.join(' '));
  });
  const registry = await temporaryRoot('void-keychain-registry-');
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', registry);
  vi.stubEnv('VOID_API_URL', 'https://platform.example.test');
  vi.stubEnv('VOID_TOKEN', '');
  const { savePlatformConnection } = await import('../../src/cli/platform-registry.ts');
  savePlatformConnection({
    accountId: null,
    apiUrl: 'https://platform.example.test',
    applicationDomain: 'apps.example.test',
    displayName: 'Example',
    installationId: null,
    kind: 'connected',
    proxyUrl: 'https://proxy.example.test',
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('an unreadable keychain', () => {
  it('lets the dev server start without AI credentials, and says why once', async () => {
    const root = await temporaryRoot('void-keychain-dev-');
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
    );
    await mkdir(join(root, 'routes/api'), { recursive: true });
    await writeFile(
      join(root, 'routes/api/chat.ts'),
      "import { ai } from 'void/ai';\n\nexport const POST = () => ai;\n",
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const { voidPlugin } = await import('../../src/index.ts');
    const envPlugin = voidPlugin().find((plugin) => plugin.name === 'void:env');
    const config = getHookHandler<(config: UserConfig, env: ConfigEnv) => void>(envPlugin?.config);
    const configureServer = getHookHandler<(server: ViteDevServer) => void>(
      envPlugin?.configureServer,
    );

    config({}, { command: 'serve', mode: 'development' });
    configureServer({ config: { plugins: [] }, httpServer: null } as unknown as ViteDevServer);

    expect(output().split(keychainError)).toHaveLength(2);
    expect(output()).toContain('AI requires authentication.');
  });

  it('lets a linked project prerender without platform bindings, and says why', async () => {
    const root = await temporaryRoot('void-keychain-prerender-');
    const workerDir = join(root, 'dist', 'ssr');
    await mkdir(workerDir, { recursive: true });
    await writeFile(
      join(workerDir, 'wrangler.json'),
      JSON.stringify({ main: 'index.js', compatibility_date: '2026-02-12' }),
    );
    await writeFile(
      join(workerDir, 'index.js'),
      `export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/__void/prerender-paths') {
      return Response.json({ paths: ['/'] });
    }
    if (path === '/') {
      return new Response('<h1>Home</h1>');
    }
    if (path === '/__void/static-not-found') {
      return new Response(null, { status: 204 });
    }
    return new Response('Not Found', { status: 404 });
  },
};
`,
    );
    const { prerenderPages } = await import('../../src/prerender.ts');
    const clientDir = join(root, 'dist', 'client');

    await expect(
      prerenderPages({
        root,
        workerDir,
        clientDir,
        persistDir: join(root, '.void'),
        projectId: 'project-id',
      }),
    ).resolves.toEqual({ paths: ['/'], rendered: ['/'], failed: [] });
    expect(await readFile(join(clientDir, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
    expect(output()).toContain(keychainError);
  }, 60_000);
});
