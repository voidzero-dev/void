import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vp = join(packageRoot, 'node_modules/vite-plus/bin/vp');
const VOID_DEV_ACCESS_EMAIL = 'developer@example.test';

/**
 * A default Void app that reads the platform's Access identity with the Zero Trust guide's
 * example. It has no `auth.ts` and sets no compatibility flags, so Void enables only what a
 * default app gets. The vars are the ones the platform deploys with a project's Worker.
 */
async function createApp(): Promise<string> {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'void-access-identity-')));
  const write = async (path: string, source: string) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await write('package.json', JSON.stringify({ type: 'module', name: 'access-identity-fixture' }));
  await write(
    'vite.config.mjs',
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  );
  await write(
    'void.config.ts',
    `export default ${JSON.stringify({
      worker: { vars: { __VOID_ACCESS_IDENTITY: '1', __PROJECT_ID: 'project-a' } },
    })};`,
  );
  await write('routes/index.ts', 'export const GET = () => new Response("ok");\n');
  // The example from docs/guide/platform/administration/zero-trust.md, as written.
  await write(
    'routes/me.ts',
    `import { defineHandler, getAccessIdentity } from 'void';

export const GET = defineHandler((c) => {
  const visitor = getAccessIdentity(c.req.raw);
  if (!visitor) {
    return c.text('Not signed in', 401);
  }
  return c.json({ email: visitor.email, name: visitor.name ?? visitor.email });
});
`,
  );
  return root;
}

for (const mode of ['dev', 'production'] as const) {
  describe(`getAccessIdentity() in a Void app without auth.ts (${mode})`, () => {
    let root: string;
    let server: StartedServer;

    beforeAll(async () => {
      root = await createApp();
      if (mode === 'production') {
        const build = await spawnAsync(process.execPath, [vp, 'build'], {
          cwd: root,
          encoding: 'utf8',
          timeout: 90_000,
          env: { ...process.env, NODE_ENV: 'production', VOID_DEV_ACCESS_EMAIL },
        });
        expect(build.status, build.stdout + build.stderr).toBe(0);
      }
      server = await startServer(
        (port) =>
          spawnTestServer(
            process.execPath,
            [
              vp,
              mode === 'dev' ? 'dev' : 'preview',
              '--host',
              '127.0.0.1',
              '--port',
              String(port),
              '--strictPort',
            ],
            {
              cwd: root,
              env: { ...process.env, VOID_INSPECTOR_PORT: 'false', VOID_DEV_ACCESS_EMAIL },
            },
          ),
        60_000,
        { expectStatus: 200 },
      );
    }, 150_000);

    afterAll(async () => {
      if (server) {
        await killChild(server.child);
      }
      if (root) {
        await rm(root, { recursive: true, force: true });
      }
    });

    async function me(headers: Record<string, string> = {}): Promise<[number, string]> {
      const response = await fetch(`${server.base}/me`, { headers });
      return [response.status, await response.text()];
    }

    if (mode === 'dev') {
      it('returns the identity from VOID_DEV_ACCESS_EMAIL', async () => {
        const [status, body] = await me();
        expect(status, `${body}\n${server.output().slice(-3000)}`).toBe(200);
        expect(JSON.parse(body)).toEqual({
          email: VOID_DEV_ACCESS_EMAIL,
          name: VOID_DEV_ACCESS_EMAIL,
        });
      });
    } else {
      it('returns the identity platform dispatch verified', async () => {
        const [status, body] = await me({
          'void-access-email': 'person@example.test',
          'void-access-sub': 'person-id',
          'void-access-name': encodeURIComponent('Person Example'),
          'void-access-project': 'project-a',
          'void-access-audience': 'project-aud',
        });
        expect(status, `${body}\n${server.output().slice(-3000)}`).toBe(200);
        expect(JSON.parse(body)).toEqual({ email: 'person@example.test', name: 'Person Example' });
      });

      it('refuses a request without one, ignoring VOID_DEV_ACCESS_EMAIL', async () => {
        expect(await me()).toEqual([401, 'Not signed in']);
      });
    }
  });
}

describe('the root void entry in browser code', () => {
  let root: string;

  afterAll(async () => {
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('builds and loads without Node built-ins', async () => {
    root = await createApp();
    // Browser code that imports runtime values from `void`, which Void resolves to its handler
    // entry in every environment, `getAccessIdentity` included.
    await writeFile(
      join(root, 'index.html'),
      '<!doctype html><html><body><script type="module" src="./main.ts"></script></body></html>',
    );
    await writeFile(
      join(root, 'main.ts'),
      `import { ValidationError, getAccessIdentity } from 'void';
globalThis.__accessIdentityResult = {
  identity: getAccessIdentity(new Request('https://app.test/')),
  validationError: typeof ValidationError,
};
`,
    );
    await writeFile(
      join(root, 'vite.config.mjs'),
      "import { voidPlugin } from 'void'; export default { build: { modulePreload: { polyfill: false } }, plugins: [voidPlugin()] };",
    );
    const build = await spawnAsync(process.execPath, [vp, 'build'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 90_000,
      env: { ...process.env, NODE_ENV: 'production' },
    });
    expect(build.status, build.stdout + build.stderr).toBe(0);
    expect(build.stdout + build.stderr).not.toContain('externalized for browser compatibility');
    const assets = join(root, 'dist/client/assets');
    const [script] = (await readdir(assets)).filter((name) => name.endsWith('.js'));
    // A Node built-in becomes an empty stub in a browser bundle, so a module that uses one at load
    // throws here.
    await import(pathToFileURL(join(assets, script)).href);
    expect((globalThis as { __accessIdentityResult?: unknown }).__accessIdentityResult).toEqual({
      identity: null,
      validationError: 'function',
    });
  }, 150_000);
});

describe('the root void entry outside Vite', () => {
  let root: string;

  beforeAll(async () => {
    // The built package as a consumer installs it, with no Void plugin to redirect `void`.
    root = realpathSync.native(await mkdtemp(join(tmpdir(), 'void-root-entry-')));
    await mkdir(join(root, 'node_modules'));
    await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  });

  afterAll(async () => {
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('typechecks the documented import', async () => {
    await writeFile(
      join(root, 'consumer.ts'),
      `import { defineHandler, getAccessIdentity, ValidationError, type AccessIdentity } from 'void';

// Exported from the handler entry, so it must reach the package root too.
export const isValidationError = (error: unknown) => error instanceof ValidationError;

export const GET = defineHandler((c) => {
  const visitor: AccessIdentity | null = getAccessIdentity(c.req.raw);
  return visitor ? c.json({ email: visitor.email, sub: visitor.sub }) : c.text('Not signed in', 401);
});
`,
    );
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          skipLibCheck: true,
          noEmit: true,
        },
        files: ['consumer.ts'],
      }),
    );
    const typecheck = await spawnAsync(
      process.execPath,
      [join(packageRoot, '../../node_modules/tsrs/bin/tsrs'), '--project', root],
      { encoding: 'utf8' },
    );
    expect(typecheck.status, typecheck.stdout + typecheck.stderr).toBe(0);
  });

  it('loads it from the built package root', async () => {
    const load = await spawnAsync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        "import { getAccessIdentity, ValidationError } from 'void'; console.log(JSON.stringify({ identity: getAccessIdentity(new Request('https://app.test/')), validationError: typeof ValidationError }));",
      ],
      { cwd: root, encoding: 'utf8', timeout: 60_000 },
    );
    expect(load.status, load.stderr).toBe(0);
    expect(JSON.parse(load.stdout)).toEqual({ identity: null, validationError: 'function' });
  });
});
