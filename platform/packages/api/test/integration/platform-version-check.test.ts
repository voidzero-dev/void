import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  serializePlatformCapabilities,
} from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { sql } from 'drizzle-orm';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import { app, FAST_CRON, scheduled } from '../../src/index.ts';
import { routeAdminToApp } from './admin-browser.ts';
import { clearTables, createTestUser, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const NPM_URL = 'https://registry.npmjs.org/@void/platform';
const HOUR = 60 * 60 * 1000;
const START = Date.parse('2026-12-28T06:00:02.000Z');
const OLD_SCHEMA = 'a'.repeat(64);
const NEW_SCHEMA = 'b'.repeat(64);

let sharedEnv: TestEnv;
let env: TestEnv;
let admin: Awaited<ReturnType<typeof createTestUser>>;
let manifest: PlatformInstallationManifest;
let browser: Browser;

/** The versions on the simulated npm, or the way it fails. */
let npm: Record<string, unknown> | 'offline' | 'error' | 'not-json';
let npmRequests: Array<Request>;

const note = (title: string, when?: string) => ({ title, description: `About ${title}.`, when });
const upgrade = (fields: Record<string, unknown> = {}) => ({
  voidUpgrade: {
    new: [],
    fixed: [],
    afterwards: [],
    schemaDigest: OLD_SCHEMA,
    upgradesFrom: {},
    ...fields,
  },
});

beforeAll(async () => {
  sharedEnv = await setupEnv();
  await sharedEnv.db.execute(sql`CREATE TABLE __void_platform_installation (
    singleton boolean PRIMARY KEY, installation_id text NOT NULL, ownership_nonce text NOT NULL DEFAULT 'version-owner', lifecycle_manifest jsonb NOT NULL
  )`);
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
  await teardownEnv();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  await clearTables(sharedEnv.db);
  admin = await createTestUser(sharedEnv.db, 'version-admin', 'github', undefined, 'free', 'admin');
  const deployment = createPlatformDeploymentManifest({
    application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
    displayName: 'Example',
    installationSlug: 'example',
  });
  manifest = {
    ...createPlatformInstallationManifest({
      account: { id: 'account', name: 'Account' },
      createdAt: '2026-10-05T00:00:00.000Z',
      deployment,
      id: 'secret-installation',
      ownershipNonce: 'private-owner-nonce-0123456789abcdef',
      platformVersion: '1.21.1',
    }),
    databaseSchemaDigest: OLD_SCHEMA,
    status: 'installed',
  };
  env = {
    ...sharedEnv,
    PLATFORM_CAPABILITIES: serializePlatformCapabilities(deployment.capabilities),
    PLATFORM_INSTALLATION_ID: manifest.id,
    PLATFORM_VERSION: '1.21.1',
  };
  await saveManifest();
  npm = { '1.21.1': {}, '1.22.0': upgrade({ new: [note('Request logs')] }) };
  npmRequests = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url !== NPM_URL) {
      return realFetch(input, init);
    }
    npmRequests.push(request);
    if (npm === 'offline') {
      throw new TypeError('fetch failed');
    }
    if (npm === 'error') {
      return new Response('Service unavailable', { status: 503 });
    }
    if (npm === 'not-json') {
      return new Response('<html>Sign in to the network</html>');
    }
    const time = Object.fromEntries(
      Object.keys(npm).map((version) => [version, '2026-12-27T12:39:02.000Z']),
    );
    // npm keeps the time of a version after its removal.
    return Response.json({ time: { ...time, '1.99.0': time['1.21.1'] }, versions: npm });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function saveManifest() {
  await env.db
    .execute(sql`INSERT INTO __void_platform_installation (singleton, installation_id, lifecycle_manifest) VALUES
    (true, ${manifest.id}, ${JSON.stringify(manifest)}::jsonb)
    ON CONFLICT (singleton) DO UPDATE SET lifecycle_manifest = excluded.lifecycle_manifest`);
}

function runCron(cron = '0 * * * *', bindings: Partial<TestEnv> = {}) {
  return scheduled(
    { cron, scheduledTime: Date.now() } as ScheduledController,
    { ...env, ...bindings } as unknown as Parameters<typeof scheduled>[1],
    { waitUntil: () => {} } as unknown as ExecutionContext,
  );
}

async function requestAdmin(path: string, body?: string) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      headers: {
        Cookie: `admin_token=${admin.adminJwt}`,
        Origin: 'http://localhost',
        ...(body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
      },
      ...(body === undefined ? {} : { method: 'POST', body }),
      redirect: 'manual',
    }),
    env,
  );
}

