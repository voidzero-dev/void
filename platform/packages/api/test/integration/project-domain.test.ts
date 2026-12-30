import { eq } from 'drizzle-orm';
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
import { getPlatformCapabilities } from '../../src/capabilities.ts';
import { deleteDomain, deleteProjectCascade } from '../../src/db.ts';
import app from '../../src/index.ts';
import {
  cancelDatabaseRestore,
  startDatabaseRestore,
} from '../../src/migrations/database-restore.ts';
import { createProjectDomainTraffic } from '../../src/project-domain-traffic.ts';
import {
  addProjectDomain,
  planProjectDomainRemoval,
  removeProjectDomain,
} from '../../src/project-domain.ts';
import { reconcileProjectCleanupJobs } from '../../src/provisioning/cleanup.ts';
import { deployments, domains, projectCleanupJobs } from '../../src/schema.ts';
import { reconcileProjectZeroTrust } from '../../src/zero-trust/project.ts';
import {
  cfError,
  clearTables,
  createTestDeployment,
  createTestPreviewProject,
  createTestProject,
  createTestUser,
  readAllEvents,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  createProjectDomainPlatform,
  endOrWait,
  FROM_PLATFORM,
  operatorApi,
  randomWait,
  runHourly,
  unlockedDeletions,
} from './project-domain-fixture.ts';
import { OWN, OWN_NAMES, ZONE } from './project-domain-zone.ts';
import type { cloudflareZone } from './project-domain-zone.ts';
import { FUTURE, NAMES } from './project-subdomains-fixture.ts';

const PLATFORM_ADDRESS = 'previews.example.app';
const DISPATCH = 'void-dispatch';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
  for (const key of ['previews', 'docs', `domain:${OWN}`]) {
    await env.ROUTING.delete(key);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(unlockedDeletions.splice(0)).toEqual([]);
});

const platform = (options?: Parameters<typeof createProjectDomainPlatform>[1]) =>
  createProjectDomainPlatform(env, options);

const RECORDS = [OWN, OWN_NAMES];
const ROUTES = [`${OWN}/*`, `${OWN_NAMES}/*`];
const CREATED = [...RECORDS, ...ROUTES].map((name) => `create ${name}`);

describe('assigning a domain to a project', () => {
  it('says what it would do and changes nothing', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    const before = await fixture.route();
    fixture.steps.length = 0;

    expect(await fixture.plan()).toEqual({
      project: { id: fixture.project.id, slug: 'previews' },
      hostname: OWN,
      oldSubdomains: NAMES,
      creates: [
        { kind: 'dns-record', name: OWN },
        { kind: 'dns-record', name: OWN_NAMES },
        { kind: 'route', name: `${OWN}/*` },
        { kind: 'route', name: `${OWN_NAMES}/*` },
      ],
      active: false,
      setup: null,
      state: {
        project: fixture.project.id,
        assignment: null,
        protected: false,
        subdomains: true,
        oldSubdomainsServed: true,
      },
    });

    expect(fixture.steps).toEqual([]);
    expect(fixture.zone.writes).toEqual([]);
    expect(await fixture.row()).toBeUndefined();
    expect(await fixture.route()).toEqual(before);
  });

  it('publishes the routes first, then DNS, and redirects after the HTTPS check', async () => {
    const fixture = await platform();
    const live = await fixture.deploy(true);

    await fixture.add();
    expect(await fixture.next()).toEqual({
      revision: 1,
      step: 'dns',
      error: null,
      activatedAt: null,
    });
    expect(fixture.zone.writes).toEqual([]);

    await fixture.settle();
    expect(fixture.zone.writes).toEqual(CREATED);
    expect(fixture.zone.routes.every(({ script }) => script === DISPATCH)).toBe(true);
    // The HTTPS check hasn't passed, so the old subdomains are still served.
    await runHourly(fixture.bindings);
    for (const key of ['previews', `domain:${OWN}`]) {
      expect(await fixture.route(key)).toMatchObject({
        version: live,
        subdomains: true,
        projectDomain: { hostname: OWN, subdomains: true, redirectsOldSubdomains: false },
      });
    }

    expect(await fixture.confirm()).toEqual({
      revision: 1,
      step: 'done',
      error: null,
      activatedAt: expect.any(String),
    });
    for (const key of ['previews', `domain:${OWN}`]) {
      const route = await fixture.route(key);
      expect(route).toMatchObject({
        version: live,
        projectDomain: { hostname: OWN, subdomains: true, redirectsOldSubdomains: true },
      });
      // An older dispatch would serve the app below the platform address.
      expect(route).not.toHaveProperty('subdomains');
    }

    const { activatedAt } = (await fixture.row()).zone_setup!;
    // Running it again creates what is missing and keeps the redirect.
    await fixture.add();
    expect((await fixture.route())?.projectDomain?.redirectsOldSubdomains).toBe(true);
    await fixture.settle();
    expect(fixture.zone.writes).toEqual(CREATED);
    expect((await fixture.row())?.zone_setup).toMatchObject({ step: 'done', activatedAt });
    expect(await fixture.audit()).toEqual([
      { action: 'domain_assigned', details: { hostname: OWN } },
    ]);
  });

  it('does not serve old subdomains without a certificate check while it waits', async () => {
    const fixture = await platform({
      certificate: () => Response.json({ success: true, result: [] }),
    });
    await fixture.add();
    await fixture.settle();

    await fixture.deploy(true);

    expect((await fixture.route())?.projectDomain).toEqual({
      hostname: OWN,
      subdomains: true,
      redirectsOldSubdomains: false,
    });
    expect(await fixture.route()).not.toHaveProperty('subdomains');
  });

  it('does not serve old subdomains again that a deployment disabled while it waits', async () => {
    let certificates: Array<object> = [
      { certificates: [{ status: 'active', hosts: [NAMES], expires_on: FUTURE }] },
    ];
    const fixture = await platform({
      certificate: () => Response.json({ success: true, result: certificates }),
    });
    await fixture.deploy(true);
    await fixture.add();
    await fixture.settle();
    await fixture.deploy(false);
    certificates = [];

    await fixture.deploy(true);

    expect((await fixture.plan()).state.oldSubdomainsServed).toBe(false);
    expect(await fixture.route()).not.toHaveProperty('subdomains');
    await fixture.confirm();
    expect((await fixture.route())?.projectDomain?.redirectsOldSubdomains).toBe(true);
  });

  it.each([true, false])(
    'works before the first deployment (subdomains: %s)',
    async (subdomains) => {
      const fixture = await platform();
      await fixture.give();
      expect(await fixture.route(`domain:${OWN}`)).toBeNull();

      const live = await fixture.deploy(subdomains);

      for (const key of ['previews', `domain:${OWN}`]) {
        expect(await fixture.route(key)).toMatchObject({
          version: live,
          projectDomain: { hostname: OWN, subdomains, redirectsOldSubdomains: true },
        });
      }
    },
  );

  it('works on a platform without Zero Trust', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.give();

    expect(await fixture.route(`domain:${OWN}`)).toMatchObject({
      projectDomain: { hostname: OWN, subdomains: true },
    });
    expect(await fixture.route()).not.toHaveProperty('subdomains');
  });

  it('follows a deployment without the setting and a rollback', async () => {
    const fixture = await platform({ worker: true });
    const withNames = await fixture.deploy(true);
    await fixture.give();
    await fixture.deploy(false);
    expect((await fixture.route())?.projectDomain).toEqual({
      hostname: OWN,
      subdomains: false,
      redirectsOldSubdomains: true,
    });

    await fixture.rollback(withNames);

    for (const key of ['previews', `domain:${OWN}`]) {
      expect((await fixture.route(key))?.projectDomain).toEqual({
        hostname: OWN,
        subdomains: true,
        redirectsOldSubdomains: true,
      });
      expect(await fixture.route(key)).not.toHaveProperty('subdomains');
    }
  });

  it('checks no certificate, and returns the domain to the CLI', async () => {
    const fixture = await platform({
      certificate: () => Response.json({ success: true, result: [] }),
    });
    await fixture.give();
    fixture.zoneReads.length = 0;

    const inspected = await fixture.send('/deploy/subdomains');
    expect(await inspected.json()).toEqual({ hostname: OWN_NAMES });
    await fixture.deploy(true);
    expect(fixture.zoneReads).toEqual([]);
  });

  it('publishes again what an older platform wrote', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.give();
    for (const key of ['previews', `domain:${OWN}`]) {
      const { projectDomain: _unknown, ...older } = (await fixture.route(key))!;
      await env.ROUTING.put(key, JSON.stringify({ ...older, subdomains: true }));
    }

    await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id);

    for (const key of ['previews', `domain:${OWN}`]) {
      expect((await fixture.route(key))?.projectDomain).toEqual({
        hostname: OWN,
        subdomains: true,
        redirectsOldSubdomains: true,
      });
      expect(await fixture.route(key)).not.toHaveProperty('subdomains');
    }
  });
});

