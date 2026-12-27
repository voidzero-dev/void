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
import app from '../../src/index.ts';
import {
  addProjectDomain,
  continueProjectDomain,
  continueUnfinishedProjectDomains,
  removeProjectDomain,
} from '../../src/project-domain.ts';
import { reconcileProjectCleanupJobs } from '../../src/provisioning/cleanup.ts';
import { deployments, domains, projectCleanupJobs } from '../../src/schema.ts';
import { reconcileProjectZeroTrust } from '../../src/zero-trust/project.ts';
import {
  clearTables,
  createTestDeployment,
  createTestPreviewProject,
  createTestProject,
  readAllEvents,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { cloudflareZone, OWN, OWN_NAMES, ZONE } from './project-domain-zone.ts';
import { createSubdomainPlatform, FUTURE, NAMES } from './project-subdomains-fixture.ts';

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
});

async function platform(options: Partial<Parameters<typeof createSubdomainPlatform>[1]> = {}) {
  const zone = cloudflareZone();
  const fixture = await createSubdomainPlatform(env, {
    ...options,
    cloudflare: (url, init) => zone.answer(url, init),
  });
  const { bindings } = fixture;
  const add = (dryRun = false) =>
    addProjectDomain(bindings, env.db, { project: 'previews', hostname: OWN, dryRun });
  const finish = async () => {
    while ((await continueProjectDomain(bindings, env.db, OWN)).step !== 'done') {
      // Each call does one step.
    }
  };
  return {
    ...fixture,
    zone,
    add,
    finish,
    async give() {
      await add();
      await finish();
    },
    remove: () => removeProjectDomain(bindings, env.db, OWN),
    async route(key = 'previews') {
      const raw = await env.ROUTING.get(key);
      return raw
        ? (JSON.parse(raw) as {
            version: string;
            subdomains?: boolean;
            ownDomain?: { hostname: string; names: boolean };
            zeroTrust?: { audiences: Array<{ hostname: string; audience: string }> };
          })
        : null;
    },
    row: async () => (await env.db.select().from(domains).where(eq(domains.hostname, OWN)))[0],
  };
}

const RECORDS = [OWN, OWN_NAMES];
const ROUTES = [`${OWN}/*`, `${OWN_NAMES}/*`];
const CREATED = [...RECORDS, ...ROUTES].map((name) => `create ${name}`);