const readPage = async (path: string) => (await requestAdmin(path)).text();
/** The page without tags, as someone reads it. */
const readText = async (path: string) =>
  (await readPage(path))
    .replaceAll(/<script[\s\S]*?<\/script>|<!--.*?-->/g, '')
    .replaceAll(/<[^>]+>/g, ' ')
    .replaceAll(/\s+/g, ' ');

it('asks npm once a day from the hourly job, without saying which platform asks', async () => {
  await runCron(FAST_CRON);
  expect(npmRequests).toHaveLength(0);
  for (let hour = 0; hour < 49; hour++) {
    // The job starts up to a few seconds early or late.
    vi.setSystemTime(START + hour * HOUR + (hour % 2 === 0 ? 0 : -1500));
    await runCron();
  }
  expect(npmRequests).toHaveLength(3);
  const [request] = npmRequests;
  expect(request.method).toBe('GET');
  expect(request.body).toBeNull();
  expect(Object.fromEntries(request.headers)).toEqual({ accept: 'application/json' });
});

it('never asks npm from Void Cloud, and shows no notice there', async () => {
  await runCron('0 * * * *', { PLATFORM_INSTALLATION_ID: undefined });
  expect(npmRequests).toHaveLength(0);
  await runCron();
  expect(await readText('/admin/')).toContain('Void 1.22.0 is out');
  env = { ...env, PLATFORM_INSTALLATION_ID: undefined };
  expect(await readText('/admin/')).not.toContain('is out');
  expect(await readText('/admin/status')).not.toContain('Check now');
  expect((await requestAdmin('/admin/status/upgrade')).headers.get('Location')).toBe(
    '/admin/status',
  );
  await requestAdmin('/admin/status/check-version', '');
  expect(npmRequests).toHaveLength(1);
});

it.each(['offline', 'error', 'not-json'] as const)(
  'keeps the last answer when npm is %s, and waits a day to ask again',
  async (failure) => {
    npm = failure;
    await runCron();
    expect(await readText('/admin/status')).toMatch(
      /Checked npm not yet npm didn’t answer today, 06:00 UTC/,
    );
    expect(await readText('/admin/status')).not.toContain('Up to date');

    npm = { '1.22.0': upgrade() };
    vi.setSystemTime(START + HOUR);
    await runCron();
    expect(npmRequests).toHaveLength(1);
    vi.setSystemTime(START + 24 * HOUR);
    await runCron();
    npm = failure;
    vi.setSystemTime(START + 48 * HOUR);
    await runCron();
    expect(npmRequests).toHaveLength(3);
    const status = await readText('/admin/status');
    expect(status).toContain('Void 1.22.0 is out');
    expect(status).toMatch(/Checked npm yesterday, 06:00 UTC npm didn’t answer today, 06:00 UTC/);
  },
);

it('stops the daily request when an administrator turns it off, and still checks on request', async () => {
  const response = await requestAdmin('/admin/status/daily-version-check', 'daily=off');
  expect(response.status).toBe(303);
  await runCron();
  expect(npmRequests).toHaveLength(0);
  expect((await requestAdmin('/admin/status/check-version', '')).status).toBe(303);
  expect(npmRequests).toHaveLength(1);
  expect(await readText('/admin/status')).toContain('Void 1.22.0 is out');
  await requestAdmin('/admin/status/daily-version-check', 'daily=on');
  vi.setSystemTime(START + 24 * HOUR);
  await runCron();
  expect(npmRequests).toHaveLength(2);
  const events = await env.db.execute(
    sql`SELECT action, target, status FROM operator_events ORDER BY created_at`,
  );
  expect(events.rows).toEqual([
    {
      action: 'system/daily-version-check',
      target: '{"installation":"platform","on":false}',
      status: 'success',
    },
    {
      action: 'system/daily-version-check',
      target: '{"installation":"platform","on":true}',
      status: 'success',
    },
  ]);
});