describe('the domain of a protected project', () => {
  it('needs a sign-in on the domain and its subdomains, with the audience of one application', async () => {
    const fixture = await platform();
    await fixture.protect(true);
    await fixture.deploy(true);
    await fixture.give();

    expect(fixture.atAccess(OWN)).toBe('sign-in');
    expect(fixture.atAccess(OWN_NAMES)).toBe('sign-in');
    const audiences = (await fixture.route(`domain:${OWN}`))?.zeroTrust?.audiences ?? [];
    const audience = (hostname: string) =>
      audiences.find((entry) => entry.hostname === hostname)?.audience;
    expect(audience(OWN)).toBeDefined();
    expect(audience(OWN_NAMES)).toBe(audience(OWN));
    // An old subdomain needs a sign-in too, before the redirect.
    expect(audience(NAMES)).toBe(audience(OWN));
    expect(fixture.duplicates).toEqual([]);
  });

  it('passes the HTTPS check with a response behind the sign-in when DNS and routes are ours', async () => {
    const fixture = await platform();
    await fixture.protect(true);
    await fixture.deploy(true);
    await fixture.add();
    await fixture.settle();
    const unreadable = { domain: 'unreadable', subdomain: 'unreadable' } as const;
    const [route] = fixture.zone.routes.splice(0, 1);
    await expect(fixture.next(unreadable)).rejects.toMatchObject({ code: 'https_check_failed' });

    fixture.zone.routes.push(route);
    expect(await fixture.next(unreadable)).toMatchObject({
      step: 'done',
      activatedAt: expect.any(String),
    });
  });

  it('is never open while the project asks for a sign-in', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.give();
    const open: Array<string> = [];
    const watched: Array<Promise<void>> = [];
    fixture.watch(() => {
      watched.push(
        (async () => {
          const [own, address] = [await fixture.route(`domain:${OWN}`), await fixture.route()];
          if (address?.zeroTrust && !own?.zeroTrust && fixture.atAccess(OWN) !== 'sign-in') {
            open.push(fixture.steps.join(', '));
          }
        })(),
      );
    });

    await fixture.protect(true);
    await fixture.protect(false);
    await Promise.all(watched);

    expect(open).toEqual([]);
    expect((await fixture.route(`domain:${OWN}`))?.zeroTrust).toBeUndefined();
  });

  it('is refused at the limit of an Access application', async () => {
    const fixture = await platform();
    await fixture.protect(true);
    const { id } = fixture.project;
    await env.db.insert(domains).values(
      Array.from({ length: 99 }, (_, index) => ({
        id: `dom_${index}`,
        project_id: id,
        hostname: `d${index}.example.org`,
        cf_hostname_id: `hostname-${index}`,
        status: 'pending' as const,
      })),
    );
    await expect(fixture.add()).rejects.toMatchObject({ code: 'domain_limit_reached' });

    await env.db.delete(domains).where(eq(domains.id, 'dom_0'));
    await fixture.give();
    expect(fixture.atAccess(OWN_NAMES)).toBe('sign-in');
  });
});