describe('giving a project a domain of its own', () => {
  it('says what it would do and changes nothing', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    const before = await fixture.route();
    fixture.steps.length = 0;

    expect(await fixture.add(true)).toEqual({
      project: { id: fixture.project.id, slug: 'previews', protected: false },
      hostname: OWN,
      forwards: NAMES,
      names: true,
      creates: [
        { kind: 'dns-record', name: OWN },
        { kind: 'dns-record', name: OWN_NAMES },
        { kind: 'route', name: `${OWN}/*` },
        { kind: 'route', name: `${OWN_NAMES}/*` },
      ],
    });

    expect(fixture.steps).toEqual([]);
    expect(fixture.zone.writes).toEqual([]);
    expect(await fixture.row()).toBeUndefined();
    expect(await fixture.route()).toEqual(before);
  });

  it('settles the routes first, then sends traffic to them', async () => {
    const fixture = await platform();
    const live = await fixture.deploy(true);

    await fixture.add();
    expect(await continueProjectDomain(fixture.bindings, env.db, OWN)).toEqual({
      step: 'dns',
      error: null,
    });
    expect(fixture.zone.writes).toEqual([]);
    for (const key of ['previews', `domain:${OWN}`]) {
      const route = await fixture.route(key);
      expect(route).toMatchObject({ version: live, ownDomain: { hostname: OWN, names: true } });
      // An older dispatch would serve the app below the platform address.
      expect(route).not.toHaveProperty('subdomains');
    }

    await fixture.finish();
    expect(fixture.zone.writes).toEqual(CREATED);
    expect(fixture.zone.routes.every(({ script }) => script === DISPATCH)).toBe(true);

    await fixture.give();
    expect(fixture.zone.writes).toEqual(CREATED);
  });

  it.each([true, false])('works before the first deployment (names: %s)', async (names) => {
    const fixture = await platform();
    await fixture.give();
    expect(await fixture.route(`domain:${OWN}`)).toBeNull();

    const live = await fixture.deploy(names);

    for (const key of ['previews', `domain:${OWN}`]) {
      expect(await fixture.route(key)).toMatchObject({
        version: live,
        ownDomain: { hostname: OWN, names },
      });
    }
  });

  it('works on a platform without Zero Trust', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.give();

    expect(await fixture.route(`domain:${OWN}`)).toMatchObject({
      ownDomain: { hostname: OWN, names: true },
    });
    expect(await fixture.route()).not.toHaveProperty('subdomains');
  });

  it('follows a deployment without the setting and a rollback', async () => {
    const fixture = await platform({ worker: true });
    const withNames = await fixture.deploy(true);
    await fixture.give();
    await fixture.deploy(false);
    expect((await fixture.route())?.ownDomain).toEqual({ hostname: OWN, names: false });

    await fixture.rollback(withNames);

    for (const key of ['previews', `domain:${OWN}`]) {
      expect((await fixture.route(key))?.ownDomain).toEqual({ hostname: OWN, names: true });
      expect(await fixture.route(key)).not.toHaveProperty('subdomains');
    }
  });

  it('asks for no certificate, and names the domain to the CLI', async () => {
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
      const { ownDomain: _unknown, ...older } = (await fixture.route(key))!;
      await env.ROUTING.put(key, JSON.stringify({ ...older, subdomains: true }));
    }

    await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id);

    for (const key of ['previews', `domain:${OWN}`]) {
      expect((await fixture.route(key))?.ownDomain).toEqual({ hostname: OWN, names: true });
      expect(await fixture.route(key)).not.toHaveProperty('subdomains');
    }
  });
});