it.each<{
  name: string;
  versions: Record<string, unknown>;
  runs?: string;
  offered: string | null;
  text?: string;
}>([
  {
    name: 'the newest one with the same database schema',
    versions: { '1.22.0': upgrade(), '1.23.0': upgrade(), '1.9.0': upgrade() },
    offered: '1.23.0',
    text: 'Does the database change? No 1.23.0 uses the same tables as 1.21.1.',
  },
  {
    name: 'one with a new schema that lists this version',
    versions: {
      '1.22.0': upgrade({ schemaDigest: NEW_SCHEMA, upgradesFrom: { [OLD_SCHEMA]: ['1.21.1'] } }),
    },
    offered: '1.22.0',
    text: 'Does the database change? Yes',
  },
  {
    name: 'the newest one in between when the newest needs a step',
    versions: {
      '1.22.0': upgrade({ schemaDigest: NEW_SCHEMA, upgradesFrom: { [OLD_SCHEMA]: ['1.21.1'] } }),
      '2.0.0': upgrade({
        schemaDigest: 'c'.repeat(64),
        upgradesFrom: { [NEW_SCHEMA]: ['1.22.0'] },
      }),
    },
    offered: '1.22.0',
    text: '2.0.0 is out too. 1.21.1 can’t upgrade to it directly, so upgrade to 1.22.0 first.',
  },
  {
    name: 'the newest one without a command when no version follows directly',
    versions: { '2.0.0': upgrade({ schemaDigest: NEW_SCHEMA }) },
    offered: '2.0.0',
    text: '1.21.1 can’t upgrade directly to 2.0.0',
  },
  {
    name: 'one that was published without notes',
    versions: { '1.22.0': {} },
    offered: '1.22.0',
    text: 'No list of changes for 1.22.0',
  },
  {
    name: 'one with a field from a later format',
    versions: { '1.22.0': { voidUpgrade: { changes: 'unknown' } } },
    offered: '1.22.0',
    text: 'No list of changes for 1.22.0',
  },
  { name: 'no prerelease', versions: { '1.22.0-beta.1': upgrade() }, offered: null },
  {
    name: 'no version that npm marks as deprecated',
    versions: { '1.22.0': upgrade(), '1.22.1': { ...upgrade(), deprecated: 'Broken' } },
    offered: '1.22.0',
  },
  {
    name: 'the stable version to a platform on its prerelease',
    versions: { '1.22.0': upgrade() },
    runs: '1.22.0-beta.1',
    offered: '1.22.0',
  },
  {
    name: 'nothing to a platform newer than npm',
    versions: { '1.22.0': upgrade() },
    runs: '1.23.0',
    offered: null,
  },
])('offers $name', async ({ versions, runs, offered, text }) => {
  npm = versions;
  env = { ...env, PLATFORM_VERSION: runs ?? '1.21.1' };
  await runCron();
  const dashboard = await readText('/admin/');
  if (offered === null) {
    expect(dashboard).not.toContain('is out');
    expect(await readText('/admin/status')).toContain(`${env.PLATFORM_VERSION} Up to date`);
    expect((await requestAdmin('/admin/status/upgrade')).status).toBe(302);
    return;
  }
  expect(dashboard).toContain(`Void ${offered} is out`);
  const page = await readText('/admin/status/upgrade');
  if (text) {
    expect(page).toContain(text);
  }
  expect(page.includes(`npx void@${offered} platform upgrade example`)).toBe(
    !text?.includes('can’t upgrade directly to'),
  );
});

it('lists the changes of every version in between, without those of features that are off', async () => {
  npm = {
    '1.22.0': upgrade({
      new: [note('Sandbox logs', 'sandbox'), note('Request logs')],
      afterwards: [note('deploy again', 'quantum')],
    }),
    '1.22.1': { ...upgrade({ fixed: [note('lost mail')] }), deprecated: 'Use 1.23.0' },
    '1.23.0': upgrade({ fixed: [note('<b>slow</b> pages')] }),
  };
  await runCron();
  const page = await readPage('/admin/status/upgrade');
  expect(page).not.toContain('<b>slow</b>');
  const text = await readText('/admin/status/upgrade');
  expect(text).toMatch(
    /4 changes Request logs About Request logs\. 1\.22\.0 Fixed: &lt;b&gt;slow&lt;\/b&gt; pages .*1\.23\.0 Fixed: lost mail .*1\.22\.1 Afterwards: deploy again .*1\.22\.0/,
  );
  expect(text).not.toContain('Sandbox logs');
});