describe('errors before anything changes', () => {
  async function refusal(fixture: Awaited<ReturnType<typeof platform>>) {
    const confirmed = {
      project: fixture.project.id,
      assignment: null,
      protected: false,
      subdomains: false,
      oldSubdomainsServed: false,
    };
    const refusals = [];
    for (const expected of [null, confirmed]) {
      refusals.push(
        await addProjectDomain(fixture.bindings, env.db, {
          project: 'previews',
          hostname: OWN,
          expected,
          actorUserId: null,
        }).then(
          () => null,
          (error: unknown) => error,
        ),
      );
    }
    expect(refusals[0]).toEqual(refusals[1]);
    expect(await fixture.row()).toBeUndefined();
    expect(fixture.zone.writes).toEqual([]);
    return refusals[0];
  }

  it('says what to do about a domain the platform cannot see', async () => {
    const fixture = await platform();
    fixture.zone.denied.add('zone');
    const expected = {
      status: 409,
      code: 'zone_not_found',
      message:
        "example-previews.dev is not an active domain in the platform's Cloudflare account, or the platform's runtime token has no access to it. Add the domain to the account. If Cloudflare is paused for the domain, turn it on again. Then give the token these permissions for the domain: Zone Read, DNS Write, Workers Routes Edit, SSL and Certificates Read.",
    };
    expect(await refusal(fixture)).toMatchObject(expected);

    fixture.zone.denied.clear();
    fixture.zone.status = 'pending';
    expect(await refusal(fixture)).toMatchObject(expected);
  });

  it.each([
    [['dns'], ['DNS Write']],
    [['routes'], ['Workers Routes Edit']],
    [
      ['dns', 'routes'],
      ['DNS Write', 'Workers Routes Edit'],
    ],
  ] as const)('names the missing permission: %j', async (denied, permissions) => {
    const fixture = await platform();
    denied.forEach((permission) => fixture.zone.denied.add(permission));

    expect(await refusal(fixture)).toMatchObject({
      code: 'permission_missing',
      message: `The platform's runtime token is missing permissions for example-previews.dev: ${permissions.join(', ')}. Add them to the token, then try again.`,
      details: { permissions },
    });
  });

  it('does not take a timeout for a permission', async () => {
    const fixture = await platform();
    const { answer } = fixture.zone;
    fixture.zone.answer = (url, init) =>
      init?.method === 'DELETE'
        ? Response.json({ success: false, errors: [] }, { status: 408 })
        : answer(url, init);

    expect(await refusal(fixture)).toMatchObject({ status: 503, code: 'check_failed' });
  });

  it.each([
    {
      broken: 429,
      body: { success: false, errors: [{ code: 971, message: 'Please wait' }] },
      headers: { 'Retry-After': '120' },
      cause: "Cloudflare limits the platform's requests right now",
      wait: ' in about 2 minutes',
    },
    {
      broken: 429,
      body: { success: false, errors: [] },
      cause: "Cloudflare limits the platform's requests right now",
      wait: ' in about 5 minutes',
    },
    {
      broken: 500,
      body: { success: false, errors: [] },
      cause: 'Cloudflare returned HTTP 500',
      wait: '',
    },
    {
      broken: 503,
      body: { success: false, errors: [{ code: 1, message: 'Unavailable.' }] },
      cause: 'Cloudflare returned HTTP 503: Unavailable',
      wait: '',
    },
    { broken: null, body: {}, cause: 'no answer', wait: '' },
  ])(
    'says why Cloudflare could not be asked: $broken $cause',
    async ({ broken, body, headers, cause, wait }) => {
      const fixture = await platform();
      fixture.zone.broken = broken;
      fixture.zone.brokenResponse = { body, headers };

      expect(await refusal(fixture)).toMatchObject({
        status: 503,
        code: 'check_failed',
        message: `example-previews.dev couldn't be checked: ${cause}. Nothing changed. Try again${wait}.`,
      });
    },
  );

  it('asks only for the Worker domains of the zone, because Cloudflare has no pages for them', async () => {
    const fixture = await platform();
    fixture.zone.workersElsewhere = Array.from({ length: 120 }, (_, index) => ({
      hostname: `worker-${index}.example.org`,
      service: 'other',
    }));

    expect((await fixture.plan()).creates).toHaveLength(4);
  });

  it('lists the records that already serve the domain, and ignores mail', async () => {
    const fixture = await platform();
    fixture.zone.records.push(
      { id: '1', type: 'MX', name: OWN, content: 'mail.example.org' },
      { id: '2', type: 'TXT', name: `_dmarc.${OWN}`, content: 'v=DMARC1' },
      { id: '3', type: 'A', name: `ssh.${OWN}`, content: '192.0.2.1', proxied: false },
    );
    expect((await fixture.plan()).creates).toHaveLength(4);

    fixture.zone.records.push(
      { id: '4', type: 'A', name: OWN, content: '192.0.2.10', proxied: false },
      { id: '5', type: 'CNAME', name: `shop.${OWN}`, content: 'shops.example.org', proxied: true },
      { id: '6', type: 'AAAA', name: `docs.${OWN}`, content: '100::', proxied: true },
    );
    fixture.zone.workers.push({ hostname: `docs.${OWN}`, service: 'docs' });
    fixture.zone.routes.push({ id: '7', pattern: `api.${OWN}/*`, script: 'other' });

    expect(await refusal(fixture)).toMatchObject({
      code: 'domain_has_records',
      details: {
        conflicts: [
          { type: 'A', name: OWN, target: '192.0.2.10' },
          { type: 'CNAME', name: `shop.${OWN}`, target: 'shops.example.org' },
          { type: 'Worker', name: `docs.${OWN}`, target: 'docs' },
          { type: 'Route', name: `api.${OWN}/*`, target: 'other' },
        ],
      },
    });
  });

  it.each([
    ['the application domain', 'example.app', {}],
    ['a domain above it', 'app.example.com', { SITE_DOMAIN: 'apps.app.example.com' }],
    [
      "a domain in the platform's zone",
      'previews.example.com',
      {
        SITE_DOMAIN: 'apps.example.com',
        PLATFORM_ZONE: JSON.stringify({ name: 'example.com', dedicated: false }),
      },
    ],
    ['the API', 'example.net', { AUTH_REDIRECT_URI: 'https://api.example.net/auth/callback' }],
    ['the dashboard', 'example.net', { DASHBOARD_URL: 'https://example.net' }],
    ['the mail sender', 'example.net', { EMAIL_SENDER_DOMAIN: 'mail.example.net' }],
  ])("never takes the platform's own domain: %s", async (_name, hostname, bindings) => {
    const fixture = await platform({ zeroTrust: false, bindings });

    await expect(
      addProjectDomain(fixture.bindings, env.db, {
        project: 'previews',
        hostname,
        expected: null,
        actorUserId: null,
      }),
    ).rejects.toMatchObject({ code: 'domain_in_use' });
  });

  it('keeps one project for a domain and one domain for a project', async () => {
    const fixture = await platform();
    const docs = await createTestProject(env.db, fixture.user.id, 'docs');
    await fixture.give();

    const add = (project: string, hostname: string) =>
      addProjectDomain(fixture.bindings, env.db, {
        project,
        hostname,
        expected: null,
        actorUserId: null,
      });
    await expect(add('docs', OWN)).rejects.toThrow(
      'example-previews.dev is already used by the project previews. Remove it first: void platform domain remove example-previews.dev',
    );
    await expect(add('previews', 'example-other.dev')).rejects.toThrow(
      'previews already has example-previews.dev.',
    );
    // A custom domain below it would be served instead.
    const custom = await fixture.send('/domains', { hostname: `x.${OWN}` }, undefined, docs);
    expect(custom.status).toBe(409);
    expect(await custom.json()).toMatchObject({ error: 'hostname_in_use' });
  });

  it("rejects a domain above another project's custom domain", async () => {
    const fixture = await platform();
    const docs = await createTestProject(env.db, fixture.user.id, 'docs');
    await env.db.insert(domains).values({
      id: 'dom_docs',
      project_id: docs.id,
      hostname: `docs.${OWN}`,
      cf_hostname_id: 'hostname-docs',
      status: 'active',
    });

    expect(await refusal(fixture)).toMatchObject({
      code: 'domain_in_use',
      message: expect.stringContaining('overlaps docs.example-previews.dev'),
    });
  });

  it('waits for a running deployment, also to redirect and to remove', async () => {
    const fixture = await platform();
    const building = await createTestDeployment(env.db, fixture.project.id, 'pending');
    expect(await refusal(fixture)).toMatchObject({
      code: 'deployment_in_progress',
      message: `Deployment ${building.id} of previews is running. Try again when it's done. If it's stuck, stop it: void platform deployment cancel ${building.id}. If it still runs 10 minutes later, deploy previews again.`,
    });
    await env.db.update(deployments).set({ status: 'cutover' });
    expect(await refusal(fixture)).toMatchObject({
      message: `Deployment ${building.id} of previews is going live and can't be canceled now. Try again when it's done. If it's stuck, deploy previews again 90 minutes after it began. That completes it or restores the previous deployment.`,
    });
    await env.db
      .update(deployments)
      .set({ source: 'rollback-lease', manifest: '{"targetDeploymentId":"dep_before"}' });
    expect(await refusal(fixture)).toMatchObject({
      message:
        "A rollback of previews to deployment dep_before is running. Try again when it's done. If it's stuck, start the same rollback again 30 minutes after it began.",
    });

    await env.db.delete(deployments).where(eq(deployments.id, building.id));
    const restore = await startDatabaseRestore(env.db, fixture.project.id, 'database');
    expect(await refusal(fixture)).toMatchObject({
      code: 'deployment_in_progress',
      message:
        'The database of previews is being restored. Try again when the restore ends, usually within 10 minutes.',
    });
    await cancelDatabaseRestore(env.db, restore!);
    await fixture.add();
    await fixture.settle();
    await createTestDeployment(env.db, fixture.project.id, 'pending');
    await expect(fixture.confirm()).rejects.toMatchObject({ code: 'deployment_in_progress' });
    expect((await fixture.row())?.zone_setup?.step).toBe('https');
    await expect(fixture.remove()).rejects.toMatchObject({ code: 'deployment_in_progress' });
    expect(await fixture.row()).toBeDefined();
  });

  it('rejects a private preview', async () => {
    const fixture = await platform({ zeroTrust: false });
    const preview = await createTestPreviewProject(env.db, fixture.user.id, 'preview-abc');

    await expect(
      addProjectDomain(fixture.bindings, env.db, {
        project: preview.id,
        hostname: OWN,
        expected: null,
        actorUserId: null,
      }),
    ).rejects.toMatchObject({ code: 'private_preview' });
  });
});

describe('a setup that stops halfway', () => {
  it.each([false, true])(
    'is finished by a second run (after taking effect: %s)',
    async (applied) => {
      for (let at = 0; at < CREATED.length; at += 1) {
        const fixture = await platform({ zeroTrust: false });
        await fixture.deploy(true);
        await fixture.add();
        fixture.zone.fail = { at, applied };
        if (applied && at >= RECORDS.length) {
          // The step lists the routes again after a lost response, and finds the new one.
          await fixture.settle();
        } else {
          // The same text on the open page and after a reload.
          const message = `This step failed: injected ${applied ? 'lost answer' : 'failure'}. The completed steps are saved. The platform tries this step again every hour.`;
          await expect(fixture.settle()).rejects.toThrow(message);
          expect((await fixture.row())?.zone_setup).toMatchObject({ step: 'dns', error: message });
        }

        fixture.zone.fail = undefined;
        // The hourly job, when nobody opens the page again.
        await runHourly(fixture.bindings);

        expect((await fixture.row())?.zone_setup).toMatchObject({ step: 'https', error: null });
        expect(fixture.zone.records.map(({ name }) => name).sort()).toEqual([...RECORDS].sort());
        expect(fixture.zone.routes.map(({ pattern }) => pattern).sort()).toEqual(
          [...ROUTES].sort(),
        );
        await fixture.remove();
        await clearTables(env.db);
        await env.ROUTING.delete('previews');
      }
    },
  );

  it('creates everything once when two runs do it at the same time', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.add();

    await Promise.allSettled([fixture.settle(), fixture.settle()]);
    const [first, second] = await Promise.all([fixture.confirm(), fixture.confirm()]);

    expect(second).toEqual(first);
    expect((await fixture.row())?.zone_setup).toEqual(first);
    expect(fixture.zone.records).toHaveLength(2);
    expect(fixture.zone.routes).toHaveLength(2);
  });

  // PGlite runs one transaction at a time, so only PostgreSQL shows a missing lock or a deadlock.
  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL))(
    'gives the domain to one of two projects that ask for it at the same time',
    async () => {
      for (let round = 0; round < 8; round += 1) {
        const fixture = await platform({ zeroTrust: false, latency: randomWait });
        await createTestProject(env.db, fixture.user.id, 'docs');

        const added = await Promise.allSettled([fixture.add('previews'), fixture.add('docs')]);

        expect(added.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(added.find(({ status }) => status === 'rejected')).toMatchObject({
          reason: { code: 'domain_in_use' },
        });
        await Promise.allSettled([fixture.settle(), fixture.settle()]);
        expect(fixture.zone.records).toHaveLength(2);
        expect(fixture.zone.routes).toHaveLength(2);
        await clearTables(env.db);
      }
    },
  );

  it('says to try again while Cloudflare returns no route for another domain of the project', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    const key = 'domain:www.example.com';
    await env.db.insert(domains).values({
      id: 'dom_www',
      project_id: fixture.project.id,
      hostname: 'www.example.com',
      cf_hostname_id: 'hostname-www',
      status: 'active',
    });
    const route = (await env.ROUTING.get('previews'))!;
    const message =
      "Cloudflare doesn't return the current routing of www.example.com yet. Try again in a minute.";
    await fixture.add();

    await expect(fixture.settle()).rejects.toThrow(message);
    expect((await fixture.row())?.zone_setup).toMatchObject({ step: 'access', error: message });
    await env.ROUTING.put(key, route);
    await fixture.settle();
    await env.ROUTING.delete(key);
    await expect(fixture.confirm()).rejects.toThrow(message);
    await expect(fixture.remove()).rejects.toThrow(message);

    await env.ROUTING.put(key, route);
    await fixture.remove();
    expect(await fixture.row()).toBeUndefined();
    await env.ROUTING.delete(key);
  });

  it('keeps the first step when Access fails, before any DNS', async () => {
    const fixture = await platform();
    await fixture.protect(true);
    await fixture.deploy(true);
    await fixture.add();

    const reached = await fixture.breakAt({ at: 1, applied: true }, fixture.settle);
    expect(reached).toBe(true);

    await fixture.settle();
    expect(fixture.atAccess(OWN_NAMES)).toBe('sign-in');
    expect(fixture.duplicates).toEqual([]);
    expect((await fixture.row())?.zone_setup?.step).toBe('https');
  });

  it.each([false, true])(
    'redirects after a second HTTPS check when a route write breaks (applied: %s)',
    async (applied) => {
      const fixture = await platform();
      await fixture.deploy(true);
      await fixture.add();
      await fixture.settle();

      expect(await fixture.breakAt({ at: 0, applied }, fixture.confirm)).toBe(true);
      await fixture.confirm();

      expect((await fixture.row())?.zone_setup?.step).toBe('done');
      for (const key of ['previews', `domain:${OWN}`]) {
        expect((await fixture.route(key))?.projectDomain?.redirectsOldSubdomains).toBe(true);
      }
    },
  );
});

