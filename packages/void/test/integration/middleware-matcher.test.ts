import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getWorkerConfigPath } from '@cloudflare/build-output-utils';
import { expect, it, vi } from 'vite-plus/test';
import { execFileAsync, spawnAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';

const REPO = join(import.meta.dirname, '../../../..');

function writer(root: string) {
  return async (path: string, source: string) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  };
}

it('emits native chunk exemptions for `/account/**` middleware', async () => {
  const { root, cleanup } = await createIsolatedPlayground(REPO, 'playground/react-pages');
  const write = writer(root);
  const env = { ...process.env };
  delete env.VOID_DEPLOY_BUILD;
  delete env.VOID_DEPLOY_PROJECT_ID;
  const build = () => execFileAsync('vp', ['build'], { cwd: root, env, stdio: 'pipe' });
  const readRules = async () => {
    const { assets } = JSON.parse(await readFile(getWorkerConfigPath(root), 'utf8'));
    return assets.runWorkerFirst as Array<string>;
  };
  const middlewarePath = 'middleware/02.account.ts';
  const guard = `
import { defineMiddleware } from 'void';
import { requireAuth } from 'void/auth';
import type { MiddlewareMatcher } from 'void/routes';

export const matcher = ['/account/**'] satisfies MiddlewareMatcher;

export default defineMiddleware(async (c, next) => {
  requireAuth(c);
  await next();
});
`;
  try {
    for (const path of ['db', 'middleware', 'pages', 'public', 'routes', 'src']) {
      await rm(join(root, path), { recursive: true, force: true });
    }
    await write(
      'vite.config.ts',
      `import { voidPlugin } from 'void';
import { voidReact } from '@void/react/plugin';
export default { plugins: [voidPlugin(), voidReact()] };`,
    );
    await write(
      'void.config.ts',
      `export default { auth: { providers: ['email'] }, routing: { isr: false } };`,
    );
    await write('.env', 'BETTER_AUTH_SECRET=local-test-secret-with-at-least-32-characters');
    await write('pages/index.tsx', 'export default function Home() { return <main>Home</main> }');
    await write(
      'pages/account/settings.tsx',
      'export default function Account() { return <main>Account</main> }',
    );
    await write('public/favicon.ico', 'icon');
    await write(middlewarePath, guard);
    await build();

    const [firstRule, ...exemptions] = await readRules();
    expect(firstRule).toBe('/**');
    expect(exemptions.length).toBeGreaterThan(0);
    for (const rule of exemptions) {
      expect(rule).toMatch(/^!\/assets\/.+-[\w-]+\.js$/);
    }

    await write(
      'src/matcher.typecheck.ts',
      `import type { MiddlewareMatcher } from 'void/routes';
export const known = ['/account/settings', '/account/**', '/**'] as const satisfies MiddlewareMatcher;
// @ts-expect-error The generated route types reject a misspelled subtree.
export const typo = ['/admn/**'] satisfies MiddlewareMatcher;
// @ts-expect-error The account section has no index route.
export const exact = ['/account'] satisfies MiddlewareMatcher;
`,
    );
    const typecheck = await spawnAsync(
      process.execPath,
      [join(REPO, 'node_modules/typescript/bin/tsc'), '--noEmit'],
      { cwd: root, encoding: 'utf8' },
    );
    expect(typecheck.status, typecheck.stdout + typecheck.stderr).toBe(0);

    const server = await startServer((port) => spawnFixtureServer(root, 'preview', port), 20_000);
    try {
      const home = await fetch(server.base);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain('Home');
      const account = server.base + '/%61ccount/settings';
      const headers = {
        'X-VoidPages': 'true',
        'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        Accept: 'application/json',
      };
      expect((await fetch(server.base + '/account')).status).toBe(401);
      expect((await fetch(account, { headers })).status).toBe(401);
    } finally {
      await killChild(server.child);
    }

    await write(middlewarePath, guard.replace("['/account/**']", 'Array.of("/account/**")'));
    await expect(build()).rejects.toThrow(
      "middleware: 'middleware/02.account.ts' must declare matcher",
    );
  } finally {
    await cleanup();
  }
}, 30_000);

it('matches the decoded path in file order across rewrites and edits', async () => {
  const { root, cleanup } = await createIsolatedPlayground(REPO, 'playground/node-static');
  const write = writer(root);
  const scopeFile = 'middleware/02.scope.ts';
  const diagnostic = "middleware: 'middleware/02.scope.ts' must declare matcher";
  const mark = (name: string) =>
    `export default (c, next) => { c.set('calls', (c.get('calls') ?? '') + '${name}'); return next(); };`;
  const scoped = `export const matcher = ['/account', '/account/**', '/users/~[id]/**'] as const;\n${mark('1')}`;
  try {
    await rm(join(root, 'pages'), { recursive: true });
    await write('void.config.ts', "export default { target: 'node' };");
    await write(
      'vite.config.ts',
      `import { voidPlugin } from 'void';
export default {
  plugins: [voidPlugin()],
  server: { watch: { awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 10 } } },
};`,
    );
    for (const path of ['index', 'account/index', 'account/x', 'accounts', 'users/[id]/settings']) {
      await write(
        `routes/${path}.ts`,
        'export const GET = c => c.json({ path: c.req.path, calls: c.get("calls") });',
      );
    }
    await write(scopeFile, `export const matcher = [];\n${mark('1')}`);
    await write(
      'middleware/10.unscoped.ts',
      `export default async (c, next) => {
  const calls = (c.get('calls') ?? '') + '2';
  c.set('calls', calls);
  if (c.req.path === '/rewrite') {
    const response = await c.rewrite('/account/x');
    const headers = new Headers(response.headers);
    headers.set('x-outer-calls', calls);
    return new Response(response.body, { status: response.status, headers });
  }
  await next();
};`,
    );
    await write('middleware/20.exact.ts', `export const matcher = ['/account/x'];\n${mark('3')}`);

    const server = await startServer((port) => spawnFixtureServer(root, 'dev', port), 15_000, {
      expectStatus: 500,
      expectBody: diagnostic,
    });
    try {
      const load = (path: string) => fetch(server.base + path);
      await write(scopeFile, scoped);
      await vi.waitFor(async () => expect((await load('/')).status).toBe(200), { timeout: 10_000 });
      for (const [input, path, calls] of [
        ['/', '/', '2'],
        ['/account', '/account', '12'],
        ['/account/x', '/account/x', '123'],
        ['/accounts', '/accounts', '2'],
        ['/%61ccount', '/account', '12'],
        ['/users/~ada/settings', '/users/~ada/settings', '12'],
        ['/users/ada/settings', '/users/ada/settings', '2'],
      ]) {
        const response = await load(input);
        expect(response.status, input).toBe(200);
        expect(await response.json(), input).toEqual({ path, calls });
      }
      const rewritten = await load('/rewrite');
      expect(rewritten.headers.get('x-outer-calls')).toBe('2');
      expect(await rewritten.json()).toEqual({ path: '/account/x', calls: '123' });

      await write(scopeFile, `export const matcher = ['/accounts'];\n${mark('1')}`);
      await vi.waitFor(
        async () =>
          expect(await (await load('/account')).json()).toEqual({
            path: '/account',
            calls: '2',
          }),
        { timeout: 10_000 },
      );
    } finally {
      await killChild(server.child);
    }
  } finally {
    await cleanup();
  }
}, 30_000);
