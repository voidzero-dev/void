import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY,
  serializePlatformCapabilities,
} from '@void/platform';
import type { PlatformCapabilities } from '@void/platform';
import { asc, eq, sql } from 'drizzle-orm';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import { deployments, operatorEvents, projects } from '../../src/schema.ts';
import { routeAdminToApp } from './admin-browser.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  MemoryKVNamespace,
  readBudgetNamespace,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { freshEntitlement, saveSecurityPolicy } from './security-fixtures.ts';

const ORIGIN = 'https://api.example.app';
const INSTALLATION_ID = 'team-a1b2c3d4';

let base: TestEnv;
let env: TestEnv & Record<string, unknown>;
let browser: Browser;
let page: Page;
let pageErrors: Array<string>;
let adminJwt: string;
let answerCloudflare: () => Response;
/** Holds a response back until the test lets it go. */
let hold: (url: URL) => Promise<void> | void;

beforeAll(async () => {
  base = await setupEnv();
  await base.db.execute(sql`CREATE TABLE __void_platform_installation (
    singleton boolean PRIMARY KEY, installation_id text NOT NULL,
    ownership_nonce text NOT NULL DEFAULT 'owner', lifecycle_manifest jsonb NOT NULL)`);
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(base.db);
  await base.db.execute(sql`DELETE FROM __void_platform_installation`);
  env = {
    ...base,
    PLATFORM_DISPLAY_NAME: 'Example',
    PLATFORM_INSTALLATION_ID: INSTALLATION_ID,
    PLATFORM_ZONE: JSON.stringify({ name: 'example.app', dedicated: false }),
    ROUTING: new MemoryKVNamespace() as unknown as KVNamespace,
    SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace,
  };
  adminJwt = (await createTestUser(env.db, 'mira', 'github', undefined, 'free', 'admin')).adminJwt;
  answerCloudflare = () => cfSuccess([]);
  vi.stubGlobal('fetch', async () => answerCloudflare());
  hold = () => {};
  page = await browser.newPage();
  page.setDefaultTimeout(5000);
  pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page
    .context()
    .addCookies([
      { name: 'admin_token', value: adminJwt, url: ORIGIN, httpOnly: true, secure: true },
    ]);
  await routeAdminToApp(page, () => env, { origin: ORIGIN, onResponse: (url) => hold(url) });
});
afterEach(async () => {
  await page.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function installed(
  capabilities: Partial<PlatformCapabilities>,
  changes: object = {},
): Promise<void> {
  const deployment = createPlatformDeploymentManifest({
    application: { baseDomain: 'example.app', zoneName: 'example.app' },
    capabilities,
    displayName: 'Example',
    installationSlug: 'example',
  });
  const record = {
    ...createPlatformInstallationManifest({
      account: { id: 'account', name: 'Account' },
      createdAt: '2026-10-05T00:00:00.000Z',
      deployment,
      id: INSTALLATION_ID,
      ownershipNonce: 'private-owner-nonce-0123456789abcdef',
      platformVersion: '1.23.0',
    }),
    status: 'installed',
    ...changes,
  };
  env.PLATFORM_CAPABILITIES = serializePlatformCapabilities(deployment.capabilities);
  await env.db.execute(sql`
    INSERT INTO __void_platform_installation (singleton, installation_id, lifecycle_manifest)
    VALUES (true, ${INSTALLATION_ID}, ${JSON.stringify(record)}::jsonb)`);
  await env.ROUTING.put(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY, JSON.stringify(record));
}

async function savedCapabilities(): Promise<PlatformCapabilities> {
  const { rows } = await env.db.execute<{ capabilities: PlatformCapabilities }>(sql`
    SELECT lifecycle_manifest -> 'deployment' -> 'capabilities' AS capabilities
    FROM __void_platform_installation`);
  return rows[0].capabilities;
}

async function deployProject(slug: string, bindings: object): Promise<void> {
  const owner = await createTestUser(env.db);
  const project = await createTestProject(env.db, owner.id, slug);
  const live = await createTestDeployment(env.db, project.id, 'live');
  await env.db
    .update(deployments)
    .set({ manifest: JSON.stringify({ version: 11, bindings }) })
    .where(eq(deployments.id, live.id));
  await env.db
    .update(projects)
    .set({ active_deployment_id: live.id })
    .where(eq(projects.id, project.id));
}

const row = (title: string) =>
  page.getByRole('listitem').filter({ has: page.getByText(title, { exact: true }) });
const featureSwitch = (title: string) => page.getByRole('switch', { name: title, exact: true });

it('names a missing permission, checks again and turns the feature on', async () => {
  await installed({});
  answerCloudflare = () => cfError('Forbidden', 403, 10_000);
  await page.goto(`${ORIGIN}/admin/features`);
  await featureSwitch('Vectorize').click();

  const note = row('Vectorize').getByRole('status');
  await note.getByText('Account → Vectorize → Write').waitFor();
  await page.getByText('1 needs you').waitFor();
  expect(await featureSwitch('Vectorize').isChecked()).toBe(false);
  // The next visit still shows it.
  await page.reload();
  await row('Vectorize').getByText('Needs a permission').waitFor();

  answerCloudflare = () => cfSuccess([]);
  await note.getByRole('button', { name: 'Check again' }).click();
  const dialog = page.getByRole('dialog', { name: 'Turn on Vectorize?' });
  await dialog.getByText('The platform’s token can reach Vectorize.').waitFor();
  expect(await savedCapabilities()).toMatchObject({ vectorize: false });
  await dialog.getByRole('button', { name: 'Turn on', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });

  await expect.poll(() => featureSwitch('Vectorize').isChecked()).toBe(true);
  expect(await savedCapabilities()).toMatchObject({ vectorize: true });
  await page.getByText('mira turned on Vectorize').waitFor();
  expect(await row('Vectorize').getByRole('status').count()).toBe(0);
  const events = await env.db.select().from(operatorEvents).orderBy(asc(operatorEvents.created_at));
  expect(events.map(({ action, status }) => `${action} ${status}`)).toEqual([
    'features/vectorize/check failed',
    'features/vectorize/check success',
    'features/vectorize success',
  ]);
  expect(pageErrors).toEqual([]);
}, 30_000);

it('says why a feature stays off once its permission is there', async () => {
  await installed({});
  answerCloudflare = () => cfError('Forbidden', 403, 10_000);
  await page.goto(`${ORIGIN}/admin/features`);
  await featureSwitch('Custom domains').click();
  const customDomains = row('Custom domains');
  await customDomains.getByText('Needs a permission').waitFor();

  // The permission is added, and Cloudflare for SaaS is still off.
  answerCloudflare = () => cfError('No quota has been allocated for this zone.', 403, 1404);
  await customDomains.getByRole('button', { name: 'Check again' }).click();
  await customDomains.getByText('Cloudflare for SaaS isn').waitFor();
  await customDomains.getByText('Needs a permission').waitFor({ state: 'detached' });
  expect(await customDomains.getByRole('status').count()).toBe(1);
  await page.reload();
  await featureSwitch('Custom domains').waitFor();
  expect(await customDomains.getByRole('status').count()).toBe(0);
}, 30_000);

it('shows a change that was saved while the page was still refreshing', async () => {
  await installed({});
  await page.goto(`${ORIGIN}/admin/features`);
  let finishRefresh = () => {};
  const refreshed = new Promise<void>((resolve) => {
    finishRefresh = resolve;
  });
  // Turning it on starts with a check, and then a refresh that reads it as off.
  hold = (url) => (url.pathname === '/admin/features/vectorize' ? undefined : refreshed);
  await featureSwitch('Vectorize').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect.poll(async () => (await savedCapabilities()).vectorize).toBe(true);
  await dialog.waitFor({ state: 'detached' });
  hold = () => {};
  finishRefresh();
  await page.getByText('mira turned on Vectorize').waitFor();
  await expect.poll(() => featureSwitch('Vectorize').isChecked()).toBe(true);
}, 30_000);

it('changes nothing when a project started to use the feature after the preview', async () => {
  await installed({ images: true });
  await page.goto(`${ORIGIN}/admin/features`);
  await featureSwitch('Images').click();
  const dialog = page.getByRole('dialog', { name: 'Turn off Images?' });
  await dialog.waitFor();
  await deployProject('gallery', { images: 'IMAGES' });
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await dialog.getByText('more projects use Images: gallery. Void changed nothing.').waitFor();
  // The dialog shows the project now, so nobody has to preview the change again.
  await dialog.getByRole('listitem').filter({ hasText: 'gallery' }).waitFor();
  expect(await dialog.getByText('Preview the change again').count()).toBe(0);
  expect(await savedCapabilities()).toMatchObject({ images: true });

  expect(await dialog.getByRole('button', { name: 'Turn off' }).isDisabled()).toBe(true);
  await dialog.getByRole('textbox').fill('images');
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await dialog.waitFor({ state: 'detached' });
  expect(await savedCapabilities()).toMatchObject({ images: false });
}, 30_000);

it('says that a permission is missing when only the change finds out', async () => {
  await installed({});
  await page.goto(`${ORIGIN}/admin/features`);
  await featureSwitch('Vectorize').click();
  const dialog = page.getByRole('dialog', { name: 'Turn on Vectorize?' });
  await dialog.waitFor();
  answerCloudflare = () => cfError('Forbidden', 403, 10_000);
  await dialog.getByRole('button', { name: 'Turn on', exact: true }).click();
  await dialog.getByText('Cloudflare refused the platform').waitFor();
  await page.getByText('1 needs you').waitFor();
  expect(await dialog.getByText('Cloudflare refused the platform').count()).toBe(1);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await row('Vectorize').getByText('Needs a permission').waitFor();
}, 30_000);

it('keeps what the last token check found when the platform is too busy to check', async () => {
  await installed({});
  answerCloudflare = () => cfError('Forbidden', 403, 10_000);
  await page.goto(`${ORIGIN}/admin/features`);
  await featureSwitch('Vectorize').click();
  const vectorize = row('Vectorize');
  await vectorize.getByText('Needs a permission').waitFor();

  env.SANDBOX_CONCURRENCY_COUNTER = readBudgetNamespace({ limit: 0 }).namespace;
  await vectorize.getByRole('button', { name: 'Check again' }).click();
  await expect
    .poll(async () =>
      (await env.db.select().from(operatorEvents)).map((event) => event.http_status),
    )
    .toEqual([424, 503]);
  await page.reload();
  await vectorize.getByText('Needs a permission').waitFor();
}, 30_000);

it('names every permission, and says which one Void can’t check', async () => {
  await installed({});
  answerCloudflare = () => cfError('Forbidden', 403, 10_000);
  await page.goto(`${ORIGIN}/admin/features`);
  await featureSwitch('Sandboxes').click();
  const note = row('Sandboxes').getByRole('status');
  await note.getByText('Account → Containers → Edit and Account → Cloudchamber → Edit').waitFor();
  await note.getByText('Void can’t check Cloudchamber.').waitFor();
  await note.getByText('Sandboxes also need Workers Paid.').waitFor();

  answerCloudflare = () => cfSuccess([]);
  await note.getByRole('button', { name: 'Check again' }).click();
  const dialog = page.getByRole('dialog', { name: 'Turn on Sandboxes?' });
  await dialog.getByText('can’t check Cloudchamber').waitFor();
  await dialog.getByText('Containers and Cloudchamber', { exact: true }).waitFor();
}, 30_000);

it('says which scans start again with security audits', async () => {
  await installed({ sandbox: true });
  await page.goto(`${ORIGIN}/admin/features`);
  const dialog = page.getByRole('dialog', { name: 'Turn on Security audits?' });
  await featureSwitch('Security audits').click();
  await dialog
    .getByText('It needs the Workers Paid plan. It scans nothing until you choose a scan mode')
    .waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await saveSecurityPolicy(env, { mode: 'all' });
  await featureSwitch('Security audits').click();
  await dialog.getByText('It starts scanning again with the saved mode, All projects.').waitFor();
  expect(await dialog.getByText('It scans nothing').count()).toBe(0);
}, 30_000);

it('disables the other switches while a feature is checked', async () => {
  await installed({});
  let finishCheck = () => {};
  const checked = new Promise<void>((resolve) => {
    finishCheck = resolve;
  });
  await page.goto(`${ORIGIN}/admin/features`);
  hold = (url) => (url.pathname === '/admin/features/vectorize' ? checked : undefined);
  await featureSwitch('Vectorize').click();
  await expect.poll(() => featureSwitch('Images').isDisabled()).toBe(true);
  expect(await featureSwitch('Vectorize').isDisabled()).toBe(false);

  finishCheck();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => featureSwitch('Images').isDisabled()).toBe(false);
}, 30_000);

it('shows the features read-only when a newer CLI saved the record', async () => {
  await installed({ images: true }, { schemaVersion: 99 });
  await page.goto(`${ORIGIN}/admin/features`);
  await page.getByText('Unsupported platform installation schema version: 99.').waitFor();
  await page.getByText('with the latest CLI').waitFor();
  expect(await featureSwitch('Images').isChecked()).toBe(true);
  expect(await featureSwitch('Vectorize').isChecked()).toBe(false);
  expect(await featureSwitch('Images').isDisabled()).toBe(true);
  expect(await featureSwitch('Vectorize').isDisabled()).toBe(true);
  expect(pageErrors).toEqual([]);
}, 30_000);

it('names the command that opens a platform after a killed rollback', async () => {
  const updatedAt = '2026-10-05T00:00:00.000Z';
  await installed(
    { images: true },
    {
      status: 'provisioning',
      operation: {
        id: 'operation',
        action: 'upgrade',
        fromVersion: '1.22.0',
        toVersion: '1.23.0',
        phase: 'complete',
        startedAt: updatedAt,
        updatedAt,
      },
    },
  );
  await page.goto(`${ORIGIN}/admin/features`);
  await page.getByText('A rollback stopped while it waited for deployments').waitFor();
  expect(await page.locator('code').allTextContents()).toEqual(['void platform repair']);
  expect(await featureSwitch('Images').isDisabled()).toBe(true);
}, 30_000);

it('says that Web Search starts again with AI, and can turn it off before that', async () => {
  await installed({ ai: false, webSearch: true });
  await page.goto(`${ORIGIN}/admin/features`);
  const webSearch = featureSwitch('Web Search');
  await row('Web Search')
    .getByText('Saved as on. Web Search starts again when you turn on AI.')
    .waitFor();
  expect(await webSearch.isChecked()).toBe(true);
  // It doesn't work now, so it isn't counted.
  await page.getByText('0 of 4 on').waitFor();

  await featureSwitch('AI').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('It starts Web Search again, which is saved as on.').waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(await savedCapabilities()).toMatchObject({ ai: false, webSearch: true });

  await webSearch.click();
  await dialog.getByText('Web Search doesn’t work now, because AI is off.').waitFor();
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await dialog.waitFor({ state: 'detached' });
  await vi.waitFor(async () => expect(await webSearch.isChecked()).toBe(false));
  expect(await savedCapabilities()).toMatchObject({ ai: false, webSearch: false });

  await featureSwitch('AI').click();
  await dialog.getByText('Turn on AI?').waitFor();
  expect(await dialog.getByText('Web Search').count()).toBe(0);
}, 30_000);

/** What another administrator saves while this page is open. */
async function saveSetting(name: string, on: boolean): Promise<void> {
  await env.db.execute(sql`UPDATE __void_platform_installation SET lifecycle_manifest =
    jsonb_set(lifecycle_manifest, ARRAY['deployment', 'capabilities', ${name}::text], to_jsonb(${on}::boolean))`);
}

it('says that turning off Web Search stops it after someone else turned on AI', async () => {
  await installed({ ai: false, webSearch: true });
  await page.goto(`${ORIGIN}/admin/features`);
  await row('Web Search').getByText('Saved as on.').waitFor();
  await saveSetting('ai', true);

  await featureSwitch('Web Search').click();
  const dialog = page.getByRole('dialog', { name: 'Turn off Web Search?' });
  await dialog.getByText('Projects stop searching the web within about a minute.').waitFor();
  expect(await dialog.getByText('doesn’t work now').count()).toBe(0);
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await dialog.waitFor({ state: 'detached' });
  expect(await savedCapabilities()).toMatchObject({ ai: true, webSearch: false });
}, 30_000);

it('shows what turning off Web Search stops when AI was turned on since the dialog opened', async () => {
  await installed({ ai: false, webSearch: true });
  await page.goto(`${ORIGIN}/admin/features`);
  await featureSwitch('Web Search').click();
  const dialog = page.getByRole('dialog', { name: 'Turn off Web Search?' });
  await dialog.getByText('Web Search doesn’t work now, because AI is off.').waitFor();
  await saveSetting('ai', true);
  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await dialog.getByText('AI is on now, so projects can use Web Search.').waitFor();
  await dialog.getByText('Projects stop searching the web within about a minute.').waitFor();
  expect(await dialog.getByText('because AI is off').count()).toBe(0);
  expect(await savedCapabilities()).toMatchObject({ ai: true, webSearch: true });

  await dialog.getByRole('button', { name: 'Turn off' }).click();
  await dialog.waitFor({ state: 'detached' });
  expect(await savedCapabilities()).toMatchObject({ ai: true, webSearch: false });
}, 30_000);

it('shows Security and its warning as soon as security audits are on, and hides them after', async () => {
  await installed({});
  await saveSecurityPolicy(env, {
    mode: 'all',
    entitlement: { ...freshEntitlement(), ok: false, missing: ['container'] },
  });
  await page.goto(`${ORIGIN}/admin/features`);
  const link = page.getByRole('link', { name: 'Security', exact: true });
  const warning = page.getByText('New deploys are not being scanned.');
  expect([await link.count(), await warning.count()]).toEqual([0, 0]);

  const audits = featureSwitch('Security audits');
  await audits.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect.poll(() => audits.isChecked()).toBe(true);
  await link.waitFor();
  await warning.waitFor();
  // The other pages say the same, while a Worker can still have the setting from before.
  await page.getByRole('link', { name: 'Plans' }).click();
  await page.getByRole('columnheader', { name: 'Security scan cap' }).waitFor();
  await link.click();
  await page.getByRole('heading', { name: 'Security', level: 1 }).waitFor();
  expect(await page.getByText('not installed').count()).toBe(0);
  await warning.waitFor();

  await page.getByRole('link', { name: 'Features' }).click();
  await audits.click();
  await dialog.getByRole('button', { name: 'Turn off', exact: true }).click();
  await expect.poll(() => audits.isChecked()).toBe(false);
  await link.waitFor({ state: 'detached' });
  expect(await warning.count()).toBe(0);
  expect(pageErrors).toEqual([]);
}, 30_000);

it('says what Web Search needs while AI is off', async () => {
  await installed({ ai: false, webSearch: false });
  await page.goto(`${ORIGIN}/admin/features`);
  await row('Web Search').getByText('Needs AI').waitFor();
  expect(await featureSwitch('Web Search').isChecked()).toBe(false);
  await featureSwitch('Web Search').click();
  const note = row('Web Search').getByRole('status');
  await note.waitFor();
  expect(await note.textContent()).toBe(
    'Web Search is a part of AI, which is off. Turn on AI first.',
  );
}, 30_000);

it('says what to turn off before security audits', async () => {
  await installed({ sandbox: true, securityAudits: true });
  await saveSecurityPolicy(env, { publicGate: true, entitlement: freshEntitlement() });
  await page.goto(`${ORIGIN}/admin/features`);
  await featureSwitch('Security audits').click();
  await row('Security audits')
    .getByText('Turn off "Scan before a project goes public" first')
    .waitFor();
  expect(await savedCapabilities()).toMatchObject({ securityAudits: true });
}, 30_000);

it('asks for the name before it stops a feature that live projects use', async () => {
  await installed({ images: true });
  await deployProject('gallery', { images: 'IMAGES' });
  await page.goto(`${ORIGIN}/admin/features`);
  await row('Images').getByText('1 project').waitFor();
  await featureSwitch('Images').click();

  const dialog = page.getByRole('dialog', { name: 'Turn off Images?' });
  await dialog.getByText('gallery').waitFor();
  await dialog.getByText('It stops getting images within about a minute.').waitFor();
  const turnOff = dialog.getByRole('button', { name: 'Turn off' });
  expect(await turnOff.isDisabled()).toBe(true);
  await dialog.getByRole('textbox').fill('image');
  expect(await turnOff.isDisabled()).toBe(true);
  await dialog.getByRole('textbox').fill('images');
  await dialog.getByRole('textbox').press('Enter');
  await dialog.waitFor({ state: 'detached' });

  await expect.poll(() => featureSwitch('Images').isChecked()).toBe(false);
  expect(await savedCapabilities()).toMatchObject({ images: false });
  expect(pageErrors).toEqual([]);
}, 30_000);

it('changes nothing when the dialog is cancelled, and returns to the switch', async () => {
  await installed({ vectorize: true });
  await page.goto(`${ORIGIN}/admin/features`);
  await featureSwitch('Vectorize').press('Space');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  expect(await featureSwitch('Vectorize').isChecked()).toBe(true);
  await expect
    .poll(() => featureSwitch('Vectorize').evaluate((input) => input === document.activeElement))
    .toBe(true);
  expect(await savedCapabilities()).toMatchObject({ vectorize: true });
}, 30_000);

it('keeps the menu open when the page finishes loading', async () => {
  await installed({});
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${ORIGIN}/admin/features`);
  const menu = page.getByRole('button', { name: 'Admin sections' });
  let finishLoading = () => {};
  const loading = new Promise<void>((resolve) => {
    finishLoading = resolve;
  });
  hold = (url) => (url.pathname === '/admin/config/plans' ? loading : undefined);
  await menu.click();
  await page.getByRole('link', { name: 'Plans' }).click();
  await page.getByText('Loading plans…').waitFor({ state: 'attached' });
  expect(await menu.getAttribute('aria-expanded')).toBe('false');

  await menu.click();
  finishLoading();
  await page.getByText('Loading plans…').waitFor({ state: 'detached' });
  expect(await menu.getAttribute('aria-expanded')).toBe('true');
  await expect.poll(() => menu.evaluate((button) => button === document.activeElement)).toBe(true);

  // Another page starts with the menu closed, however it was reached.
  await page.getByRole('link', { name: 'Example' }).click();
  await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
  expect(await menu.getAttribute('aria-expanded')).toBe('false');

  // Also when the page was left with its menu open.
  await page.waitForURL(`${ORIGIN}/admin/`);
  await menu.click();
  await page.goBack();
  await page.getByRole('heading', { name: 'Plans', level: 1 }).waitFor();
  expect(await menu.getAttribute('aria-expanded')).toBe('false');
  await page.waitForURL(`${ORIGIN}/admin/config/plans`);
  await page.goForward();
  await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
  expect(await menu.getAttribute('aria-expanded')).toBe('false');
}, 30_000);