it('tells the administrator of an own build to build the new version', async () => {
  manifest = {
    ...manifest,
    runtime: { manifestSha256: 'd'.repeat(64), source: 'custom', sourceRevision: null },
  };
  await saveManifest();
  npm = { '1.22.0': upgrade({ schemaDigest: NEW_SCHEMA }) };
  await runCron();
  const page = await readText('/admin/status/upgrade');
  expect(page).toContain('This platform runs your own build of Void. An upgrade would replace it.');
  expect(page).toContain('void platform upgrade example --runtime ./runtime');
  expect(page).not.toContain('npx void@');
  expect(page).not.toContain('Does the database change?');
});

it('forgets the answer that another version got, after an upgrade or a rollback', async () => {
  npm = { '1.22.0': upgrade(), '1.23.0': upgrade() };
  await runCron();
  vi.setSystemTime(START + HOUR);
  env = { ...env, PLATFORM_VERSION: '1.23.0' };
  expect(await readText('/admin/')).not.toContain('is out');
  await runCron();
  expect(await readText('/admin/status')).toContain('1.23.0 Up to date');
  vi.setSystemTime(START + 2 * HOUR);
  env = { ...env, PLATFORM_VERSION: '1.22.0' };
  expect(await readText('/admin/status')).not.toContain('Up to date');
  await runCron();
  expect(await readText('/admin/')).toContain('Void 1.23.0 is out');
  expect(npmRequests).toHaveLength(3);
});

it('shows the notice to administrators only, and not while the platform is paused', async () => {
  await runCron();
  const member = await createTestUser(env.db, 'version-member');
  admin = { ...admin, adminJwt: member.adminJwt };
  for (const [path, body] of [
    ['/admin/status/upgrade'],
    ['/admin/status/check-version', ''],
    ['/admin/status/daily-version-check', 'daily=off'],
  ]) {
    const response = await requestAdmin(path, body);
    expect(response.headers.get('Location')).toBe('/admin/login');
  }
  expect(npmRequests).toHaveLength(1);

  admin = await createTestUser(env.db, 'second-admin', 'github', undefined, 'free', 'admin');
  env = { ...env, PLATFORM_TRAFFIC_STATE: 'staging' } as TestEnv;
  const status = await readText('/admin/status');
  expect(status).not.toContain('is out');
  expect(status).not.toContain('Check now');
  expect((await requestAdmin('/admin/status/check-version', '')).status).toBe(503);
});

it.each([390, 1440])(
  'leads from the dashboard to the command in a browser at %ipx',
  async (width) => {
    npm = {
      '1.22.0': upgrade({
        new: [note('Request <i>logs</i>')],
        fixed: [note('missing request logs')],
        afterwards: [note('Sandboxes log after a later deploy')],
      }),
    };
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: 'http://localhost',
      });
      await context.clock.setFixedTime(START);
      await context.addCookies([
        { name: 'admin_token', value: admin.adminJwt, url: 'http://localhost' },
      ]);
      const errors: Array<string> = [];
      const page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      const { redirects } = await routeAdminToApp(page, () => env);

      await page.goto('http://localhost/admin/status');
      await page.getByText('not yet').waitFor();
      await page.getByRole('button', { name: 'Check now' }).click();
      await expect.poll(() => redirects).toEqual(['303 /admin/status']);
      expect(npmRequests).toHaveLength(1);

      await page.goto('http://localhost/admin/');
      await page.getByText('Published yesterday. This platform runs 1.21.1.').waitFor();
      await page.getByRole('link', { name: 'See what changes' }).click();
      await page.waitForURL('**/admin/status/upgrade');
      await page.getByRole('heading', { name: '1.21.1 to 1.22.0' }).waitFor();
      expect(await page.getByText('Request <i>logs</i>', { exact: true }).count()).toBe(1);
      await page.getByRole('button', { name: 'Copy' }).click();
      await page.getByRole('button', { name: 'Copied!' }).waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        'npx void@1.22.0 platform upgrade example',
      );
      if (width > 900) {
        await page.getByRole('link', { name: 'Platform status, Void 1.22.0 is out' }).waitFor();
      }
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);

      await page.goto('http://localhost/admin/status');
      await page.getByRole('switch', { name: 'Look for new versions every day' }).click();
      await expect.poll(() => redirects.length).toBe(2);
      await page.goto('http://localhost/admin/status');
      expect(
        await page.getByRole('switch', { name: 'Look for new versions every day' }).isChecked(),
      ).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30_000,
);
