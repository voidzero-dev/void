import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { getPlatformRuntimeDirectory, readPlatformRuntimeManifest } from '@void/platform/installer';
import type { PlatformRuntimeManifest } from '@void/platform/installer';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createTestPostgres, pgQueryConnection } from '../../../../test/postgres.ts';
import { log } from '../../src/cli/interactive-prompts.ts';
import { parsePlatformArgs } from '../../src/cli/platform-argv.ts';
import { runPlatformLifecycleCommand } from '../../src/cli/platform-lifecycle.ts';
import { createFakeCloudflareAccount } from './fake-cloudflare-account.ts';

const postgres = vi.hoisted(() => ({ database: undefined as PGlite | undefined }));

// The installer's one connection to PostgreSQL. Everything else runs as in the released CLI.
vi.mock('pg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('pg')>()),
  Pool: class {
    on() {}
    async connect() {
      return { ...pgQueryConnection(postgres.database!), on() {}, release() {} };
    }
    query(text: string, values?: Array<unknown>) {
      return pgQueryConnection(postgres.database!).query(text, values);
    }
    async end() {}
  },
}));

type Json = Record<string, unknown>;

const directories: Array<string> = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'void-platform-commands-'));
  directories.push(directory);
  return directory;
}

/** The built runtime with another manifest. */
function runtimeCopy(manifest: PlatformRuntimeManifest): string {
  const directory = temporaryDirectory();
  cpSync(getPlatformRuntimeDirectory(), directory, { recursive: true });
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest));
  return directory;
}

/**
 * Two releases, as far as a rollback can tell: the older one doesn't create Workers routes for
 * custom domains or separate domains, and the newer one lists it as safe to roll back to.
 */
