import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import {
  createPackageFixtureDir,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const roots: Array<string> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0, roots.length).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('void dev better-auth module', () => {
  it('shares OAuth state between app and installed-package imports on source', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'void-better-auth-')));
    roots.push(root);
    // The package export is `dist/index.mjs`.
    const betterAuthEntry = fileURLToPath(import.meta.resolve('better-auth'));
    const betterAuthRoot = await realpath(dirname(dirname(betterAuthEntry)));
    await mkdir(join(root, 'node_modules', 'void'), { recursive: true });
    await symlink(betterAuthRoot, join(root, 'node_modules', 'better-auth'), 'dir');
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', dependencies: { 'better-auth': '*', void: '*' } }),
    );
    // Auth apps enable nodejs_compat because Better Auth hashes passwords with node:crypto.
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({
        worker: { compatibility_date: '2026-02-24', compatibility_flags: ['nodejs_compat'] },
      }),
    );
    await writeFile(
      join(root, 'node_modules', 'void', 'package.json'),
      JSON.stringify({
        name: 'void',
        type: 'module',
        exports: { './oauth-probe': './oauth-probe.mjs' },
      }),
    );
    await writeFile(
      join(root, 'node_modules', 'void', 'oauth-probe.mjs'),
      "export { getOAuthState } from '../better-auth/dist/api/state/oauth.mjs';\n",
    );
    await mkdir(join(root, 'routes', 'api'), { recursive: true });
    await writeFile(
      join(root, 'routes', 'api', 'oauth-state.ts'),
      [
        "import { getOAuthState as fromApp } from 'better-auth/api';",
        "import { getOAuthState as fromRuntime } from 'void/oauth-probe';",
        'export const GET = () => Response.json({ same: fromApp === fromRuntime });',
        '',
      ].join('\n'),
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('VOID_INSPECTOR_PORT', 'false');

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, fs: { allow: [root, repoRoot] } },
      plugins: [voidPlugin()],
    });
    try {
      await server.listen();
      const response = await fetch(new URL('/api/oauth-state', server.resolvedUrls!.local[0]));
      const body = await response.text();
      expect(response.status, body).toBe(200);
      expect(JSON.parse(body)).toEqual({ same: true });
    } finally {
      await server.close();
    }
  }, 60_000);

  it.each([
    {
      scenario: 'the default optimizer',
      optimizer: "{ exclude: ['@void/react'] }",
      prebundled: true,
    },
    {
      scenario: 'a project path containing brackets',
      optimizer: '{}',
      prebundled: true,
      hoisted: true,
    },
    {
      scenario: 'an excluded transitive dependency',
      optimizer: "{ exclude: ['@better-auth/core/context'] }",
      prebundled: false,
    },
    {
      scenario: 'a Rolldown external',
      optimizer: "{ rolldownOptions: { external: ['@better-auth/core/context'] } }",
      prebundled: false,
    },
    {
      scenario: 'an optimizer plugin',
      optimizer: `{ rolldownOptions: { plugins: [{
        name: 'app:externalize-context',
        resolveId: {
          order: 'pre',
          handler(id) {
            if (id === '@better-auth/core/context') return { id, external: true };
          },
        },
      }] } }`,
      prebundled: false,
    },
  ])(
    'shares OAuth state between installed Void and the app with $scenario',
    async ({ optimizer, prebundled, hoisted }) => {
      // A physical Void install exercises the explicit optimizer entries.
      const sdk = join(repoRoot, 'packages/void');
      const fixture = await createPackageFixtureDir(sdk, 'installed-better-auth-');
      onTestFinished(() => rm(fixture, { recursive: true, force: true }));
      const root = hoisted ? join(fixture, 'app[1]') : fixture;
      const installed = join(root, 'node_modules/void');
      const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';
      await mkdir(installed, { recursive: true });
      await Promise.all([
        copyFile(join(sdk, 'package.json'), join(installed, 'package.json')),
        cp(join(sdk, 'dist'), join(installed, 'dist'), { recursive: true }),
        writeFile(
          join(root, 'package.json'),
          JSON.stringify({
            type: 'module',
            scripts: { dev: 'vp dev' },
            dependencies: { 'better-auth': '*', void: '*' },
          }),
        ),
      ]);
      const betterAuth = await realpath(
        dirname(dirname(fileURLToPath(import.meta.resolve('better-auth')))),
      );
      const appModules = join(root, 'node_modules');
      const sdkModules = join(sdk, 'node_modules');
      const installedModules = join(installed, 'node_modules');
      if (hoisted) {
        // Void and the app resolve the hoisted package inside the project path.
        await cp(betterAuth, join(appModules, 'better-auth'), { recursive: true });
        await mkdir(installedModules);
        for (const [from, to] of [
          [sdkModules, installedModules],
          [dirname(betterAuth), appModules],
        ]) {
          for (const dependency of await readdir(from)) {
            if (dependency !== 'better-auth' && !dependency.startsWith('.')) {
              await symlink(join(from, dependency), join(to, dependency), directoryLink);
            }
          }
        }
      } else {
        // The app links to Void's Better Auth installation.
        await symlink(sdkModules, installedModules, directoryLink);
        await symlink(betterAuth, join(appModules, 'better-auth'), directoryLink);
      }
      // The optimizer scans the addon's separate installation first.
      const addon = join(root, 'auth-addon');
      const addonAuth = join(addon, 'node_modules', 'better-auth');
      await mkdir(addonAuth, { recursive: true });
      await Promise.all([
        writeFile(join(addon, 'index.mjs'), "export { getOAuthState } from 'better-auth/api';"),
        writeFile(
          join(addonAuth, 'package.json'),
          JSON.stringify({
            name: 'better-auth',
            type: 'module',
            exports: { './api': './api.mjs' },
          }),
        ),
        writeFile(
          join(addonAuth, 'api.mjs'),
          "export const getOAuthState = () => ({ callbackURL: '/nested-package' });",
        ),
      ]);
      await writeFile(
        join(root, 'void.config.ts'),
        "export default { worker: { compatibility_date: '2026-02-24' } };",
      );
      await writeFile(
        join(root, 'vite.config.ts'),
        `import { fileURLToPath } from 'node:url';
import { voidPlugin } from 'void';
export default {
  plugins: [voidPlugin()],
  environments: { void_worker: { optimizeDeps: {
    ...${optimizer},
    ${hoisted ? '' : "entries: ['./auth-addon/index.mjs'],"}
  } } },
  resolve: { alias: {
    '@app/oauth-state': fileURLToPath(new URL('./node_modules/better-auth/dist/api/state/oauth.mjs', import.meta.url)),
  } },
};`,
      );
      await writeFile(
        join(root, 'auth.ts'),
        `import { createAuthMiddleware, getOAuthState } from 'better-auth/api';
import { getOAuthState as fromFile } from '/node_modules/better-auth/dist/api/${hoisted ? 'state/oauth.mjs' : 'index.mjs'}';
import { getOAuthState as fromAlias } from '@app/oauth-state';
import { defineAuth } from 'void/auth';
import { getOAuthState as fromAddon } from './auth-addon/index.mjs';
export default defineAuth(({ defaults }) => ({
  ...defaults,
  socialProviders: { github: { clientId: 'client-id', clientSecret: 'client-secret' } },
  hooks: {
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path === '/sign-in/social') {
        ctx.setHeader('x-oauth-callback', (await getOAuthState())?.callbackURL ?? 'missing');
        ctx.setHeader('x-oauth-file', (await fromFile())?.callbackURL ?? 'missing');
        ctx.setHeader('x-oauth-alias', (await fromAlias())?.callbackURL ?? 'missing');
        ctx.setHeader('x-oauth-addon', fromAddon().callbackURL);
      }
    }),
  },
}));`,
      );
      await mkdir(join(root, 'routes'));
      await writeFile(
        join(root, 'routes', 'index.ts'),
        "export const GET = () => new Response('ok');",
      );

      const server = await startServer((port) => spawnFixtureServer(root, 'dev', port), 30_000, {
        expectBody: 'ok',
      });
      onTestFinished(() => killChild(server.child));
      const response = await fetch(`${server.base}/api/auth/sign-in/social`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: server.base },
        body: JSON.stringify({ provider: 'github', callbackURL: '/signed-in' }),
      });
      expect(response.status, await response.text()).toBe(200);
      expect(response.headers.get('x-oauth-callback')).toBe('/signed-in');
      expect(response.headers.get('x-oauth-file')).toBe('/signed-in');
      expect(response.headers.get('x-oauth-alias')).toBe('/signed-in');
      expect(response.headers.get('x-oauth-addon')).toBe('/nested-package');
      const metadata = JSON.parse(
        await readFile(join(root, 'node_modules/.vite/deps_void_worker/_metadata.json'), 'utf8'),
      );
      const optimized = Object.keys(metadata.optimized);
      if (prebundled) {
        expect(optimized).toEqual(
          expect.arrayContaining([
            'void > better-auth',
            'void > better-auth/api',
            'void > better-auth/adapters/drizzle',
            'void > better-auth/cookies',
            'void > better-auth/db',
            'void > drizzle-zod',
          ]),
        );
        expect(optimized.some((id) => id.endsWith('/state/oauth.mjs'))).toBe(true);
      } else {
        expect(optimized.filter((id) => id.startsWith('void > better-auth'))).toEqual([]);
      }
    },
    60_000,
  );
});
