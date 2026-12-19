/**
 * The service bindings and entrypoint a native Cloudflare deploy build emits for app-to-app calls
 * (record 0105), and that an app without `apps` or `callers` gets none of them.
 */
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { resolveGeneratedDeployConfigPathDefault } from '../../src/cli/deploy-artifact-validation.ts';
import { readGeneratedWranglerConfigFile } from '../../src/cli/generated-wrangler-config.ts';
import {
  CLOUDFLARE_DEPLOY_BUILD_ENV,
  CLOUDFLARE_WORKER_NAME_BUILD_ENV,
} from '../../src/shared/env.ts';

const packageRoot = join(import.meta.dirname, '../..');
const roots: Array<string> = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** Builds `files` as `void deploy --platform cloudflare` does, for the Worker `workerName`. */
async function deployBuild(workerName: string, files: Record<string, string>) {
  const root = await createPackageFixtureDir(packageRoot, 'app-calls-deploy-build-');
  roots.push(root);
  const all: Record<string, string> = {
    'package.json': `{"name":${JSON.stringify(workerName)},"type":"module"}`,
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    'routes/index.ts': "export const GET = () => new Response('ok');",
    ...files,
  };
  await Promise.all(
    Object.entries(all).map(async ([name, source]) => {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), source);
    }),
  );
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], {
    cwd: root,
    stdio: 'pipe',
    env: {
      ...process.env,
      [CLOUDFLARE_DEPLOY_BUILD_ENV]: '1',
      [CLOUDFLARE_WORKER_NAME_BUILD_ENV]: workerName,
      NODE_ENV: 'production',
    },
  });
  const configPath = resolveGeneratedDeployConfigPathDefault(root);
  const config = readGeneratedWranglerConfigFile(configPath);
  const workerDir = dirname(configPath);
  const sources = await Promise.all(
    (await readdir(workerDir, { recursive: true }))
      .filter((name) => /\.m?js$/.test(name))
      .map((name) => readFile(join(workerDir, name), 'utf8')),
  );
  return { config, code: sources.join('\n') };
}

describe('a native Cloudflare deploy build', () => {
  let plainBuild: ReturnType<typeof deployBuild> | undefined;
  /** An app without `apps` or `callers`, built once for the tests that read it. */
  const plain = () =>
    (plainBuild ??= deployBuild('plain-prod', {
      'void.config.ts': "export default { cloudflare: { compatibility_date: '2026-03-24' } };",
      // A route that still names a caller grants nothing without `callers`.
      'routes/api/ping.ts':
        "export const allowApps = ['dashboard'];\nexport const GET = () => new Response('pong');",
    }));

  it('emits no service binding and no VoidAppCall entrypoint without apps or callers', async () => {
    const { config, code } = await plain();
    expect(config).not.toHaveProperty('services');
    expect(code).not.toMatch(/\bVoidAppCall\b/);
  }, 120_000);

  // Record 0105: "An app without apps or callers emits ... no extra code", and the dev transport's
  // header check is "only in the dev route module, never in a production build".
  it('leaves the app-call gate out of a production Worker without callers', async () => {
    const { code } = await plain();
    expect(code).not.toMatch(/\badmitAppCall\b/);
    expect(code).not.toMatch(/\benterDevAppCall\b/);
  }, 120_000);

  it('leaves the app-call entry and request state out of a Worker without apps or callers', async () => {
    const { code } = await plain();
    // runtime/app-call/entry.ts and state.ts, by the keys they register.
    expect(code).not.toContain('void.inProcessAppCalls.v1');
    expect(code).not.toContain('void.appCallScope.v1');
    expect(code).not.toMatch(/\bappCallRouteGate\b/);
  }, 120_000);

  it('binds each app with a project to its VoidAppCall entrypoint, with this Worker as the caller', async () => {
    const { config, code } = await deployBuild('dashboard-prod', {
      'void.config.ts': `export default {
        cloudflare: { compatibility_date: '2026-03-24' },
        apps: {
          inbox: { project: 'inbox-prod' },
          archive: { project: process.env.UNSET_ARCHIVE_PROJECT_FOR_TEST },
        },
      };`,
    });
    expect(config.services).toEqual([
      {
        binding: '__VOID_APP_INBOX',
        service: 'inbox-prod',
        entrypoint: 'VoidAppCall',
        props: { caller: 'dashboard-prod' },
      },
    ]);
    // Calling apps doesn't make this one take calls.
    expect(code).not.toMatch(/\bVoidAppCall\b/);
  }, 120_000);

  it('exports the VoidAppCall entrypoint for an app with callers, and binds nothing', async () => {
    const { config, code } = await deployBuild('inbox-prod', {
      'void.config.ts': `export default {
        cloudflare: { compatibility_date: '2026-03-24' },
        callers: { dashboard: 'dashboard-prod' },
      };`,
      'routes/api/notifications.ts':
        "export const allowApps = ['dashboard'];\nexport const GET = () => Response.json([]);",
    });
    expect(config).not.toHaveProperty('services');
    expect(code).toMatch(/\bVoidAppCall\b/);
    expect(code).toMatch(/\badmitAppCall\b/);
    // The dev server's check of calls from other dev servers stays out of a production build.
    expect(code).not.toMatch(/\benterDevAppCall\b/);
    expect(code).toContain('/api/notifications');
  }, 120_000);
});