function twoRuntimes() {
  const manifest = readPlatformRuntimeManifest();
  const { customDomainRoutes, projectDomains, ...withoutRoutes } = manifest;
  expect([customDomainRoutes, projectDomains]).toEqual([1, 1]);
  const { schemaDigest } = manifest.database;
  return {
    older: runtimeCopy({ ...withoutRoutes, platformVersion: '1.0.0' }),
    newer: runtimeCopy({
      ...manifest,
      platformVersion: '2.0.0',
      database: {
        ...manifest.database,
        rollbackSafeFrom: [{ platformVersion: '1.0.0', schemaDigest }],
      },
    }),
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await postgres.database?.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('installs, upgrades, repairs, rolls back and uninstalls a platform with custom domains', async () => {
  postgres.database = await createTestPostgres();
  const cloudflare = createFakeCloudflareAccount();
  vi.stubGlobal('fetch', cloudflare.fetch);
  const secret = randomBytes(32).toString('base64');
  const environment: Record<string, string> = {
    VOID_PLATFORM_REGISTRY_DIR: temporaryDirectory(),
    VOID_PLATFORM_RECOVERY_KEY: secret,
    CLOUDFLARE_API_TOKEN: 'operator-token',
    VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN: 'runtime-token',
    VOID_PLATFORM_DATABASE_URL: 'postgresql://void:password@db.example.test:5432/void',
    VOID_PLATFORM_ADMIN_GITHUB_LOGIN: 'octocat',
    VOID_PLATFORM_ADMIN_GITHUB_ID: '1',
    VOID_PLATFORM_GITHUB_CLIENT_ID: 'client-id',
    VOID_PLATFORM_GITHUB_CLIENT_SECRET: 'client-secret',
    VOID_PLATFORM_R2_ACCESS_KEY_ID: 'r2-key',
    VOID_PLATFORM_R2_SECRET_ACCESS_KEY: 'r2-secret',
    VOID_PLATFORM_JWT_SECRET: secret,
    VOID_PLATFORM_PROJECT_SECRET_KEY: secret,
  };
  for (const [name, value] of Object.entries(environment)) {
    vi.stubEnv(name, value);
  }
  const run = (...args: Array<string>) =>
    runPlatformLifecycleCommand(parsePlatformArgs([...args, '--yes']));

  const { older, newer } = twoRuntimes();
  await run(
    'install',
    '--name=team',
    '--account=account',
    '--application-domain=apps.example.com',
    '--zone=example.com',
    '--display-name=Team',
    '--control-plane-domain=void.example.com',
    '--runtime',
    newer,
  );
  const router = cloudflare.workerNames().find((name) => name.endsWith('-dispatch'))!;
  const api = cloudflare.workerNames().find((name) => name.endsWith('-api'))!;
  const platformRoutes = cloudflare.routes();
  const customDomains = () =>
    (JSON.parse(String(cloudflare.variable(api, 'PLATFORM_CAPABILITIES'))) as Json).customDomains;
  expect(customDomains()).toBe(false);

  await run('upgrade', 'team', '--custom-domains', '--runtime', newer);
  expect(customDomains()).toBe(true);
  expect(cloudflare.routes()).toEqual(platformRoutes);

  // The API creates this route when a project's domain is verified.
  cloudflare.addRoute('shop.example.test/*', router);
  const withProjectRoute = cloudflare.routes();

  await run('repair', 'team', '--runtime', newer);
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  const warn = vi.spyOn(log, 'warn');
  const routeWarnings = () =>
    warn.mock.calls.map(([text]) => text).filter((text) => text.includes('Workers routes'));
  const rollback = (...args: Array<string>) =>
    run('rollback', 'team', '--runtime', older, '--from-runtime', newer, ...args);
  await rollback('--plan');
  expect(routeWarnings()).toEqual([]);

  // Someone removed a domain, or the hourly job removed one that was never verified.
  const removeDomain = (kind: 'custom-domain-route' | 'project-domain', hostname: string) =>
    postgres.database!.query(
      `INSERT INTO project_cleanup_jobs (target, project_id, kind, payload, next_attempt_at)
       VALUES ($1, 'project', $2, $3, now())`,
      [`${kind}:${hostname}`, kind, JSON.stringify({ hostname, assignment: hostname })],
    );
  await removeDomain('custom-domain-route', 'old.example.test');
  await removeDomain('custom-domain-route', 'older.example.test');
  await rollback('--plan');
  expect(routeWarnings()).toEqual([
    expect.stringMatching(
      /The older version doesn't delete it\.[^]*\n- Workers routes of custom domains[^\n]*$/,
    ),
  ]);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('2.0.0');
  warn.mockClear();
  await removeDomain('project-domain', 'app.example.net');
  await rollback();
  expect(routeWarnings()).toEqual([
    expect.stringMatching(/\n- Workers routes of custom.*\n- DNS records and Workers routes of/),
  ]);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('1.0.0');
  expect(customDomains()).toBe(true);
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  await expect(run('repair', 'team', '--runtime', older)).rejects.toThrow(
    'this runtime does not create Workers routes for them. Choose a newer runtime. If the platform was rolled back, this ends the rollback.',
  );
  await run('upgrade', 'team', '--runtime', newer);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('2.0.0');
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  // The older version left the route of a domain that was deleted on it. The other routes go to a
  // Worker of the user and to a second Void platform.
  cloudflare.addRoute('blog.example.com/*', 'blog');
  cloudflare.addRoute('shop.example.org/*', 'void-second-dispatch');
  // The routes and DNS records of a separate domain are in another zone, which this can't clean up.
  await expect(run('uninstall', 'team', '--purge-resources')).rejects.toThrow(
    /project-domain: 1 job\n[^]*Upgrade the platform to run it\./,
  );
  await postgres.database.exec("DELETE FROM project_cleanup_jobs WHERE kind = 'project-domain'");
  await run('uninstall', 'team', '--purge-resources');
  expect(cloudflare.workerNames()).toEqual([]);
  expect(cloudflare.routes()).toEqual([
    'blog.example.com/* blog',
    'shop.example.org/* void-second-dispatch',
  ]);
}, 120_000);