describe('a domain that is removed during a setup step', () => {
  it.each(['remove', 'deleteProject'] as const)(
    'leaves nothing at Cloudflare after %s',
    async (how) => {
      const fixture = await platform({ zeroTrust: false });
      await fixture.deploy(true);
      await fixture.add();
      await fixture.next();
      let removal: Promise<unknown> | undefined;
      fixture.zone.interrupt = async () => {
        removal = fixture[how]();
      };

      await fixture.next().catch(() => {});
      await removal;
      await fixture.cleanUp();

      expect(fixture.zone.records).toEqual([]);
      expect(fixture.zone.routes).toEqual([]);
      expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
    },
  );

  it('gets nothing from a step that starts after the removal', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.add();
    const removed = await fixture.row();
    await fixture.remove();

    await createProjectDomainTraffic(fixture.bindings, env.db, removed, removed.zone_setup!);

    expect(fixture.zone.writes).toEqual([]);
  });

  it('is cleaned up when Cloudflare handles a request of the step after the removal', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.give();
    const late = { records: [...fixture.zone.records], routes: [...fixture.zone.routes] };
    await fixture.remove();
    fixture.zone.records.push(...late.records);
    fixture.zone.routes.push(...late.routes);

    await fixture.cleanUp();

    expect(fixture.zone.records).toEqual([]);
    expect(fixture.zone.routes).toEqual([]);
  });
});

describe('a domain that is assigned again while Void deletes what it had', () => {
  it.each([
    { by: 'the removal', fails: false },
    { by: 'the removal', fails: true },
    { by: 'the cleanup job', fails: false },
    { by: 'the cleanup job', fails: true },
  ] as const)(
    'has its DNS records and routes after $by (failing halfway: $fails)',
    async ({ by, fails }) => {
      const fixture = await platform({ zeroTrust: false });
      await fixture.deploy(true);
      await fixture.give();
      if (by === 'the cleanup job') {
        fixture.zone.broken = 503;
        await fixture.remove();
        fixture.zone.broken = undefined;
      }
      let again: Promise<unknown> | undefined;
      fixture.zone.interruptAt = 'delete';
      fixture.zone.interrupt = async () => {
        again = fixture.give();
        // The new assignment waits for this deletion, or it is done when the deletion goes on.
        await endOrWait(again);
        if (fails) {
          fixture.zone.fail = { at: fixture.zone.writes.length + 1, applied: true };
        }
      };

      await (by === 'the removal' ? fixture.remove() : fixture.cleanUp());
      await again;
      await fixture.cleanUp();

      expect(new Set(fixture.zone.records.map(({ name }) => name))).toEqual(new Set(RECORDS));
      expect(new Set(fixture.zone.routes.map(({ pattern }) => pattern))).toEqual(new Set(ROUTES));
      expect((await fixture.row()).zone_setup).toMatchObject({ step: 'done' });
    },
  );
});

describe('cleanup jobs of assigned domains', () => {
  it('leave the places of a run to other jobs', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.add();
    await env.db.delete(projectCleanupJobs);
    const ids = Array.from({ length: 50 }, (_, index) => `d${index}.example-previews.dev`);
    await env.db.insert(domains).values(
      ids.map((hostname) => ({
        id: `dom_${hostname}`,
        project_id: fixture.project.id,
        hostname,
        cf_hostname_id: ZONE,
        status: 'active' as const,
        zone_setup: {
          revision: 1,
          step: 'done' as const,
          error: null,
          activatedAt: null,
        },
      })),
    );
    await env.db.insert(projectCleanupJobs).values([
      ...ids.map((hostname) => ({
        project_id: fixture.project.id,
        kind: 'project-domain' as const,
        target: `project-domain:dom_${hostname}`,
        payload: { assignment: `dom_${hostname}`, hostname, zoneId: ZONE },
        next_attempt_at: new Date(0).toISOString(),
      })),
      {
        project_id: 'proj_deleted',
        kind: 'project-domain' as const,
        target: 'project-domain:dom_deleted',
        payload: { assignment: 'dom_deleted', hostname: 'deleted.dev', zoneId: ZONE },
        next_attempt_at: new Date(1000).toISOString(),
      },
    ]);

    await reconcileProjectCleanupJobs(env.db, fixture.bindings);

    const left = await env.db.select().from(projectCleanupJobs);
    expect(left).toHaveLength(50);
    expect(left.map((job) => job.project_id)).not.toContain('proj_deleted');
  });
});

/** Runs `work` before the next transaction. */
function beforeNextTransaction(work: () => Promise<unknown>) {
  const run = env.db.transaction.bind(env.db);
  vi.spyOn(env.db, 'transaction').mockImplementationOnce(async (...args) => {
    await work();
    return run(...args);
  });
}

