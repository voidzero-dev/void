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
async function openProject(options: Parameters<Browser['newContext']>[0] = {}) {
  const zone = cloudflareZone();
  const fixture = await createSubdomainPlatform(env, {
    cloudflare: (url, init) => zone.answer(url, init),
  });
  await fixture.deploy(true);
  const admin = await createTestUser(env.db, 'admin', 'github', undefined, 'free', 'admin');
  const context = await browser.newContext(options);
  await context.addCookies([
    { name: 'admin_token', value: admin.adminJwt, url: 'http://localhost' },
  ]);
  const page = await context.newPage();
  await routeAdminToApp(page, { ...fixture.bindings, DEV_AUTH_BYPASS: 'true' } as never);
  let certificate = false;
  const isOwn = (url: URL) => url.hostname === OWN || url.hostname.endsWith(`.${OWN}`);
  await page.route(isOwn, (route) =>
    certificate ? route.fulfill({ status: 403 }) : route.abort(),
  );
  await page.goto(`http://localhost/admin/projects/${fixture.project.id}`);
  const section = page.locator('#domain');
  return {
    fixture,
    zone,
    page,
    section,
    issueCertificate: () => {
      certificate = true;
    },
  };
}

async function review(page: Page): Promise<void> {
  const section = page.locator('#domain');
  await section.getByLabel('Domain', { exact: true }).fill(OWN);
  await section.getByRole('button', { name: 'Review' }).click();
}

describe("the admin page of a project's own domain", () => {
  it('goes from a missing permission to a working domain and back', async () => {
    const { fixture, zone, page, section, issueCertificate } = await openProject();
    await section.getByRole('button', { name: 'Review' }).waitFor();
    // state: none

    zone.denied.add('dns').add('routes');
    await review(page);
    const refusal = section.getByRole('alert');
    await refusal.waitFor();
    expect(await refusal.textContent()).toContain('DNS Edit');
    expect(await refusal.textContent()).toContain('Workers Routes Write');
    expect(await refusal.getByRole('link').getAttribute('href')).toContain('dash.cloudflare.com');
    expect(zone.writes).toEqual([]);
    // state: permission

    zone.denied.clear();
    await review(page);
    const give = section.getByRole('button', { name: 'Give this domain to previews' });
    await give.waitFor();
    expect(await section.textContent()).toContain('*.previews.example.app');
    expect(zone.writes).toEqual([]);
    // state: plan

    await give.click();
    await section.getByText('Cloudflare is still issuing the certificate').waitFor();
    expect(zone.writes).toHaveLength(4);
    // state: certificate

    issueCertificate();
    await page.reload();
    await section.getByText('active', { exact: true }).waitFor();
    // state: active

    await section.getByRole('button', { name: 'Take the domain away' }).click();
    const confirmation = section.getByRole('group');
    expect(await confirmation.textContent()).toContain('*.previews.example.app stops forwarding');
    expect(await env.ROUTING.get(`domain:${OWN}`)).not.toBeNull();
    // state: removal

    await confirmation.getByRole('button', { name: 'Take it away' }).click();
    await section.getByText(`${OWN} was taken away`).waitFor();
    expect(await env.ROUTING.get(`domain:${OWN}`)).toBeNull();
    expect(zone.records).toEqual([]);
    expect(fixture.duplicates).toEqual([]);
    // state: removed
  }, 60_000);

  it('shows where a setup stopped and goes on from there', async () => {
    const { zone, page, section } = await openProject();
    await review(page);
    zone.fail = { at: 2, applied: false };
    await section.getByRole('button', { name: 'Give this domain to previews' }).click();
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
});
