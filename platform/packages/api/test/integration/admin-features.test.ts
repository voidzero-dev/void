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
let answerCloudflare: (url: URL, method: string) => Response;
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
    SITE_DOMAIN: 'example.app',
    ROUTING: new MemoryKVNamespace() as unknown as KVNamespace,
    SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace,
  };
  adminJwt = (await createTestUser(env.db, 'mira', 'github', undefined, 'free', 'admin')).adminJwt;
  answerCloudflare = () => cfSuccess([]);
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    return answerCloudflare(new URL(request.url), request.method);
  });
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
      platformVersion: '1.22.0',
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
  await featureSwitch('AI Search').click();
  const aiSearch = row('AI Search');
  await aiSearch.getByText('Needs a permission').waitFor();

  // The permission is added, and the account has a service token that keeps AI Search off.
  answerCloudflare = (url) => cfSuccess(url.pathname.endsWith('/tokens') ? [{ id: 'token' }] : []);
  await aiSearch.getByRole('button', { name: 'Check again' }).click();
  await aiSearch.getByText('has an AI Search service token').waitFor();
  await aiSearch.getByText('Needs a permission').waitFor({ state: 'detached' });
  expect(await aiSearch.getByRole('status').count()).toBe(1);
  await page.reload();
  await featureSwitch('AI Search').waitFor();
  expect(await aiSearch.getByRole('status').count()).toBe(0);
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

it('shows Web Search as off while AI is off, and says what it needs', async () => {
  await installed({ ai: false, webSearch: true });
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

it('shows which steps of custom domains are done, and turns them on after the last one', async () => {
  await installed({});
  let hasRecord = false;
  let hasEdit = false;
  let isActive = false;
  answerCloudflare = (url, method) => {
    if (url.hostname === 'cloudflare-dns.com') {
      const isA = url.searchParams.get('type') === 'A';
      return Response.json({ Status: 0, Answer: hasRecord && isA ? [{ type: 1, data: '1' }] : [] });
    }
    if (url.pathname.endsWith('/fallback_origin')) {
      isActive ||= method === 'PUT';
      return isActive
        ? cfSuccess({ origin: 'cname.example.app', status: 'active' })
        : cfError('Not found', 404);
    }
    return hasEdit ? cfSuccess([]) : cfError('Forbidden', 403, 10_000);
  };

  await page.goto(`${ORIGIN}/admin/features`);
  await row('Custom domains').getByText('0 of 4 steps').waitFor();
  await row('Custom domains').getByRole('link', { name: 'Continue' }).click();
  await page.getByRole('heading', { name: 'Custom domains', level: 1 }).waitFor();
  const step = page.locator('[aria-current="step"]');
  await step.getByRole('heading', { name: 'Allow it on the platform’s token' }).waitFor();
  expect(await step.getByLabel('Missing').count()).toBeGreaterThan(0);
  expect(await featureSwitch('Custom domains').isDisabled()).toBe(true);

  hasEdit = true;
  await step.getByRole('button', { name: 'Check again' }).click();
  await step.getByRole('heading', { name: 'Add one DNS record' }).waitFor();
  await step.getByText('Your turn').waitFor();
  expect(await featureSwitch('Custom domains').isDisabled()).toBe(true);

  hasRecord = true;
  await step.getByRole('button', { name: 'Check again' }).click();
  await step.getByRole('heading', { name: 'Turn on' }).waitFor();
  await featureSwitch('Custom domains').click();
  await expect.poll(() => featureSwitch('Custom domains').isChecked()).toBe(true);
  expect(isActive).toBe(true);
  expect(await savedCapabilities()).toMatchObject({ customDomains: true });

  await featureSwitch('Custom domains').click();
  const dialog = page.getByRole('dialog', { name: 'Turn off Custom domains?' });
  await dialog.getByRole('button', { name: 'Turn off', exact: true }).click();
  await expect.poll(() => featureSwitch('Custom domains').isChecked()).toBe(false);
  expect(pageErrors).toEqual([]);
}, 30_000);

it('names the other fallback origin of the zone on the last step', async () => {
  await installed({});
  answerCloudflare = (url) =>
    url.hostname === 'cloudflare-dns.com'
      ? Response.json({ Status: 0, Answer: [{ type: 1, data: '1' }] })
      : cfSuccess(
          url.pathname.endsWith('/fallback_origin')
            ? { origin: 'shops.example.app', status: 'active' }
            : [],
        );
  await page.goto(`${ORIGIN}/admin/features/custom-domains`);
  await page.getByText('The zone already has the fallback origin shops.example.app.').waitFor();
  await featureSwitch('Custom domains').click();
  await expect.poll(() => featureSwitch('Custom domains').isEnabled()).toBe(true);
  expect(await savedCapabilities()).toMatchObject({ customDomains: false });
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