describe('a change that no longer matches what the administrator confirmed', () => {
  const ADD = 'projects/previews/domain';
  const REMOVE = `project-domains/${OWN}/remove`;
  const CONTINUE = `project-domains/${OWN}/continue`;
  const changed = { status: 409, body: { error: 'preview_changed' } };

  it('does not remove the domain of another project', async () => {
    const fixture = await platform({ zeroTrust: false });
    const request = await operatorApi(env, fixture);
    await fixture.give();
    const { body: confirmed } = await request(REMOVE, { dryRun: true });
    expect(confirmed).toMatchObject({ removedFrom: { slug: 'previews' } });
    // Another administrator gives the domain to another project.
    await fixture.remove();
    const docs = await createTestProject(env.db, fixture.user.id, 'docs');
    await fixture.add('docs');

    expect(await request(REMOVE, { expected: confirmed.state })).toMatchObject(changed);

    expect(await fixture.row()).toMatchObject({ project_id: docs.id });
    // Reviewing it again is enough.
    const { body: again } = await request(REMOVE, { dryRun: true });
    expect(again).toMatchObject({ removedFrom: { slug: 'docs' } });
    expect(await request(REMOVE, { expected: again.state })).toMatchObject({ status: 200 });
  });

  it('does not remove the domain of a project that got it while the removal starts', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.give();
    const docs = await createTestProject(env.db, fixture.user.id, 'docs');
    const { state } = await planProjectDomainRemoval(fixture.bindings, env.db, OWN);
    beforeNextTransaction(async () => {
      await fixture.remove();
      await fixture.add('docs');
    });

    await expect(
      removeProjectDomain(fixture.bindings, env.db, OWN, state, null),
    ).rejects.toMatchObject({ code: 'preview_changed' });

    expect(await fixture.row()).toMatchObject({ project_id: docs.id });
  });

  it('does not remove or continue a later assignment to the same project', async () => {
    const fixture = await platform({ zeroTrust: false });
    const request = await operatorApi(env, fixture);
    await fixture.add();
    const { body: confirmed } = await request(REMOVE, { dryRun: true });
    const { assignment } = Object(confirmed.state) as { assignment?: string };
    await fixture.remove();
    await fixture.add();

    expect(await request(REMOVE, { expected: confirmed.state })).toMatchObject(changed);
    expect(await request(CONTINUE, { assignment, revision: 1 })).toMatchObject(changed);

    expect((await fixture.row())?.zone_setup).toMatchObject({ step: 'access' });
  });

  it('does not remove a domain whose removal now stops serving the old subdomains', async () => {
    const fixture = await platform({ zeroTrust: false });
    const request = await operatorApi(env, fixture);
    await fixture.deploy(true);
    await fixture.add();
    await fixture.settle();
    const { body: confirmed } = await request(REMOVE, { dryRun: true });
    expect(confirmed.state).toMatchObject({ oldSubdomainsServed: true });
    await fixture.confirm();

    expect(await request(REMOVE, { expected: confirmed.state })).toMatchObject(changed);

    expect(await fixture.row()).toBeDefined();
  });

  it('does not redirect subdomains that a deployment enabled after the review', async () => {
    const fixture = await platform({ zeroTrust: false });
    const request = await operatorApi(env, fixture);
    await fixture.deploy(false);
    const { body: confirmed } = await request(ADD, { hostname: OWN, dryRun: true });
    expect(confirmed.state).toMatchObject({ subdomains: false });
    await fixture.deploy(true);

    const plan = { hostname: OWN, expected: confirmed.state };
    expect(await request(ADD, plan)).toMatchObject(changed);

    expect(await fixture.row()).toBeUndefined();
    const { body: again } = await request(ADD, { hostname: OWN, dryRun: true });
    expect(await request(ADD, { hostname: OWN, expected: again.state })).toMatchObject({
      status: 200,
      body: { state: { assignment: expect.any(String), subdomains: true } },
    });
  });

  it('does not assign a domain to a project whose protection changed', async () => {
    const fixture = await platform();
    const request = await operatorApi(env, fixture);
    const { body: confirmed } = await request(ADD, { hostname: OWN, dryRun: true });
    await fixture.protect(true);

    const plan = { hostname: OWN, expected: confirmed.state };
    expect(await request(ADD, plan)).toMatchObject(changed);

    expect(await fixture.row()).toBeUndefined();
  });

  it('removes a domain after the protection of its project changed', async () => {
    const fixture = await platform();
    const request = await operatorApi(env, fixture);
    await fixture.give();
    const { body: confirmed } = await request(REMOVE, { dryRun: true });
    await fixture.protect(true);

    expect(await request(REMOVE, { expected: confirmed.state })).toMatchObject({
      status: 200,
      body: { removedFrom: { slug: 'previews' } },
    });

    expect(await fixture.row()).toBeUndefined();
  });

  it.each([
    ['assign', ADD, { hostname: OWN }],
    ['assign with null', ADD, { hostname: OWN, expected: null }],
    ['remove', REMOVE, {}],
    ['remove with null', REMOVE, { expected: null }],
    ['continue', CONTINUE, {}],
    ['continue without a revision', CONTINUE, { assignment: 'dom_123' }],
  ])('needs to know what was confirmed: %s', async (_name, path, body) => {
    const fixture = await platform({ zeroTrust: false });
    const request = await operatorApi(env, fixture);

    expect(await request(path, body)).toMatchObject({
      status: 400,
      body: { error: 'invalid_argument' },
    });
  });

  it('says that no project has the domain when a removal runs again', async () => {
    const fixture = await platform({ zeroTrust: false });
    const request = await operatorApi(env, fixture);
    await fixture.give();
    const { body: confirmed } = await request(REMOVE, { dryRun: true });
    const removal = { expected: confirmed.state };

    expect(await request(REMOVE, removal)).toMatchObject({ status: 200 });
    for (const again of [removal, { dryRun: true }]) {
      expect(await request(REMOVE, again)).toMatchObject({
        status: 404,
        body: { error: 'domain_not_found', message: 'No project uses example-previews.dev.' },
      });
    }
  });
});

describe('the HTTPS check', () => {
  const RESPONSES = {
    right: FROM_PLATFORM,
    'wrong hostname': { ...FROM_PLATFORM, hostname: 'example-other.dev' },
    'wrong installation': { ...FROM_PLATFORM, installationId: 'installation-other' },
    unreadable: 'unreadable',
  } as const;
  type ResponseKind = keyof typeof RESPONSES;

  // For each response of the domain, what the check says for each response of its subdomain.
  const BEHIND_SIGN_IN: Record<ResponseKind, Record<ResponseKind, 'passes' | 'fails'>> = {
    right: {
      right: 'passes',
      'wrong hostname': 'fails',
      'wrong installation': 'fails',
      unreadable: 'passes',
    },
    'wrong hostname': {
      right: 'fails',
      'wrong hostname': 'fails',
      'wrong installation': 'fails',
      unreadable: 'fails',
    },
    'wrong installation': {
      right: 'fails',
      'wrong hostname': 'fails',
      'wrong installation': 'fails',
      unreadable: 'fails',
    },
    unreadable: {
      right: 'passes',
      'wrong hostname': 'fails',
      'wrong installation': 'fails',
      unreadable: 'passes',
    },
  };
  const kinds = Object.keys(RESPONSES) as Array<ResponseKind>;
  const cases = kinds.flatMap((domain) =>
    kinds.map((subdomain) => ({
      domain,
      subdomain,
      behindSignIn: BEHIND_SIGN_IN[domain][subdomain],
    })),
  );

  // Its DNS records and Workers routes are right, so a check that uses them always passes.
  it.each(cases)(
    '$behindSignIn for a protected project: domain $domain, subdomain $subdomain',
    async ({ domain, subdomain, behindSignIn }) => {
      const fixture = await platform();
      await fixture.protect(true);
      await fixture.deploy(true);
      await fixture.add();
      await fixture.settle();

      const checked = fixture.next({ domain: RESPONSES[domain], subdomain: RESPONSES[subdomain] });

      if (behindSignIn === 'passes') {
        expect(await checked).toMatchObject({ step: 'done' });
      } else {
        await expect(checked).rejects.toMatchObject({ code: 'https_check_failed' });
        expect((await fixture.row())?.zone_setup).toMatchObject({ step: 'https', error: null });
      }
    },
  );

  it('needs two right responses for a public project with a deployment', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.add();
    await fixture.settle();

    for (const { domain, subdomain } of cases.slice(1)) {
      await expect(
        fixture.next({ domain: RESPONSES[domain], subdomain: RESPONSES[subdomain] }),
      ).rejects.toMatchObject({ code: 'https_check_failed' });
    }
    expect(await fixture.route()).toMatchObject({ subdomains: true });

    expect(await fixture.confirm()).toMatchObject({ step: 'done' });
  });
});

it('accepts a space after the domain in every request of the operator API', async () => {
  const fixture = await platform({ zeroTrust: false });
  const request = await operatorApi(env, fixture);
  const path = `project-domains/${encodeURIComponent(`${OWN} `)}`;

  const { body: plan } = await request('projects/previews/domain', {
    hostname: `${OWN} `,
    dryRun: true,
  });
  await request('projects/previews/domain', { hostname: `${OWN} `, expected: plan.state });
  const { assignment } = (await planProjectDomainRemoval(fixture.bindings, env.db, OWN)).state;

  expect(await request(`${path}/continue`, { assignment, revision: 1 })).toMatchObject({
    status: 200,
    body: { domain: { hostname: OWN, setup: { step: 'dns' } } },
  });
  expect(await request(`${path}/remove`, { dryRun: true })).toMatchObject({
    body: { target: { hostname: OWN }, removedFrom: { slug: 'previews' } },
  });
});

