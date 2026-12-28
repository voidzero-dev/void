import { eq } from 'drizzle-orm';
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
import { removeProjectDomain } from '../../src/project-domain.ts';
import { domains } from '../../src/schema.ts';
import { routeAdminToApp } from './admin-browser.ts';
import {
  clearTables,
  createTestDeployment,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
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
  { subdomains = true, protect = false, signIn = false } = {},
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
  /** The page's requests to change the domain, such as `/domain/continue`. */
  const requests: Array<string> = [];
  page.on('request', (request) => {
    const [change] = new URL(request.url()).pathname.match(/\/domain(\/\w+)?$/) ?? [];
    if (change) {
      requests.push(change);
    }
  });
  await routeAdminToApp(page, {
    ...fixture.bindings,
    ...(signIn ? {} : { DEV_AUTH_BYPASS: 'true' }),
  } as never);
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
    context,
    page,
    requests,
    section,
    answerWith: (next: typeof domain) => {
      domain = next;
    },
    route: async () => JSON.parse((await env.ROUTING.get('previews')) ?? '{}') as object,
  };
}

/** Assign the domain and wait until only the certificate is missing. */
async function assign(page: Page): Promise<void> {
  const section = page.locator('#domain');
  await review(page);
  await section.getByRole('button', { name: 'Assign domain' }).click();
  await section.getByText('Cloudflare is still issuing the certificate').waitFor();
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
    const failure = section.getByRole('alert');
    await failure.waitFor();
    expect(await section.getByRole('listitem').nth(1).getAttribute('data-state')).toBe('failed');
    const text = await failure.textContent();
    expect(text).toContain('The completed steps are saved. Choose Continue');
    // state: failed

    zone.fail = undefined;
    await page.reload();
    await section.getByText('Setup failed', { exact: true }).waitFor();
    expect(await section.textContent()).toContain(text);
    await section.getByRole('button', { name: 'Continue' }).click();
    await section.getByText('Cloudflare is still issuing the certificate').waitFor();
    expect(zone.records).toHaveLength(2);
    expect(zone.routes).toHaveLength(2);
  }, 60_000);

  it('assigns the domain once after a double click', async () => {
    const { zone, page, requests, section } = await openProject();
    await review(page);

    await section.getByRole('button', { name: 'Assign domain' }).dblclick();

    await section.getByText('Cloudflare is still issuing the certificate').waitFor();
    expect(requests).toEqual(['/domain/plan', '/domain', '/domain/continue', '/domain/continue']);
    expect(await section.getByRole('alert').count()).toBe(0);
    expect(zone.writes).toHaveLength(4);
  }, 60_000);

  it('only changes the domain that the page shows', async () => {
    const { page, section } = await openProject();
    await assign(page);
    // An administrator replaces the domain in another tab.
    await env.db
      .update(domains)
      .set({ hostname: 'other-previews.dev' })
      .where(eq(domains.hostname, OWN));

    await section.getByRole('button', { name: 'Remove domain' }).click();
    await section.getByRole('group').getByRole('button', { name: 'Remove domain' }).click();

    const refusal = section.getByRole('alert');
    await refusal.waitFor();
    expect(await refusal.textContent()).toContain(
      `${OWN} is no longer the domain of this project. Reload the page.`,
    );
    expect(await env.db.select({ hostname: domains.hostname }).from(domains)).toEqual([
      { hostname: 'other-previews.dev' },
    ]);
  }, 60_000);

  it('stops the HTTPS check when the session has expired', async () => {
    const { context, page, requests, section, answerWith } = await openProject(
      {},
      { signIn: true },
    );
    await page.clock.install();
    await assign(page);
    answerWith('router');
    await context.clearCookies();
    await page.clock.runFor(15_000);

    const expired = section.getByRole('alert');
    await expired.waitFor();
    expect(await expired.textContent()).toContain('Your session has expired');
    await expired.getByRole('link', { name: 'Sign in again' }).waitFor();
    expect(await section.textContent()).not.toContain('checks again automatically');
    const sent = requests.length;
    await page.clock.runFor(60_000);
    expect(requests).toHaveLength(sent);

    await section.getByRole('button', { name: 'Remove domain' }).click();
    await section.getByRole('group').getByRole('button', { name: 'Remove domain' }).click();
    await expired.waitFor();
    expect(await expired.textContent()).toContain('Your session has expired');
  }, 60_000);

  it('finishes a removal whose response was lost', async () => {
    const { fixture, zone, page, section } = await openProject();
    await assign(page);
    await page.route(
      '**/domain/remove',
      async (route) => {
        await removeProjectDomain(fixture.bindings, env.db, OWN, null);
        await route.abort();
      },
      { times: 1 },
    );
    await section.getByRole('button', { name: 'Remove domain' }).click();
    const confirmation = section.getByRole('group');
    await confirmation.getByRole('button', { name: 'Remove domain' }).click();
    const failure = section.getByRole('alert');
    await failure.waitFor();
    expect(await failure.textContent()).toContain('The domain can’t be removed');

    await confirmation.getByRole('button', { name: 'Remove domain' }).click();

    await section.getByText(`${OWN} was removed`).waitFor();
    expect(await failure.count()).toBe(0);
    expect(zone.records).toEqual([]);
  }, 60_000);

  it('says that the domain can’t be removed during a deployment', async () => {
    const { fixture, page, section } = await openProject();
    await assign(page);
    await createTestDeployment(env.db, fixture.project.id, 'pending');

    await section.getByRole('button', { name: 'Remove domain' }).click();
    await section.getByRole('group').getByRole('button', { name: 'Remove domain' }).click();

    const refusal = section.getByRole('alert');
    await refusal.waitFor();
    expect(await refusal.textContent()).toMatch(/^The domain can’t be removed.*is running/);
  }, 60_000);

  it('moves the focus to what replaced the button', async () => {
    const { page, section } = await openProject();
    const focused = (text: string) =>
      section.locator('h2:focus, h3:focus').filter({ hasText: text }).waitFor();
    await section.getByLabel('Domain', { exact: true }).fill(OWN);
    await page.keyboard.press('Enter');
    await focused(`Assign ${OWN} to previews`);

    await section.getByRole('button', { name: 'Assign domain' }).press('Enter');
    await focused('Project Domain');
    await section.getByText('Cloudflare is still issuing the certificate').waitFor();

    await section.getByRole('button', { name: 'Remove domain' }).press('Enter');
    await focused(`Remove ${OWN} from this project?`);
    await section.getByRole('group').getByRole('button', { name: 'Remove domain' }).press('Enter');
    await focused('Project Domain');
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
