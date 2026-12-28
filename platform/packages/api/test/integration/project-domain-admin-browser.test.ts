import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { routeAdminToApp } from './admin-browser.ts';
import { clearTables, createTestUser, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { cloudflareZone, OWN } from './project-domain-zone.ts';
import { createSubdomainPlatform } from './project-subdomains-fixture.ts';

let env: TestEnv;
let browser: Browser;

beforeAll(async () => {
  env = await setupEnv();
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
  await env.ROUTING.delete('previews');
  await env.ROUTING.delete(`domain:${OWN}`);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The project's page in the admin pages, as an administrator sees it. */
async function openProject(
  options: Parameters<Browser['newContext']>[0] = {},
  { subdomains = true, protect = false } = {},
) {
  const zone = cloudflareZone();
  const fixture = await createSubdomainPlatform(env, {
    cloudflare: (url, init) => zone.answer(url, init),
  });
  if (protect) {
    await fixture.protect(true);
  }
  await fixture.deploy(subdomains);
  const admin = await createTestUser(env.db, 'admin', 'github', undefined, 'free', 'admin');
  const context = await browser.newContext(options);
  await context.addCookies([
    { name: 'admin_token', value: admin.adminJwt, url: 'http://localhost' },
  ]);
  const page = await context.newPage();
  await routeAdminToApp(page, { ...fixture.bindings, DEV_AUTH_BYPASS: 'true' } as never);
  /** What the domain does: no certificate, another server, this platform's router, or a sign-in. */
  let domain: 'none' | 'other' | 'router' | 'sign-in' = 'none';
  const isOwn = (url: URL) => url.hostname === OWN || url.hostname.endsWith(`.${OWN}`);
  await page.route(isOwn, (route) =>
    domain === 'none'
      ? route.abort()
      : domain === 'router'
        ? route.fulfill({
            json: { installationId: 'installation-test', hostname: OWN },
            headers: { 'Access-Control-Allow-Origin': '*' },
          })
        : route.fulfill({ status: domain === 'other' ? 200 : 403 }),
  );
  await page.goto(`http://localhost/admin/projects/${fixture.project.id}`);
  const section = page.locator('#domain');
  return {
    fixture,
    zone,
    page,
    section,
    answerWith: (next: typeof domain) => {
      domain = next;
    },
    route: async () => JSON.parse((await env.ROUTING.get('previews')) ?? '{}') as object,
  };
}

async function review(page: Page): Promise<void> {
  const section = page.locator('#domain');
  await section.getByLabel('Domain', { exact: true }).fill(OWN);
  await section.getByRole('button', { name: 'Review' }).click();
}

describe('the admin page of a separate project domain', () => {
  it('goes from a missing permission to a working domain and back', async () => {
    const { fixture, zone, page, section, answerWith, route } = await openProject();
    await section.getByRole('button', { name: 'Review' }).waitFor();
    // state: none

    zone.denied.add('dns').add('routes');
    await review(page);
    const refusal = section.getByRole('alert');
    await refusal.waitFor();
    expect((await refusal.textContent())?.split('DNS Edit')).toHaveLength(2);
    expect((await refusal.textContent())?.split('Workers Routes Write')).toHaveLength(2);
    expect(await refusal.getByRole('link').getAttribute('href')).toContain('dash.cloudflare.com');
    expect(zone.writes).toEqual([]);
    // state: permission

    zone.denied.clear();
    await review(page);
    const assign = section.getByRole('button', { name: 'Assign domain' });
    await assign.waitFor();
    expect(await section.textContent()).toContain(`*.previews.example.app → *.${OWN}`);
    expect(await section.textContent()).toContain(
      'The old subdomains are redirected once the new domain works over HTTPS.',
    );
    expect(zone.writes).toEqual([]);
    // state: plan

    await assign.click();
    await section.getByText('Cloudflare is still issuing the certificate').waitFor();
    expect(await section.textContent()).toContain(
      'The old subdomains keep working until then. Keep this page open or come back later.',
    );
    expect(zone.writes).toHaveLength(4);
    expect(await route()).toMatchObject({
      subdomains: true,
      projectDomain: { redirectsOldSubdomains: false },
    });
    // state: certificate

    // A response from another server must not redirect the old subdomains.
    answerWith('other');
    await page.reload();
    await section.getByText("the response isn't from this Void platform").waitFor();
    expect(await route()).toMatchObject({
      subdomains: true,
      projectDomain: { redirectsOldSubdomains: false },
    });

    answerWith('router');
    await page.reload();
    await section.getByText('active', { exact: true }).waitFor();
    expect(await route()).toMatchObject({ projectDomain: { redirectsOldSubdomains: true } });
    expect(await route()).not.toHaveProperty('subdomains');
    // state: active

    await section.getByRole('button', { name: 'Remove domain' }).click();
    const confirmation = section.getByRole('group');
    expect(await confirmation.textContent()).toContain(
      '*.previews.example.app is no longer redirected',
    );
    expect(await env.ROUTING.get(`domain:${OWN}`)).not.toBeNull();
    // state: removal

    await confirmation.getByRole('button', { name: 'Remove domain' }).click();
    await section.getByText(`${OWN} was removed`).waitFor();
    expect(await env.ROUTING.get(`domain:${OWN}`)).toBeNull();
    expect(zone.records).toEqual([]);
    expect(fixture.duplicates).toEqual([]);
    // state: removed
  }, 60_000);

  it('shows where a setup stopped and goes on from there', async () => {
    const { zone, page, section } = await openProject();
    await review(page);
    zone.fail = { at: 2, applied: false };
    await section.getByRole('button', { name: 'Assign domain' }).click();
    await section.getByRole('alert').waitFor();
    expect(await section.getByRole('listitem').nth(1).getAttribute('data-state')).toBe('failed');
    // state: failed

    zone.fail = undefined;
    await page.reload();
    await section.getByRole('button', { name: 'Continue' }).click();
    await section.getByText('Cloudflare is still issuing the certificate').waitFor();
    expect(zone.records).toHaveLength(2);
    expect(zone.routes).toHaveLength(2);
  }, 60_000);

  it('explains how to enable subdomains when the live deployment has them disabled', async () => {
    const { page, section, answerWith } = await openProject({}, { subdomains: false });
    answerWith('router');
    await review(page);
    await section.getByRole('button', { name: 'Assign domain' }).click();

    await section.getByText('active', { exact: true }).waitFor();
    expect(await section.textContent()).toContain(
      'To enable them, set routing.subdomains in void.config.ts and deploy the project.',
    );
    // state: setting
  }, 60_000);

  it('finishes for a protected project, whose answer the page cannot read', async () => {
    const { page, section, answerWith, route } = await openProject({}, { protect: true });
    answerWith('sign-in');
    await review(page);
    await section.getByRole('button', { name: 'Assign domain' }).click();

    await section.getByText('active', { exact: true }).waitFor();
    expect(await route()).toMatchObject({ projectDomain: { redirectsOldSubdomains: true } });
  }, 60_000);
});