describe('the HTTPS check of the operator API', () => {
  it.each([{ status: 'ok' }, 'ok', null, []])(
    'says that another server answers with JSON: %j',
    async (json) => {
      const fixture = await platform({ zeroTrust: false });
      await fixture.add();
      await fixture.settle();
      const request = await operatorApi(env, fixture);

      expect(
        await request(`project-domains/${OWN}/continue`, {
          assignment: (await fixture.row()).id,
          revision: 1,
          responses: { domain: json, subdomain: json },
        }),
      ).toMatchObject({
        status: 409,
        body: { message: expect.stringContaining("the response isn't from this Void platform") },
      });
    },
  );
});

describe('a domain that changed at Cloudflare', () => {
  it('is set up again with its new zone', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.give();
    fixture.zone.id = 'b'.repeat(32);
    fixture.zone.records.length = 0;
    fixture.zone.routes.length = 0;

    await fixture.add();
    await fixture.settle();

    expect(fixture.zone.records).toHaveLength(2);
    expect(fixture.zone.routes).toHaveLength(2);
    // The new zone has another certificate.
    expect((await fixture.row()).zone_setup).toMatchObject({ step: 'https', activatedAt: null });
    await fixture.confirm();
    expect((await fixture.route())?.projectDomain?.redirectsOldSubdomains).toBe(true);
    expect(await fixture.remove()).toMatchObject({ deleted: { routes: 2, records: 2 } });
  });

  it('keeps a route that an administrator gave to another Worker during the removal', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.give();
    const [first, second] = fixture.zone.routes;
    // Right after the first route is deleted, so after the routes were listed.
    const splice = fixture.zone.routes.splice.bind(fixture.zone.routes);
    vi.spyOn(fixture.zone.routes, 'splice').mockImplementationOnce((start, count) => {
      second.script = 'other';
      return splice(start, count ?? 0);
    });

    expect(await fixture.remove()).toMatchObject({ deleted: { routes: 1, records: 2 } });
    expect(fixture.zone.routes).toEqual([{ ...second, script: 'other' }]);
    expect(fixture.zone.writes).toContain(`delete ${first.pattern}`);
  });

  it('is removed without its zone', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.give();
    fixture.zone.id = 'b'.repeat(32);

    expect(await fixture.remove()).toMatchObject({
      deleted: { routes: 0, records: 0 },
      unfinished: [],
    });
    await fixture.cleanUp();
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  });

  it('names the records that were added after the domain was assigned', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.add();
    await fixture.next();
    fixture.zone.records.push({
      id: '1',
      type: 'CNAME',
      name: `shop.${OWN}`,
      content: 'shops.example.org',
      proxied: true,
    });

    await expect(fixture.next()).rejects.toMatchObject({
      status: 409,
      code: 'domain_has_records',
      details: {
        conflicts: [{ type: 'CNAME', name: `shop.${OWN}`, target: 'shops.example.org' }],
      },
    });

    expect((await fixture.row())?.zone_setup).toMatchObject({
      step: 'dns',
      error: expect.stringContaining(`CNAME shop.${OWN} shops.example.org`),
    });
    expect(fixture.zone.writes).toEqual([]);
  });

  it.each([
    [
      'route',
      (zone: ReturnType<typeof cloudflareZone>) => {
        zone.routes.push({ id: 'theirs', pattern: `${OWN}/*`, script: 'shop' });
      },
      { type: 'Route', name: `${OWN}/*`, target: 'shop' },
    ],
    [
      'record',
      (zone: ReturnType<typeof cloudflareZone>) => {
        zone.records.push({ id: '1', type: 'AAAA', name: OWN, content: '2001:db8::1' });
      },
      { type: 'AAAA', name: OWN, target: '2001:db8::1' },
    ],
  ])(
    'names a %s that someone created after the zone was read, instead of only that Cloudflare rejects ours',
    async (_name, createTheirs, conflict) => {
      const fixture = await platform({ zeroTrust: false });
      await fixture.add();
      await fixture.next();
      fixture.zone.interrupt = async () => createTheirs(fixture.zone);

      await expect(fixture.next()).rejects.toMatchObject({
        status: 409,
        code: 'domain_has_records',
        details: { conflicts: [conflict] },
      });

      const { type, name, target } = conflict;
      expect((await fixture.row())?.zone_setup).toMatchObject({
        step: 'dns',
        error: expect.stringContaining(`${type} ${name} ${target}`),
      });
    },
  );

  it('names a permission that the token lost after the domain was assigned', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.add();
    await fixture.next();
    fixture.zone.denied.add('routes');

    await expect(fixture.next()).rejects.toMatchObject({
      code: 'permission_missing',
      details: { permissions: ['Workers Routes Edit'] },
    });
  });
});

// The tests do what an older platform version does. It doesn't know the domain's fields.
/** The domain of the fixture and others, all with the DNS step left. */
async function unfinishedDomains(fixture: Awaited<ReturnType<typeof platform>>, count: number) {
  await fixture.deploy(true);
  await fixture.add();
  const assigned = await fixture.row();
  const zone_setup = { ...assigned.zone_setup!, step: 'dns' as const };
  await env.db.update(domains).set({ zone_setup }).where(eq(domains.hostname, OWN));
  const owner = await createTestUser(env.db, 'others');
  for (let index = 1; index < count; index++) {
    const { id: project_id } = await createTestProject(env.db, owner.id, `other-${index}`);
    await env.db.insert(domains).values({
      ...assigned,
      id: `dom_other_${index}`,
      project_id,
      hostname: `other-${index}-previews.dev`,
      zone_setup,
    });
  }
}

it.each([
  // Three reads, the write, and three reads because the write can have worked.
  [500, 3 * 7],
  [403, 150],
])('limits the hourly job when Cloudflare returns %i for each write', async (code, most) => {
  const fixture = await platform({ zeroTrust: false });
  await unfinishedDomains(fixture, 30);
  const answer = fixture.zone.answer.bind(fixture.zone);
  vi.spyOn(fixture.zone, 'answer').mockImplementation((url, init) =>
    init?.method === 'POST' ? cfError('Failed', code) : answer(url, init),
  );
  const requests = vi.spyOn(globalThis, 'fetch');

  await fixture.hourly();
  expect(requests.mock.calls.length).toBeGreaterThan(3);
  expect(requests.mock.calls.length).toBeLessThanOrEqual(most);
});

it('does nothing more for domains after the cleanup of a project domain got a 429', async () => {
  const fixture = await platform({ zeroTrust: false });
  await unfinishedDomains(fixture, 2);
  await env.db.insert(projectCleanupJobs).values({
    project_id: fixture.project.id,
    kind: 'project-domain',
    target: 'project-domain:gone',
    payload: { assignment: 'gone', hostname: 'gone-previews.dev', zoneId: ZONE },
    next_attempt_at: new Date(0).toISOString(),
  });
  fixture.zone.broken = 429;
  const requests = vi.spyOn(globalThis, 'fetch');

  await fixture.hourly();
  // The cleanup lists the Workers routes first.
  expect(requests.mock.calls).toHaveLength(1);
  // The run ended, so nothing is wrong with the domains.
  expect((await fixture.row()).zone_setup).toMatchObject({ step: 'dns', error: null });
});

it('continues a setup when the cleanups before it keep failing', async () => {
  const fixture = await platform({ zeroTrust: false });
  await unfinishedDomains(fixture, 1);
  await env.db.insert(projectCleanupJobs).values(
    Array.from({ length: 5 }, (_, index) => ({
      project_id: fixture.project.id,
      kind: 'project-domain' as const,
      target: `project-domain:gone-${index}`,
      payload: { assignment: `gone-${index}`, hostname: 'gone-previews.dev', zoneId: 'gone' },
      next_attempt_at: new Date(0).toISOString(),
    })),
  );
  const answer = fixture.zone.answer.bind(fixture.zone);
  vi.spyOn(fixture.zone, 'answer').mockImplementation((url, init) =>
    url.pathname.includes('/zones/gone') ? cfError('Failed', 500) : answer(url, init),
  );

  await fixture.hourly();
  const failed = await env.db.select().from(projectCleanupJobs);
  expect(failed.filter((job) => job.last_error !== null).length).toBeGreaterThanOrEqual(3);
  expect((await fixture.row()).zone_setup).toMatchObject({ step: 'https' });
});

