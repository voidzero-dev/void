import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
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
function createApp(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'void-access-identity-')));
  const write = (path: string, source: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(packageRoot, join(root, 'node_modules/void'), 'junction');
  write('package.json', JSON.stringify({ type: 'module', name: 'access-identity-fixture' }));
  write(
    'vite.config.mjs',
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  );
  write(
    'void.config.ts',
    `export default ${JSON.stringify({
      worker: { vars: { __VOID_ACCESS_IDENTITY: '1', __PROJECT_ID: 'project-a' } },
    })};`,
  );
  write('routes/index.ts', 'export const GET = () => new Response("ok");\n');
  // The example from docs/guide/platform/administration/zero-trust.md, as written.
  write(
    'routes/me.ts',
    `import { defineHandler } from 'void';
import { getAccessIdentity } from 'void/auth/access-identity';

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
      root = createApp();
      if (mode === 'production') {
        const build = spawnSync(process.execPath, [vp, 'build'], {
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
        rmSync(root, { recursive: true, force: true });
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
