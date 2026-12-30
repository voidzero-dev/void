import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { chromium } from 'playwright';
import type { Browser, Locator, Page } from 'playwright';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vite-plus/test';
import {
  addProjectDomain,
  continueProjectDomain,
  planProjectDomainRemoval,
  removeProjectDomain,
} from '../../src/project-domain.ts';
import { domains, operatorEvents } from '../../src/schema.ts';
import { routeAdminToApp } from './admin-browser.ts';
import {
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { cloudflareZone, OWN } from './project-domain-zone.ts';
import { createSubdomainPlatform } from './project-subdomains-fixture.ts';

/** What the platform's router responds on the domain and on its subdomains. */
const ROUTER = { installationId: 'installation-test', hostname: OWN };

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
  /** Requests of other sections that change the project, such as `/zero-trust`. */
  const otherChanges: Array<string> = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    const [change] = pathname.match(/\/domain(\/\w+)?$/) ?? [];
    if (change) {
      requests.push(change);
    } else if (request.method() === 'POST' && pathname.startsWith('/admin/projects/')) {
      otherChanges.push(pathname);
    }
  });
  let holdResponse: { to: string; until: Promise<void> } | undefined;
  await routeAdminToApp(
    page,
    {
      ...fixture.bindings,
      ...(signIn ? {} : { DEV_AUTH_BYPASS: 'true' }),
    } as never,
    {
      async onResponse(url) {
        if (holdResponse && url.pathname.endsWith(holdResponse.to)) {
          const { until } = holdResponse;
          holdResponse = undefined;
          await until;
        }
      },
    },
  );
  /**
   * What the domain does: no certificate, another server, this platform's router, this router with a
   * redirect from each subdomain to `redirectTo`, a sign-in, or JSON for the domain and for its
   * subdomains.
   */
  let domain:
    | 'none'
    | 'other'
    | 'router'
    | { redirectTo: string }
    | 'sign-in'
    | Record<'domain' | 'subdomain', { installationId: string; hostname: string }> = 'none';
  const isOwn = (url: URL) => url.hostname === OWN || url.hostname.endsWith(`.${OWN}`);
  await page.route(isOwn, (route, request) => {
    if (domain === 'none') {
      return route.abort();
    }
    if (domain === 'other' || domain === 'sign-in') {
      return route.fulfill({ status: domain === 'other' ? 200 : 403 });
    }
    const { hostname } = new URL(request.url());
    const redirectTo =
      typeof domain === 'object' && 'redirectTo' in domain ? domain.redirectTo : null;
    if (redirectTo && hostname !== OWN) {
      return route.fulfill({
        status: 301,
        headers: { 'Access-Control-Allow-Origin': '*', Location: redirectTo },
      });
    }
    const responses =
      typeof domain === 'object' && 'subdomain' in domain
        ? domain
        : { domain: ROUTER, subdomain: ROUTER };
    return route.fulfill({
      json: responses[hostname === OWN ? 'domain' : 'subdomain'],
      headers: { 'Access-Control-Allow-Origin': '*' },
    });
  });
  await page.goto(`http://localhost/admin/projects/${fixture.project.id}`);
  const section = page.locator('#domain');
  return {
    fixture,
    zone,
    context,
    page,
    requests,
    otherChanges,
    section,
    answerWith: (next: typeof domain) => {
      domain = next;
    },
    /** Keep the next response to this request from the page. Returns a function that sends it. */
    holdNextResponse(to: string): () => void {
      let send = () => {};
      holdResponse = {
        to,
        until: new Promise((resolve) => {
          send = resolve;
        }),
      };
      return send;
    },
    route: async () => JSON.parse((await env.ROUTING.get('previews')) ?? '{}') as object,
  };
}

/** Assign the domain to the project, as an administrator does in another tab. */
async function assignInAnotherTab({
  bindings,
}: Pick<Awaited<ReturnType<typeof createSubdomainPlatform>>, 'bindings'>): Promise<void> {
  const assignment = { project: 'previews', hostname: OWN, actorUserId: null };
  const { state } = await addProjectDomain(bindings, env.db, { ...assignment, expected: null });
  await addProjectDomain(bindings, env.db, { ...assignment, expected: state });
}