it('stops the hourly job at a rate limit, without another request', async () => {
  const fixture = await platform({ zeroTrust: false });
  await unfinishedDomains(fixture, 2);
  fixture.zone.broken = 429;
  const requests = vi.spyOn(globalThis, 'fetch');

  await fixture.hourly();
  // The three reads of the first domain's DNS step, which start together.
  const paths = requests.mock.calls.map(([input]) =>
    new URL(input instanceof Request ? input.url : String(input)).pathname.split('/').at(-1),
  );
  expect(paths).toHaveLength(3);
  expect(new Set(paths)).toEqual(new Set(['dns_records', 'domains', 'routes']));
});

it('sends no other request after a rate limit on a new DNS record', async () => {
  const fixture = await platform({ zeroTrust: false });
  const answer = fixture.zone.answer.bind(fixture.zone);
  vi.spyOn(fixture.zone, 'answer').mockImplementation((url, init) =>
    init?.method === 'POST' ? new Response('Slow down', { status: 429 }) : answer(url, init),
  );
  await fixture.add();
  const domain = await fixture.row();
  const requests = vi.spyOn(globalThis, 'fetch');

  await expect(
    createProjectDomainTraffic(fixture.bindings, env.db, domain, domain.zone_setup!),
  ).rejects.toMatchObject({ status: 429 });
  // Three reads and the new record.
  expect(requests.mock.calls).toHaveLength(4);
});

describe('the hourly job after a rollback to an older platform', () => {
  async function dropDomainFields() {
    for (const key of ['previews', `domain:${OWN}`]) {
      const { projectDomain: _unknown, ...older } = JSON.parse(
        (await env.ROUTING.get(key))!,
      ) as Record<string, unknown>;
      await env.ROUTING.put(key, JSON.stringify({ ...older, subdomains: true }));
    }
  }

  it.each([true, false])(
    'publishes the redirect again after a deploy there (Zero Trust: %s)',
    async (zeroTrust) => {
      const fixture = await platform({ zeroTrust });
      await fixture.deploy(true);
      await fixture.give();
      await dropDomainFields();

      await fixture.hourly();

      for (const key of ['previews', `domain:${OWN}`]) {
        expect((await fixture.route(key))?.projectDomain).toEqual({
          hostname: OWN,
          subdomains: true,
          redirectsOldSubdomains: true,
        });
        expect(await fixture.route(key)).not.toHaveProperty('subdomains');
      }
    },
  );

  it('publishes the domain again while it waits for its certificate', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.add();
    await fixture.settle();
    await dropDomainFields();

    await fixture.hourly();

    expect((await fixture.route(`domain:${OWN}`))?.projectDomain).toEqual({
      hostname: OWN,
      subdomains: true,
      redirectsOldSubdomains: false,
    });
  });

  it.each([true, false])(
    'adds the subdomains to Access again (protected: %s)',
    async (protectedProject) => {
      const fixture = await platform({ zeroTrust: false });
      await fixture.configure('public', true);
      await fixture.protect(protectedProject);
      await fixture.deploy(true);
      await fixture.give();
      const expected = protectedProject ? 'sign-in' : 'open';
      expect(fixture.atAccess(OWN_NAMES)).toBe(expected);
      for (const application of fixture.applications.values()) {
        application.destinations = (application.destinations as Array<{ uri: string }>).filter(
          ({ uri }) => uri !== OWN_NAMES,
        );
      }

      await fixture.hourly();

      expect(fixture.atAccess(OWN_NAMES)).toBe(expected);
    },
  );

  it('stops the redirect of a domain that was deleted there', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.give();
    await deleteDomain(env.db, (await fixture.row()).id);
    await env.ROUTING.delete(`domain:${OWN}`);

    await fixture.cleanUp();

    expect(await fixture.route()).not.toHaveProperty('projectDomain');
    expect(await fixture.route()).not.toHaveProperty('subdomains');
    expect(fixture.zone.records).toEqual([]);
    expect(fixture.zone.routes).toEqual([]);
  });

  it('cleans up after a project that was deleted there', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.give();
    await deleteProjectCascade(env.db, fixture.project.id);

    await fixture.cleanUp();

    expect(fixture.zone.records).toEqual([]);
    expect(fixture.zone.routes).toEqual([]);
  });

  it('changes nothing when everything is right', async () => {
    const fixture = await platform();
    await fixture.protect(true);
    await fixture.deploy(true);
    await fixture.give();

    const changes = await fixture.record(async () => {
      await fixture.cleanUp();
      await fixture.hourly();
    });

    expect(changes).toEqual([]);
    expect(await env.db.select().from(projectCleanupJobs)).toHaveLength(1);
    expect(fixture.zone.writes).toEqual(CREATED);
  });
});

describe('a domain that is removed while a deployment starts', () => {
  it.each(['deploy', 'rollback'] as const)(
    'does not serve subdomains without a certificate check (%s)',
    async (how) => {
      const fixture = await platform({
        worker: true,
        zeroTrust: false,
        certificate: () => Response.json({ success: true, result: [] }),
      });
      await fixture.give();
      const earlier = await fixture.deploy(true);
      await fixture.deploy(true);
      // After the certificate check.
      beforeNextTransaction(fixture.remove);

      await expect(
        how === 'deploy' ? fixture.deploy(true) : fixture.rollback(earlier),
      ).rejects.toThrow(
        'The domain or the live deployment of previews changed while this was starting',
      );

      expect(await fixture.row()).toBeUndefined();
      expect(await fixture.route()).not.toHaveProperty('subdomains');
    },
  );
});

describe('removing the domain', () => {
  it('serves the old subdomains again when the redirect was only half published', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.add();
    await fixture.settle();
    const put = env.ROUTING.put.bind(env.ROUTING) as (...args: Array<unknown>) => Promise<void>;
    const spy = vi.spyOn(env.ROUTING, 'put').mockImplementation(async (...args: Array<unknown>) => {
      if (args[0] === `domain:${OWN}`) {
        throw new TypeError('injected failure');
      }
      await put(...args);
    });
    await expect(fixture.confirm()).rejects.toThrow('injected failure');
    spy.mockRestore();
    expect((await fixture.route())?.projectDomain?.redirectsOldSubdomains).toBe(true);

    expect(await fixture.remove()).toMatchObject({ oldSubdomainsServed: true });

    expect((await fixture.route())?.subdomains).toBe(true);
  });

  it('stops serving both, cleans up, and keeps what is not ours', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.give();
    fixture.zone.records.push({ id: 'mail', type: 'MX', name: OWN, content: 'mail.example.org' });
    fixture.zone.writes.length = 0;

    expect(await fixture.remove()).toEqual({
      hostname: OWN,
      removedFrom: { id: fixture.project.id, slug: 'previews' },
      oldSubdomains: NAMES,
      oldSubdomainsServed: false,
      deleted: { routes: 2, records: 2 },
      unfinished: [],
    });

    expect(await fixture.route(`domain:${OWN}`)).toBeNull();
    const route = await fixture.route();
    expect(route).not.toHaveProperty('projectDomain');
    expect(route).not.toHaveProperty('subdomains');
    expect(fixture.atAccess(NAMES)).toBe('none');
    expect(fixture.zone.records.map(({ id }) => id)).toEqual(['mail']);
    expect(fixture.zone.routes).toEqual([]);
    await fixture.cleanUp();
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
    expect(await fixture.audit()).toHaveLength(2);
    expect((await fixture.audit())[0]).toEqual({
      action: 'domain_removed',
      details: { hostname: OWN },
    });
  });

  it('keeps serving the old subdomains when they were never redirected', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.add();
    await fixture.settle();

    expect(await fixture.remove()).toMatchObject({ oldSubdomainsServed: true, unfinished: [] });

    expect(await fixture.route(`domain:${OWN}`)).toBeNull();
    expect(await fixture.route()).toMatchObject({ subdomains: true });
    expect(fixture.atAccess(NAMES)).toBe('open');
    expect((await fixture.live())?.manifest).toContain('"subdomains":true');
    expect((await fixture.audit())[0]).toEqual({
      action: 'domain_removed',
      details: { hostname: OWN },
    });
  });

  it('checks the certificate on a rollback to a deployment that still has the setting', async () => {
    let certificates: Array<object> = [];
    const fixture = await platform({
      worker: true,
      certificate: () => Response.json({ success: true, result: certificates }),
    });
    await fixture.give();
    const earlier = await fixture.deploy(true);
    await fixture.deploy(true);
    await fixture.remove();

    await expect(fixture.rollback(earlier)).rejects.toThrow(
      'No certificate covers *.previews.example.app',
    );
    expect(await fixture.route()).not.toHaveProperty('subdomains');

    certificates = [{ certificates: [{ status: 'active', hosts: [NAMES], expires_on: FUTURE }] }];
    await fixture.rollback(earlier);
    expect(await fixture.route()).toMatchObject({ version: earlier, subdomains: true });
  });

  it('serves the old subdomains again only after a certificate check', async () => {
    let certificates: Array<object> = [];
    const fixture = await platform({
      certificate: () => Response.json({ success: true, result: certificates }),
    });
    await fixture.give();
    await fixture.deploy(true);
    await fixture.remove();

    // The same build again: neither the check nor the publication may be skipped.
    await expect(fixture.deploy(true)).rejects.toThrow(
      'No certificate covers *.previews.example.app',
    );
    await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id);
    expect(await fixture.route()).not.toHaveProperty('subdomains');

    certificates = [{ certificates: [{ status: 'active', hosts: [NAMES], expires_on: FUTURE }] }];
    await fixture.deploy(true);
    expect((await fixture.route())?.subdomains).toBe(true);
    expect(fixture.atAccess(NAMES)).toBe('open');
  });

  it.each([0, 1, 2, 3])('leaves what Cloudflare refused to the cleanup job: %i', async (at) => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.give();
    fixture.zone.writes.length = 0;
    fixture.zone.fail = { at, applied: false };

    expect(await fixture.remove()).toMatchObject({
      deleted: null,
      unfinished: [expect.stringContaining('DNS records and Workers routes: ')],
    });
    expect(await fixture.route(`domain:${OWN}`)).toBeNull();

    fixture.zone.fail = undefined;
    await fixture.cleanUp();
    expect(fixture.zone.records).toEqual([]);
    expect(fixture.zone.routes).toEqual([]);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  });

  it('is not undone for the next project by an old cleanup job', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.give();
    fixture.zone.denied.add('routes');
    await fixture.remove();
    fixture.zone.denied.clear();
    await fixture.give();

    await fixture.cleanUp();

    expect(fixture.zone.records).toHaveLength(2);
    expect(fixture.zone.routes).toHaveLength(2);
  });
});