describe('the domain of a protected project', () => {
  it('asks for a sign-in on the domain and its names, with the audience of one application', async () => {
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
    // An old name asks for a sign-in too, before it forwards.
    expect(audience(NAMES)).toBe(audience(OWN));
    expect(fixture.duplicates).toEqual([]);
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

describe('refusals before anything changes', () => {
  async function refusal(fixture: Awaited<ReturnType<typeof platform>>) {
    const refusals = [];
    for (const dryRun of [true, false]) {
      refusals.push(
        await fixture.add(dryRun).then(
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
        "No active domain example-previews.dev in this platform's Cloudflare account, or the platform's runtime token can't read it. Add the domain to the account, then give the token Zone Read, DNS Edit and Workers Routes Write on it.",
    };
    expect(await refusal(fixture)).toMatchObject(expected);

    fixture.zone.denied.clear();
    fixture.zone.status = 'pending';
    expect(await refusal(fixture)).toMatchObject(expected);
  });

  it.each([
    [['dns'], ['DNS Edit']],
    [['routes'], ['Workers Routes Write']],
    [
      ['dns', 'routes'],
      ['DNS Edit', 'Workers Routes Write'],
    ],
  ] as const)('names the missing permission: %j', async (denied, permissions) => {
    const fixture = await platform();
    denied.forEach((permission) => fixture.zone.denied.add(permission));

    expect(await refusal(fixture)).toMatchObject({
      code: 'permission_missing',
      message: `The platform's runtime token can't manage example-previews.dev. Give it ${permissions.join(' and ')} on that domain, then try again.`,
      details: { permissions },
    });
  });

  it('lists what the domain already answers, and leaves mail alone', async () => {
    const fixture = await platform();
    fixture.zone.records.push(
      { id: '1', type: 'MX', name: OWN, content: 'mail.example.org' },
      { id: '2', type: 'TXT', name: `_dmarc.${OWN}`, content: 'v=DMARC1' },
      { id: '3', type: 'A', name: `ssh.${OWN}`, content: '192.0.2.1', proxied: false },
    );
    expect((await fixture.add(true)).creates).toHaveLength(4);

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
    ['the API', 'example.net', { AUTH_REDIRECT_URI: 'https://api.example.net/auth/callback' }],
    ['the dashboard', 'example.net', { DASHBOARD_URL: 'https://example.net' }],
    ['the mail sender', 'example.net', { EMAIL_SENDER_DOMAIN: 'mail.example.net' }],
  ])("never takes the platform's own domain: %s", async (_name, hostname, bindings) => {
    const fixture = await platform({ zeroTrust: false, bindings });

    await expect(
      addProjectDomain(fixture.bindings, env.db, { project: 'previews', hostname, dryRun: true }),
    ).rejects.toMatchObject({ code: 'domain_in_use' });
    // Removing it must not touch the platform's routes either.
    await expect(removeProjectDomain(fixture.bindings, env.db, hostname)).rejects.toMatchObject({
      code: 'domain_in_use',
    });
  });

  it('keeps one project for a domain and one domain for a project', async () => {
    const fixture = await platform();
    const docs = await createTestProject(env.db, fixture.user.id, 'docs');
    await fixture.give();

    const add = (project: string, hostname: string) =>
      addProjectDomain(fixture.bindings, env.db, { project, hostname, dryRun: true });
    await expect(add('docs', OWN)).rejects.toThrow(
      'example-previews.dev belongs to the project previews. Take it away first: void platform domain remove example-previews.dev',
    );
    await expect(add('previews', 'example-other.dev')).rejects.toThrow(
      'previews already has example-previews.dev.',
    );
    // A custom domain below it would answer in its place.
    const custom = await fixture.send('/domains', { hostname: `x.${OWN}` }, undefined, docs);
    expect(custom.status).toBe(409);
    expect(await custom.json()).toMatchObject({ error: 'hostname_in_use' });
  });

  it("refuses a domain above another project's custom domain", async () => {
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

  it('waits for a running deployment, also to take it away', async () => {
    const fixture = await platform();
    const building = await createTestDeployment(env.db, fixture.project.id, 'pending');
    expect(await refusal(fixture)).toMatchObject({
      code: 'deployment_in_progress',
      message: "A deployment or rollback of previews is running. Try again when it's done.",
    });

    await env.db.delete(deployments).where(eq(deployments.id, building.id));
    await fixture.give();
    await createTestDeployment(env.db, fixture.project.id, 'pending');
    await expect(fixture.remove()).rejects.toMatchObject({ code: 'deployment_in_progress' });
    expect(await fixture.row()).toBeDefined();
  });

  it('refuses a private preview', async () => {
    const fixture = await platform({ zeroTrust: false });
    const preview = await createTestPreviewProject(env.db, fixture.user.id, 'preview-abc');

    await expect(
      addProjectDomain(fixture.bindings, env.db, {
        project: preview.id,
        hostname: OWN,
        dryRun: true,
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
        if (applied && at === CREATED.length - 1) {
          // Everything is there, so a lost answer to the last one doesn't matter.
          await fixture.finish();
        } else {
          await expect(fixture.finish()).rejects.toThrow('injected');
          expect((await fixture.row())?.zone_setup).toMatchObject({
            step: 'dns',
            error: expect.stringContaining('injected'),
          });
        }

        fixture.zone.fail = undefined;
        // The hourly job, when nobody opens the page again.
        await continueUnfinishedProjectDomains(fixture.bindings, env.db);

        expect((await fixture.row())?.zone_setup).toEqual({ step: 'done', error: null });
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

    await Promise.allSettled([fixture.finish(), fixture.finish()]);

    expect((await fixture.row())?.zone_setup).toEqual({ step: 'done', error: null });
    expect(fixture.zone.records).toHaveLength(2);
    expect(fixture.zone.routes).toHaveLength(2);
  });

  it('keeps the first step when Access fails, before any DNS', async () => {
    const fixture = await platform();
    await fixture.protect(true);
    await fixture.deploy(true);
    await fixture.add();

    const reached = await fixture.breakAt({ at: 1, applied: true }, fixture.finish);
    expect(reached).toBe(true);

    await fixture.finish();
    expect(fixture.atAccess(OWN_NAMES)).toBe('sign-in');
    expect(fixture.duplicates).toEqual([]);
    expect((await fixture.row())?.zone_setup?.step).toBe('done');
  });
});

describe('taking the domain away', () => {
  it('closes both sites, cleans up, and leaves what is not ours', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.give();
    fixture.zone.records.push({ id: 'mail', type: 'MX', name: OWN, content: 'mail.example.org' });
    fixture.zone.writes.length = 0;

    expect(await fixture.remove()).toEqual({
      hostname: OWN,
      removedFrom: { id: fixture.project.id, slug: 'previews', protected: false },
      forwards: NAMES,
      deleted: { routes: 2, records: 2 },
      unfinished: [],
    });

    expect(await fixture.route(`domain:${OWN}`)).toBeNull();
    const route = await fixture.route();
    expect(route).not.toHaveProperty('ownDomain');
    expect(route).not.toHaveProperty('subdomains');
    expect(fixture.atAccess(NAMES)).toBe('none');
    expect(fixture.zone.records.map(({ id }) => id)).toEqual(['mail']);
    expect(fixture.zone.routes).toEqual([]);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  });

  it('opens the names below the platform address again only after a certificate check', async () => {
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
      unfinished: [expect.stringContaining('DNS and routes: ')],
    });
    expect(await fixture.route(`domain:${OWN}`)).toBeNull();

    fixture.zone.fail = undefined;
    await reconcileProjectCleanupJobs(env.db, fixture.bindings);
    expect(fixture.zone.records).toEqual([]);
    expect(fixture.zone.routes).toEqual([]);
    expect(await env.db.select().from(projectCleanupJobs)).toEqual([]);
  });

  it('is not undone for the next project by an old cleanup job', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.give();
    fixture.zone.denied.add('routes');
    await fixture.remove();
    expect(await env.db.select().from(projectCleanupJobs)).toHaveLength(1);
    fixture.zone.denied.clear();
    await fixture.give();

    await reconcileProjectCleanupJobs(env.db, fixture.bindings);

    expect(fixture.zone.records).toHaveLength(2);
    expect(fixture.zone.routes).toHaveLength(2);
  });
});

describe('a deleted project', () => {
  const deleteProject = (fixture: Awaited<ReturnType<typeof platform>>) =>
    app.fetch(
      new Request(`http://localhost/projects/${fixture.project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${fixture.user.jwt}` },
      }),
      fixture.bindings,
    );

  it('takes its domain with it', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.give();

    expect((await deleteProject(fixture)).status).toBe(200);

    expect(await fixture.route(`domain:${OWN}`)).toBeNull();
    expect(fixture.atAccess(OWN)).toBe('none');
    expect(fixture.zone.records).toEqual([]);
    expect(fixture.zone.routes).toEqual([]);
  });

  it('leaves nothing that the command cannot remove', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.give();
    fixture.zone.denied.add('dns').add('routes');
    expect((await deleteProject(fixture)).status).toBe(200);
    expect(fixture.zone.records).toHaveLength(2);

    fixture.zone.denied.clear();
    expect(await fixture.remove()).toMatchObject({
      removedFrom: null,
      deleted: { routes: 2, records: 2 },
    });
  });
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
    await fixture.give();

    const listed = await (await fixture.send('/domains')).json<Array<{ id: string }>>();
    expect(listed).toEqual([
      expect.objectContaining({ hostname: OWN, status: 'active', zone_id: ZONE }),
    ]);

    const answer = async (method: string, bindings: object = {}) => {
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
    expect(await answer('GET', customDomains)).toEqual({
      error: 'domain_managed_by_platform',
      message:
        'A platform administrator manages example-previews.dev. Ask them about its DNS and certificate.',
    });
    expect(await answer('DELETE', customDomains)).toEqual({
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