/** Give the domain to another project, as an administrator does in another tab. */
async function moveDomainTo(projectId: string): Promise<void> {
  await env.db
    .update(domains)
    .set({ id: 'dom_later', project_id: projectId })
    .where(eq(domains.hostname, OWN));
}

/** Runs `work` while the platform writes the next entry of the administrators' audit log. */
function duringNextAuditEntry(work: () => Promise<void>): void {
  const insert = env.db.insert.bind(env.db);
  const spy = vi.spyOn(env.db, 'insert').mockImplementation(((table: typeof operatorEvents) => {
    if (table !== operatorEvents) {
      return insert(table);
    }
    spy.mockRestore();
    return {
      async values(entry: typeof operatorEvents.$inferInsert) {
        await work();
        await insert(table).values(entry);
      },
    };
  }) as never);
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

/**
 * Click twice at the same position, as a double click does while the page changes. Returns the
 * other button or link that was under the pointer for the second click, if any.
 */
async function clickTwice(page: Page, button: Locator, pause: number): Promise<string | null> {
  await button.scrollIntoViewIfNeeded();
  const box = (await button.boundingBox())!;
  const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
  const clicked = await button.elementHandle();
  await page.mouse.click(...at);
  await page.waitForTimeout(pause);
  const other = await page.evaluate(
    ([x, y, first]) => {
      const control = document.elementFromPoint(x, y)?.closest('button:not(:disabled), a');
      return control && control !== first ? control.textContent : null;
    },
    [...at, clicked] as const,
  );
  await page.mouse.click(...at);
  return other;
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
    expect((await refusal.textContent())?.split('DNS Write')).toHaveLength(2);
    expect((await refusal.textContent())?.split('Workers Routes Edit')).toHaveLength(2);
    expect(await refusal.getByRole('link').getAttribute('href')).toContain('dash.cloudflare.com');
    expect(zone.writes).toEqual([]);
    // state: permission

    zone.denied.clear();
    await review(page);
    const assign = section.getByRole('button', { name: 'Assign domain' });
    await assign.waitFor();
    expect(await section.textContent()).toContain(`*.previews.example.app → *.${OWN}`);
    expect(await section.textContent()).toContain(
      `If the app reads the subdomain from the hostname, first deploy a version that accepts both .previews.example.app and .${OWN}.`,
    );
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

  it('says to add the domain to the account when the platform finds no zone for it', async () => {
    const { page, section, zone } = await openProject();
    const answer = zone.answer.bind(zone);
    zone.answer = (url, init) =>
      url.pathname.endsWith('/zones')
        ? Response.json({ success: true, errors: [], result: [] })
        : answer(url, init);
    await review(page);
    const refusal = section.getByRole('alert');
    await refusal.waitFor();
    expect(await refusal.textContent()).toMatch(
      /^Domain not found.* is not an active domain in the platform's Cloudflare account.* Add the domain to the account\./,
    );
    expect(await refusal.textContent()).not.toContain('is missing these permissions');
    expect(await refusal.getByRole('listitem').allTextContents()).toContain('DNS Write');
    // state: zone
  }, 60_000);

  it('fails the HTTPS check if the subdomains redirect to the domain', async () => {
    // Chromium doesn't route the request after a redirect, so a real server has to stand in for the
    // domain.
    const server = createServer((_, response) => {
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.end(JSON.stringify(ROUTER));
    }).listen(0, '127.0.0.1');
    onTestFinished(() => void server.close());
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const { context, page, section, answerWith, route } = await openProject();
    await context.grantPermissions(['local-network-access']);
    await assign(page);
    answerWith({ redirectTo: `http://127.0.0.1:${port}` });
    await page.reload();

    await section.getByText("the response isn't from this Void platform").waitFor();
    // The page repeats the check itself, so nothing runs until then and nobody has to try again.
    expect(await section.locator('li[data-state="retrying"]').textContent()).toContain(
      'waiting for the next check',
    );
    expect(await section.locator('.void-admin-domain-spin').count()).toBe(0);
    expect(await section.textContent()).not.toContain('Try again');

    expect(await route()).toMatchObject({
      subdomains: true,
      projectDomain: { redirectsOldSubdomains: false },
    });
  }, 60_000);

  it('shows the same domain in the details and before a deletion after each change', async () => {
    const { page, section, answerWith } = await openProject();
    const row = (name: string) => page.getByRole('row', { name }).getByRole('cell').last();
    const deletion = page.locator('form[action$="/delete"]');
    const certificate = 'Then delete the certificate for *.previews.example.app in Cloudflare.';
    const shown = async () => ({
      details: (await row('Project Domain').allTextContents()).map((text) => text.trim()),
      custom: (await row('Custom Domain').textContent())?.trim(),
      certificate: (await deletion.getAttribute('data-confirm'))?.includes(certificate),
    });
    await section.getByRole('button', { name: 'Review' }).waitFor();
    expect(await shown()).toEqual({ details: [], custom: '—', certificate: false });

    await assign(page);
    expect(await shown()).toEqual({
      details: [`${OWN} (pending)`],
      custom: '—',
      certificate: true,
    });

    answerWith('router');
    await section.getByText('active', { exact: true }).waitFor();
    expect(await shown()).toEqual({ details: [`${OWN} (active)`], custom: '—', certificate: true });
    await page.reload();
    await section.getByText('active', { exact: true }).waitFor();
    expect(await shown()).toEqual({ details: [`${OWN} (active)`], custom: '—', certificate: true });

    await section.getByRole('button', { name: 'Remove domain' }).click();
    await section.getByRole('group').getByRole('button', { name: 'Remove domain' }).click();
    await section.getByText(`${OWN} was removed`).waitFor();
    expect(await shown()).toEqual({ details: [], custom: '—', certificate: false });
  }, 60_000);

  it('shows the domain as it is now after another page was open', async () => {
    const { page, section, answerWith } = await openProject();
    const visitOwner = async () => {
      await page.locator('a[href^="/admin/users/"]').first().click();
      await page.waitForURL('**/admin/users/*');
      await page.goBack();
      await section.waitFor();
    };
    answerWith('router');
    await review(page);
    await section.getByRole('button', { name: 'Assign domain' }).click();
    await section.getByText('active', { exact: true }).waitFor();
    await visitOwner();
    expect(await section.getByText('active', { exact: true }).count()).toBe(1);

    await section.getByRole('button', { name: 'Remove domain' }).click();
    await section.getByRole('group').getByRole('button', { name: 'Remove domain' }).click();
    await section.getByText(`${OWN} was removed`).waitFor();
    await visitOwner();
    expect(await section.getByRole('button', { name: 'Review' }).count()).toBe(1);
    expect(await page.getByRole('row', { name: 'Project Domain' }).count()).toBe(0);
  }, 60_000);

  it('says that the old subdomains are redirected while the setup runs again', async () => {
    const { page, section, answerWith } = await openProject();
    answerWith('router');
    await review(page);
    await section.getByRole('button', { name: 'Assign domain' }).click();
    await section.getByText('active', { exact: true }).waitFor();
    const [row] = await env.db.select().from(domains);
    await env.db.update(domains).set({ zone_setup: { ...row.zone_setup!, step: 'access' } });
    await page.reload();

    await section.getByRole('button', { name: 'Continue' }).waitFor();

    expect((await section.getByRole('term').allTextContents()).map((term) => term.trim())).toEqual([
      'Subdomains',
      'Redirects',
      'Active since',
    ]);
    expect(await section.getByText('enabled', { exact: true }).count()).toBe(1);
  }, 60_000);

  it('returns the ID of the audit entry with each change', async () => {
    const { page, section, answerWith } = await openProject();
    const entries: Record<string, string | undefined> = {};
    page.on('response', (response) => {
      const change = new URL(response.url()).pathname.match(/\/domain(\/\w+)?$/);
      if (change && response.request().method() === 'POST') {
        entries[change[1] ?? '/assign'] = response.headers()['x-void-audit-id'];
      }
    });
    answerWith('router');
    await review(page);
    await section.getByRole('button', { name: 'Assign domain' }).click();
    await section.getByText('active', { exact: true }).waitFor();
    await section.getByRole('button', { name: 'Remove domain' }).click();
    await section.getByRole('group').getByRole('button', { name: 'Remove domain' }).click();
    await section.getByText(`${OWN} was removed`).waitFor();

    const { '/plan': plan, ...changes } = entries;
    expect(plan).toBeUndefined();
    const saved = await env.db.select().from(operatorEvents);
    expect(Object.keys(changes).sort()).toEqual(['/assign', '/continue', '/remove']);
    for (const id of Object.values(changes)) {
      expect(saved.find((entry) => entry.id === id)?.status).toBe('success');
    }
  }, 60_000);

  it('logs only the check that completes the setup, and waits longer after each failed check', async () => {
    const { page, requests, section, answerWith } = await openProject();
    await page.clock.install();
    await assign(page);
    await page.clock.pauseAt(new Date(Date.now() + 5000));
    const entries = async () => (await env.db.select().from(operatorEvents)).length;
    const before = await entries();
    answerWith('other');
    await page.clock.runFor(15_000);
    await section.getByText("the response isn't from this Void platform").waitFor();

    for (const seconds of [15, 30, 60, 120, 240, 300, 300]) {
      const sent = requests.length;
      await page.clock.runFor((seconds - 1) * 1000);
      expect(requests).toHaveLength(sent);
      const response = page.waitForResponse('**/domain/continue');
      await page.clock.runFor(1000);
      await (await response).finished();
      // The page starts the next wait once it has read the response.
      await page.waitForTimeout(100);
    }
    expect(await entries()).toBe(before);

    answerWith('router');
    await page.clock.runFor(300_000);
    await section.getByText('active', { exact: true }).waitFor();
    expect(await entries()).toBe(before + 1);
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
    expect(text).toContain(
      'The completed steps are saved. The platform tries this step again every hour.',
    );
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
    expect(requests.filter((path) => path !== '/domain/continue')).toEqual([
      '/domain/plan',
      '/domain',
    ]);
    // Two steps, and the first HTTPS check.
    expect(requests).toHaveLength(5);
    expect(await section.getByRole('alert').count()).toBe(0);
    expect(zone.writes).toHaveLength(4);
  }, 60_000);

  describe.each([
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ])('a double click at $width px', (viewport) => {
    /** Each button of the section, and how the page gets there. */
    const buttons: ReadonlyArray<{
      name: string;
      open: (platform: Awaited<ReturnType<typeof openProject>>) => Promise<Locator>;
    }> = [
      {
        name: 'Review',
        open: async ({ section }) => {
          await section.getByLabel('Domain', { exact: true }).fill(OWN);
          return section.getByRole('button', { name: 'Review' });
        },
      },
      {
        name: 'Review after an error',
        open: async ({ page, section, zone }) => {
          zone.denied.add('dns').add('routes');
          await review(page);
          await section.getByRole('alert').waitFor();
          zone.denied.clear();
          return section.getByRole('button', { name: 'Review' });
        },
      },
      {
        name: 'Assign domain',
        open: async ({ page, section }) => {
          await review(page);
          return section.getByRole('button', { name: 'Assign domain' });
        },
      },
      {
        name: 'Cancel the assignment',
        open: async ({ page, section }) => {
          await review(page);
          return section.getByRole('button', { name: 'Cancel' });
        },
      },
      {
        name: 'Continue',
        open: async ({ page, section, zone }) => {
          await review(page);
          zone.fail = { at: 2, applied: false };
          await section.getByRole('button', { name: 'Assign domain' }).click();
          await section.getByRole('alert').waitFor();
          zone.fail = undefined;
          return section.getByRole('button', { name: 'Continue' });
        },
      },
      {
        name: 'Remove domain',
        open: async ({ page, section }) => {
          await assign(page);
          return section.getByRole('button', { name: 'Remove domain' });
        },
      },
      {
        name: 'Remove domain after an error',
        open: async ({ page, section, zone }) => {
          await review(page);
          zone.fail = { at: 2, applied: false };
          await section.getByRole('button', { name: 'Assign domain' }).click();
          await section.getByRole('alert').waitFor();
          zone.fail = undefined;
          return section.getByRole('button', { name: 'Remove domain' });
        },
      },
      {
        name: 'Remove domain in the confirmation',
        open: async ({ page, section }) => {
          await assign(page);
          await section.getByRole('button', { name: 'Remove domain' }).click();
          return section.getByRole('group').getByRole('button', { name: 'Remove domain' });
        },
      },
      {
        name: 'Cancel the removal',
        open: async ({ page, section }) => {
          await assign(page);
          await section.getByRole('button', { name: 'Remove domain' }).click();
          return section.getByRole('button', { name: 'Cancel' });
        },
      },
    ];

    // The Zero Trust section can move under the pointer. Nothing in it deletes anything.
    it.each(buttons)(
      'deletes nothing else: $name',
      async ({ name, open }) => {
        const platform = await openProject({ viewport });
        const { page, requests, otherChanges } = platform;
        const button = await open(platform);

        await clickTwice(page, button, 120);

        await page.waitForTimeout(500);
        expect(otherChanges.filter((path) => path.endsWith('/delete'))).toEqual([]);
        expect(requests.filter((path) => path === '/domain/remove')).toHaveLength(
          name === 'Remove domain in the confirmation' ? 1 : 0,
        );
      },
      60_000,
    );
  });

  it('keeps Continue in place while its request runs', async () => {
    const { page, requests, section, zone, otherChanges } = await openProject();
    await review(page);
    zone.fail = { at: 2, applied: false };
    await section.getByRole('button', { name: 'Assign domain' }).click();
    const failure = section.getByRole('alert');
    await failure.waitFor();
    zone.fail = undefined;
    let respond = () => {};
    const held = new Promise<void>((resolve) => {
      respond = resolve;
    });
    await page.route('**/domain/continue', async (route) => {
      await held;
      await route.fallback();
    });
    const sent = requests.length;
    const button = section.getByRole('button', { name: 'Continue' });
    const before = await button.boundingBox();

    expect(await clickTwice(page, button, 0)).toBeNull();

    expect(await button.boundingBox()).toEqual(before);
    expect(await button.isDisabled()).toBe(true);
    expect(await failure.isVisible()).toBe(true);
    respond();
    await section.getByText('Cloudflare is still issuing the certificate').waitFor();
    // The step, and the first HTTPS check.
    expect(requests.length - sent).toBe(2);
    expect(otherChanges).toEqual([]);
  }, 60_000);

  it('does not remove a later assignment to the same project', async () => {
    const { fixture, page, section } = await openProject();
    await assign(page);
    await moveDomainTo(fixture.project.id);

    await section.getByRole('button', { name: 'Remove domain' }).click();
    await section.getByRole('group').getByRole('button', { name: 'Remove domain' }).click();

    const refusal = section.getByRole('alert');
    await refusal.waitFor();
    expect(await refusal.textContent()).toBe(
      `The project’s domain has changedThe project or its domain ${OWN} is different from what you reviewed. Void changed nothing. Reload the page and review it again.`,
    );
    expect(await env.db.select({ id: domains.id }).from(domains)).toEqual([{ id: 'dom_later' }]);
  }, 60_000);

  it('asks again if the domain became active while the confirmation was open', async () => {
    const { page, section, answerWith } = await openProject();
    await page.clock.install();
    await assign(page);
    const confirmation = section.getByRole('group');
    const confirm = confirmation.getByRole('button', { name: 'Remove domain' });
    await section.getByRole('button', { name: 'Remove domain' }).click();
    const confirmed = await confirmation.textContent();
    expect(confirmed).toContain('*.previews.example.app keeps working.');

    answerWith('router');
    await page.clock.runFor(15_000);
    await section.getByText('active', { exact: true }).waitFor();
    expect(await confirmation.textContent()).toBe(confirmed);
    await confirm.click();

    await section
      .getByText('Void changed nothing. Reload the page and review it again.', { exact: false })
      .waitFor();
    expect(await env.db.select().from(domains)).toHaveLength(1);

    await page.reload();
    await section.getByRole('button', { name: 'Remove domain' }).click();
    expect(await confirmation.textContent()).toContain('It returns 404 until the next deploy');
    await confirm.click();
    await section.getByText(`${OWN} was removed`).waitFor();
  }, 60_000);

  it.each(['Remove domain', 'Continue'] as const)(
    'leaves the domain to a project that gets it while the audit log entry of "%s" is written',
    async (name) => {
      const { fixture, page, section, zone } = await openProject();
      const docs = await createTestProject(env.db, fixture.user.id, 'docs');
      await review(page);
      zone.fail = { at: 0, applied: false };
      await section.getByRole('button', { name: 'Assign domain' }).click();
      await section.getByRole('alert').waitFor();
      zone.fail = undefined;
      const button = section.getByRole('button', { name });
      if (name === 'Remove domain') {
        await button.click();
      }

      duringNextAuditEntry(() => moveDomainTo(docs.id));
      const response = page.waitForResponse(/\/domain\/(continue|remove)$/);
      await (
        name === 'Remove domain' ? section.getByRole('group').getByRole('button', { name }) : button
      ).click();
      await response;

      const [row] = await env.db.select().from(domains).where(eq(domains.hostname, OWN));
      expect(row).toMatchObject({ project_id: docs.id, zone_setup: { step: 'dns' } });
      expect(zone.records).toEqual([]);
      await section.getByText('is different from what you reviewed').waitFor();
    },
    60_000,
  );

  it('shows the current plan when a deployment enabled subdomains after the review', async () => {
    const { fixture, page, section } = await openProject({}, { subdomains: false });
    await review(page);
    const button = section.getByRole('button', { name: 'Assign domain' });
    await button.waitFor();
    await fixture.deploy(true);

    await button.click();

    const refusal = section.getByRole('alert');
    await refusal.waitFor();
    expect(await refusal.textContent()).toMatch(
      /^The domain can’t be assigned.*Review it again\.$/,
    );
    expect(await env.db.select().from(domains)).toEqual([]);
    expect(await section.textContent()).toContain('first deploy a version that accepts both');

    await button.click();
    await section.getByText('Cloudflare is still issuing the certificate').waitFor();
  }, 60_000);

  it('ignores the response to a check of an earlier assignment', async () => {
    const { page, section, answerWith, holdNextResponse } = await openProject(
      {},
      { subdomains: false },
    );
    await page.clock.install();
    await assign(page);
    answerWith('router');
    const sendResponse = holdNextResponse('/domain/continue');
    const checked = page.waitForRequest('**/domain/continue');
    await page.clock.runFor(15_000);
    await checked;
    await vi.waitFor(async () => {
      const [row] = await env.db.select().from(domains);
      expect(row.zone_setup?.step).toBe('done');
    });
    await section.getByRole('button', { name: 'Remove domain' }).click();
    await section.getByRole('group').getByRole('button', { name: 'Remove domain' }).click();
    await section.getByText(`${OWN} was removed`).waitFor();
    answerWith('none');
    await assign(page);

    const received = page.waitForResponse('**/domain/continue');
    sendResponse();
    await received;
    await page.clock.runFor(1000);

    expect(await section.getByText('active', { exact: true }).count()).toBe(0);
    expect(await section.textContent()).toContain('Cloudflare is still issuing the certificate');
  }, 60_000);

  it.each([
    [
      'the subdomain reaches another installation',
      { domain: ROUTER, subdomain: { ...ROUTER, installationId: 'installation-other' } },
    ],
    [
      'the domain reaches another project domain',
      { domain: { ...ROUTER, hostname: 'other-previews.dev' }, subdomain: ROUTER },
    ],
  ])(
    'does not activate the domain of a protected project if %s',
    async (_name, responses) => {
      const { page, section, answerWith, route } = await openProject({}, { protect: true });
      answerWith(responses);
      await review(page);
      await section.getByRole('button', { name: 'Assign domain' }).click();

      const result = section.getByText(/the response isn't from this Void platform|^active$/);
      await result.waitFor();

      expect(await result.textContent()).not.toBe('active');
      expect(await route()).toMatchObject({ projectDomain: { redirectsOldSubdomains: false } });
    },
    60_000,
  );

  it.each(['router', 'none'] as const)(
    'shows a setup that started again, and changes nothing with a check of the earlier one (%s)',
    async (answer) => {
      const { fixture, zone, page, section, answerWith } = await openProject();
      await page.clock.install();
      await assign(page);
      // The DNS step has to create a record again.
      zone.records.pop();
      await assignInAnotherTab(fixture);
      const writes = zone.writes.length;
      const entries = await env.db.select().from(operatorEvents);
      answerWith(answer);
      await page.clock.runFor(15_000);

      const goOn = section.getByRole('button', { name: 'Continue' });
      await goOn.waitFor();
      expect(await section.textContent()).not.toContain('issuing the certificate');
      const reason = section.getByText('The setup started again', { exact: true });
      await reason.waitFor();
      // state: restarted
      expect(zone.writes).toHaveLength(writes);
      expect(await env.db.select().from(operatorEvents)).toHaveLength(entries.length);
      const [row] = await env.db.select().from(domains);
      expect(row.zone_setup).toMatchObject({ revision: 2, step: 'access' });

      answerWith('router');
      await goOn.click();

      await section.getByText('active', { exact: true }).waitFor();
      expect(await reason.count()).toBe(0);
      expect(zone.records).toHaveLength(2);
    },
    60_000,
  );

  it('checks a setup again that started again and also waits for the HTTPS check', async () => {
    const { fixture, page, section, answerWith } = await openProject();
    await page.clock.install();
    await assign(page);
    await assignInAnotherTab(fixture);
    const [row] = await env.db.select().from(domains);
    const run = { assignment: row.id, revision: 2 };
    for (const _step of ['access', 'dns']) {
      await continueProjectDomain(fixture.bindings, env.db, OWN, run);
    }
    const revisions: Array<number> = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/domain/continue')) {
        revisions.push((request.postDataJSON() as { revision: number }).revision);
      }
    });
    answerWith('router');
    await page.clock.runFor(15_000);

    await section.getByText('active', { exact: true }).waitFor();
    expect(revisions).toEqual([1, 2]);
  }, 60_000);

  it('stops waiting for the certificate when another tab removed the domain', async () => {
    const { fixture, page, requests, section } = await openProject();
    await page.clock.install();
    await assign(page);
    const { state } = await planProjectDomainRemoval(fixture.bindings, env.db, OWN);
    await removeProjectDomain(fixture.bindings, env.db, OWN, state, null);
    await page.clock.runFor(15_000);

    const changed = section.getByRole('alert');
    await changed.waitFor();
    expect(await changed.textContent()).toContain('The project’s domain has changed');
    expect(await section.textContent()).not.toContain('issuing the certificate');
    const sent = requests.length;
    await page.clock.runFor(60_000);
    expect(requests).toHaveLength(sent);
  }, 60_000);

  it('keeps waiting for the certificate while the platform does not respond', async () => {
    const { page, section, requests, answerWith } = await openProject();
    await page.clock.install();
    await assign(page);
    await page.route('**/domain/continue', (route) => route.abort(), { times: 1 });
    const sent = requests.length;
    const failed = page.waitForEvent('requestfailed', (request) =>
      request.url().endsWith('/domain/continue'),
    );
    await page.clock.runFor(15_000);
    await failed;
    await page.waitForTimeout(100);

    expect(requests).toHaveLength(sent + 1);
    expect(await section.textContent()).toContain('Cloudflare is still issuing the certificate');
    answerWith('router');
    await page.clock.runFor(15_000);
    await section.getByText('active', { exact: true }).waitFor();
  }, 60_000);

  it('says that the old subdomains return 404 when they were enabled after the assignment', async () => {
    const { fixture, page, section } = await openProject({}, { subdomains: false });
    await assign(page);
    await fixture.deploy(true);
    await page.reload();

    await section.getByRole('button', { name: 'Remove domain' }).click();

    expect(await section.getByRole('group').textContent()).toContain(
      '*.previews.example.app returns 404 until the next deploy or rollback with routing.subdomains.',
    );
    // state: removal-waiting
  }, 60_000);

  it('stops the HTTPS check when the session has expired', async () => {
    const { context, page, requests, section, answerWith } = await openProject(
      {},
      { signIn: true },
    );
    await page.clock.install();
    await assign(page);
    answerWith('router');
    const cookies = await context.cookies();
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

    // The administrator signs in in another tab.
    await context.addCookies(cookies);
    await section.getByRole('button', { name: 'Cancel' }).click();
    await section.getByText('active', { exact: true }).waitFor();
    expect(await expired.count()).toBe(0);
  }, 60_000);

  it('shows the assigned domain after the response to the assignment was lost', async () => {
    const { fixture, page, section } = await openProject();
    await review(page);
    await page.route(
      '**/domain',
      async (route) => {
        await assignInAnotherTab(fixture);
        await route.abort();
      },
      { times: 1 },
    );
    const button = section.getByRole('button', { name: 'Assign domain' });
    await button.click();
    await section.getByText('The change may have been made. Try again.').waitFor();

    await button.click();

    const next = section.getByRole('button', { name: 'Continue' });
    await next.or(section.getByText('Nothing changed')).waitFor();
    expect(await section.getByRole('alert').count()).toBe(0);
    await next.click();
    await section.getByText('Cloudflare is still issuing the certificate').waitFor();
  }, 60_000);

  // Another administrator assigns the domain, and its setup gets this far.
  describe.each([
    {
      setup: { revision: 1, step: 'done', error: null, activatedAt: '2026-01-02T03:04:05.000Z' },
      shown: ['active', 'Active since', 'Redirects'],
      canContinue: false,
    },
    {
      setup: { revision: 1, step: 'https', error: null, activatedAt: null },
      shown: ['waiting for the certificate', 'Redirects once active'],
      canContinue: false,
    },
    {
      setup: { revision: 1, step: 'dns', error: 'Cloudflare refused.', activatedAt: null },
      shown: ['setup failed', 'Redirects once active'],
      canContinue: true,
    },
  ] as const)('a domain that another administrator assigned ($setup.step)', (other) => {
    it.each(['Review', 'Assign domain'])(
      'is shown as it is after "%s"',
      async (name) => {
        const { fixture, page, section } = await openProject();
        const assignElsewhere = async () => {
          await assignInAnotherTab(fixture);
          await env.db.update(domains).set({ zone_setup: other.setup });
        };
        if (name === 'Review') {
          // The page loads its data once more after it opens, and would show the domain then.
          await page.waitForLoadState('networkidle');
          await assignElsewhere();
          await review(page);
        } else {
          await review(page);
          const button = section.getByRole('button', { name });
          await button.waitFor();
          await assignElsewhere();
          await button.click();
        }

        for (const text of other.shown) {
          await section.getByText(text, { exact: true }).waitFor();
        }
        if (other.setup.error) {
          expect(await section.textContent()).toContain(`Setup failed${other.setup.error}`);
        }
        expect(await section.getByRole('button', { name: 'Continue' }).count()).toBe(
          other.canContinue ? 1 : 0,
        );
        expect(await section.getByRole('button', { name: 'Assign domain' }).count()).toBe(0);
        // Looking at the domain runs no step of its setup.
        const [row] = await env.db.select().from(domains);
        expect(row.zone_setup).toEqual(other.setup);
      },
      60_000,
    );
  });

  it('says that no project has the domain when the response to the removal was lost', async () => {
    const { fixture, zone, page, section } = await openProject();
    await assign(page);
    await page.route(
      '**/domain/remove',
      async (route) => {
        const { state } = await planProjectDomainRemoval(fixture.bindings, env.db, OWN);
        await removeProjectDomain(fixture.bindings, env.db, OWN, state, null);
        await route.abort();
      },
      { times: 1 },
    );
    await section.getByRole('button', { name: 'Remove domain' }).click();
    const confirmation = section.getByRole('group');
    await confirmation.getByRole('button', { name: 'Remove domain' }).click();
    const failure = section.getByRole('alert');
    await failure.waitFor();
    expect(await failure.textContent()).toBe(
      'The platform did not respondThe change may have been made. Try again.',
    );

    await confirmation.getByRole('button', { name: 'Remove domain' }).click();

    await section.getByText(`No project uses ${OWN}. Reload the page.`).waitFor();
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
    const button = section.getByRole('button', { name: 'Assign domain' });
    await button.waitFor();
    expect(await section.textContent()).not.toContain('first deploy a version');
    const hostnames = section.locator('dl > div').filter({ hasText: 'Hostnames' });
    expect(await hostnames.locator('code').allTextContents()).toEqual([OWN]);
    await button.click();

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