describe('the old subdomains in the result of a removal', () => {
  it.each([
    { subdomains: true, oldSubdomains: NAMES },
    { subdomains: false, oldSubdomains: null },
  ])('are $oldSubdomains with routing.subdomains $subdomains', async (setting) => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(setting.subdomains);
    await fixture.give();
    expect(await fixture.plan()).toMatchObject({ active: true, creates: [] });

    const plan = await planProjectDomainRemoval(fixture.bindings, env.db, OWN);
    const removal = await fixture.remove();

    expect(plan.oldSubdomains).toBe(setting.oldSubdomains);
    expect(removal.oldSubdomains).toBe(setting.oldSubdomains);
  });
});

describe('a deleted project', () => {
  it('takes its domain with it', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.give();

    expect((await fixture.deleteProject()).status).toBe(200);

    expect(await fixture.route(`domain:${OWN}`)).toBeNull();
    expect(fixture.atAccess(OWN)).toBe('none');
    expect(fixture.zone.records).toEqual([]);
    expect(fixture.zone.routes).toEqual([]);
  });

  it("queues no route deletion in the platform's own zone", async () => {
    const fixture = await platform({
      zeroTrust: false,
      bindings: { PLATFORM_ZONE: JSON.stringify({ name: 'example.app', dedicated: false }) },
    });
    await fixture.give();

    expect((await fixture.deleteProject()).status).toBe(200);

    const jobs = await env.db.select({ kind: projectCleanupJobs.kind }).from(projectCleanupJobs);
    expect(jobs).not.toContainEqual({ kind: 'custom-domain-route' });
    expect(fixture.zone.routes).toEqual([]);
  });

  it('leaves what Cloudflare refused to the cleanup job', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.give();
    fixture.zone.denied.add('dns').add('routes');
    expect((await fixture.deleteProject()).status).toBe(200);
    expect(fixture.zone.records).toHaveLength(2);

    fixture.zone.denied.clear();
    await fixture.cleanUp();

    expect(fixture.zone.records).toEqual([]);
    expect(fixture.zone.routes).toEqual([]);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  });

  it.each([true, false])(
    'loses its domain when its deletion stopped halfway (Zero Trust: %s)',
    async (zeroTrust) => {
      const fixture = await platform({ zeroTrust });
      await fixture.deploy(true);
      await fixture.give();
      const remove = env.ROUTING.delete.bind(env.ROUTING);
      const spy = vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key) => {
        if (key === `domain:${OWN}`) {
          throw new TypeError('injected failure');
        }
        await remove(key);
      });
      expect((await fixture.deleteProject()).status).toBe(500);
      spy.mockRestore();
      expect(await fixture.route()).toBeNull();

      expect(await fixture.remove()).toEqual({
        hostname: OWN,
        removedFrom: { id: fixture.project.id, slug: 'previews' },
        oldSubdomains: null,
        oldSubdomainsServed: false,
        deleted: { routes: 2, records: 2 },
        unfinished: [],
      });

      expect(await fixture.route()).toBeNull();
      expect(await fixture.route(`domain:${OWN}`)).toBeNull();
      expect((await fixture.deleteProject()).status).toBe(200);
      expect(fixture.atAccess(OWN)).toBe('none');
    },
  );
});

describe('the domain in the project API', () => {
  it('is listed, and only an administrator can remove it', async () => {
    const fixture = await platform({
      zeroTrust: false,
      bindings: {
        PLATFORM_CAPABILITIES: JSON.stringify({
          ...getPlatformCapabilities({}),
          customDomains: false,
        }),
      },
    });
    expect((await fixture.send('/domains')).status).toBe(501);
    await fixture.add();
    await fixture.settle();
    expect(await (await fixture.send('/domains')).json()).toEqual([
      expect.objectContaining({ hostname: OWN, status: 'pending', subdomains: false }),
    ]);
    await fixture.deploy(true);
    await fixture.confirm();

    const listed = await (await fixture.send('/domains')).json<Array<{ id: string }>>();
    expect(listed).toEqual([
      expect.objectContaining({
        hostname: OWN,
        status: 'active',
        project_domain: true,
        subdomains: true,
      }),
    ]);
    // For administrators only: the zone ID, and the last error, which can contain DNS records.
    for (const field of ['cf_hostname_id', 'zone_setup']) {
      expect(listed[0]).not.toHaveProperty(field);
    }

    const request = async (method: string, bindings: object = {}) => {
      const response = await app.fetch(
        new Request(`http://localhost/projects/${fixture.project.id}/domains/${listed[0].id}`, {
          method,
          headers: { Authorization: `Bearer ${fixture.user.jwt}` },
        }),
        { ...fixture.bindings, ...bindings },
      );
      return response.json();
    };
    const customDomains = { PLATFORM_CAPABILITIES: undefined };
    expect(await request('GET', customDomains)).toEqual({
      error: 'domain_managed_by_platform',
      message:
        'A platform administrator manages example-previews.dev. Ask them about its DNS and certificate.',
    });
    expect(await request('DELETE', customDomains)).toEqual({
      error: 'domain_managed_by_platform',
      message:
        'A platform administrator manages example-previews.dev. Ask them to run: void platform domain remove example-previews.dev',
    });
    expect(await fixture.row()).toBeDefined();
  });
});

describe("a redirect from the project's own platform address", () => {
  it.each([false, true])(
    'is accepted without adding it as a domain (protected: %s)',
    async (protect) => {
      const fixture = await platform();
      if (protect) {
        await fixture.protect(true);
      }
      const deployWithRule = async (host: string) => {
        const body = fixture.deployBody(false);
        const rule = {
          source: '/*',
          host,
          destination: 'https://example-app.dev/:splat',
          status: 307,
        };
        const response = await fixture.send('/deploy', {
          ...body,
          manifest: { ...body.manifest, redirectRules: [rule] },
        });
        return { rule, last: (await readAllEvents(response)).at(-1) };
      };

      const { rule, last } = await deployWithRule(PLATFORM_ADDRESS);
      expect(last).toMatchObject({ event: 'done' });
      expect(await fixture.route()).toMatchObject({ redirectRules: [rule] });

      expect((await deployWithRule('other.example.app')).last).toMatchObject({
        event: 'error',
        message: expect.stringContaining(
          'routing rule host not bound to project: other.example.app',
        ),
      });
    },
  );
});
