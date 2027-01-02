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
import { getProjectDomain } from '../../src/db.ts';
import { deployments, domains, projectCleanupJobs } from '../../src/schema.ts';
import {
  clearTables,
  createTestDeployment,
  createTestProject,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  createProjectDomainPlatform,
  endOrWait,
  FROM_PLATFORM,
  operatorDomains,
  randomWait,
  removeOnOlderPlatform,
  unlockedDeletions,
} from './project-domain-fixture.ts';
import { OWN, OWN_NAMES } from './project-domain-zone.ts';
import { dieInCutover, NAMES } from './project-subdomains-fixture.ts';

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

const UNREADABLE = { domain: 'unreadable', subdomain: 'unreadable' } as const;
const RESPONSES = { domain: FROM_PLATFORM, subdomain: FROM_PLATFORM };

/** A platform, and the operator API that an administrator uses for its domains. */
async function platform(options?: Parameters<typeof createProjectDomainPlatform>[1]) {
  const fixture = await createProjectDomainPlatform(env, options);
  return { ...fixture, ...(await operatorDomains(env, fixture)) };
}

const traffic = (fixture: Awaited<ReturnType<typeof platform>>) => ({
  records: fixture.zone.records.map(({ name }) => name).sort(),
  routes: fixture.zone.routes.map(({ pattern }) => pattern).sort(),
});
const COMPLETE = {
  records: [OWN_NAMES, OWN].sort(),
  routes: [`${OWN_NAMES}/*`, `${OWN}/*`].sort(),
};

describe('work for a setup that started again', () => {
  it('does not complete the new setup with the HTTPS check of the earlier one', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    const earlier = await fixture.assign('previews', { confirms: false });
    // Someone deletes a record, and an administrator assigns the domain again to repair it.
    fixture.zone.records.splice(0, 1);
    const current = await fixture.assign('previews', { confirms: false });
    expect(traffic(fixture)).toEqual(COMPLETE);

    const wrong = { ...FROM_PLATFORM, installationId: 'installation-other' };
    for (const responses of [RESPONSES, { domain: wrong, subdomain: wrong }]) {
      expect(await fixture.confirmAssignment(earlier, responses)).toMatchObject({
        status: 200,
        body: {
          domain: { setup: { step: 'https', activatedAt: null, revision: current.revision } },
        },
      });
    }

    expect(await fixture.route()).toMatchObject({
      subdomains: true,
      projectDomain: { redirectsOldSubdomains: false },
    });
    expect(await fixture.confirmAssignment(current, RESPONSES)).toMatchObject({
      status: 200,
      body: { domain: { setup: { step: 'done' } } },
    });
  });

  it('does not run a step of the new setup for the HTTPS check of the earlier one', async () => {
    const fixture = await platform({ zeroTrust: false });
    const earlier = await fixture.assign('previews', { confirms: false });
    await fixture.add();

    for (const responses of [RESPONSES, undefined]) {
      expect(await fixture.continueSetup(earlier, responses)).toMatchObject({
        status: 200,
        body: { domain: { setup: { step: 'access', activatedAt: null } } },
      });
    }

    expect((await fixture.row()).zone_setup).toMatchObject({ step: 'access' });
  });

  it('creates no record with an earlier setup before Access of the new one is ready', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.add();
    await fixture.next();
    const { transaction } = env.db;
    vi.spyOn(env.db, 'transaction').mockImplementationOnce(async (...input) => {
      await fixture.add();
      return transaction.apply(env.db, input);
    });

    expect(await fixture.next()).toMatchObject({ step: 'access', error: null });

    expect(fixture.zone.writes).toEqual([]);
  });

  it.each(['passes', 'fails'] as const)(
    'returns the new setup when it started during a check at Cloudflare that %s',
    async (result) => {
      const fixture = await platform({ zeroTrust: false });
      const earlier = await fixture.assign('previews', { confirms: false });
      if (result === 'fails') {
        fixture.zone.certificate = null;
      }
      let restarted = false;
      fixture.zone.hold = async () => {
        await fixture.add();
        await fixture.settle();
        restarted = true;
      };

      // Without a deployment, the client can't read a response.
      expect(await fixture.confirmAssignment(earlier, UNREADABLE)).toMatchObject({
        status: 200,
        body: { domain: { setup: { step: 'https', activatedAt: null } } },
      });

      expect(restarted).toBe(true);
    },
  );

  it.each([false, true])(
    'does not save the result of a step of the earlier setup (fails: %s)',
    async (fails) => {
      const fixture = await platform({ zeroTrust: false });
      await fixture.add();
      await fixture.next();
      fixture.zone.fail = fails ? { at: 0, applied: false } : undefined;
      // The step creates the records in a transaction. After it, the setup starts again and gets as
      // far, before the step saves its result.
      const { transaction } = env.db;
      vi.spyOn(env.db, 'transaction').mockImplementationOnce(async (...input) => {
        try {
          return await transaction.apply(env.db, input);
        } finally {
          fixture.zone.fail = undefined;
          await fixture.add();
          await fixture.next();
        }
      });

      // The new setup repeats the step, so a failure of the earlier one no longer matters.
      expect(await fixture.next()).toMatchObject({ revision: 2, step: 'dns', error: null });

      expect((await fixture.row()).zone_setup).toMatchObject({ step: 'dns', error: null });
      await fixture.settle();
      expect(traffic(fixture)).toEqual(COMPLETE);
    },
  );
});

describe('work for an assignment that ended', () => {
  it.each(['route', 'DNS records'] as const)(
    "keeps the domain of another project when a project's deletion runs twice (stops before the %s)",
    async (stops) => {
      const fixture = await platform({ zeroTrust: false });
      const docs = await createTestProject(env.db, fixture.user.id, 'docs');
      await fixture.deploy(true);
      const route = await fixture.route();
      await fixture.assign('previews');
      let later: Promise<unknown> | undefined;
      const stop = async () => {
        later = (async () => {
          await fixture.deleteProject();
          // The other project is live.
          await env.ROUTING.put('docs', JSON.stringify({ ...route, projectId: docs.id }));
          await fixture.assign('docs');
        })();
        await endOrWait(later);
      };
      if (stops === 'route') {
        const remove = env.ROUTING.delete.bind(env.ROUTING);
        vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key) => {
          if (key === `domain:${OWN}` && !later) {
            await stop();
          }
          await remove(key);
        });
      } else {
        fixture.zone.interruptAt = 'delete';
        fixture.zone.interrupt = stop;
      }

      await fixture.deleteProject();
      await later;
      await fixture.cleanUp();

      expect(traffic(fixture)).toEqual(COMPLETE);
      expect(await fixture.route(`domain:${OWN}`)).toMatchObject({ projectId: docs.id });
    },
  );

  it('does not redirect to the domain of a project that is being deleted', async () => {
    const fixture = await platform({ zeroTrust: false });
    const docs = await createTestProject(env.db, fixture.user.id, 'docs');
    await fixture.deploy(true);
    const route = await fixture.route();
    const assignment = await fixture.assign('previews', { confirms: false });
    let confirmed: ReturnType<typeof fixture.confirmAssignment> | undefined;
    const remove = env.ROUTING.delete.bind(env.ROUTING);
    vi.spyOn(env.ROUTING, 'delete').mockImplementation(async (key) => {
      if (key === 'previews') {
        // The domain's route is deleted, and the project's own route still exists.
        await vi.waitFor(async () => expect(await fixture.route(`domain:${OWN}`)).toBeNull());
        confirmed = fixture.confirmAssignment(assignment, RESPONSES);
        await endOrWait(confirmed);
      }
      await remove(key);
    });

    expect((await fixture.deleteProject()).status).toBe(200);

    expect((await confirmed)?.status).toBeGreaterThanOrEqual(400);
    expect(await fixture.route(`domain:${OWN}`)).toBeNull();
    // Another project can have the domain now.
    await env.ROUTING.put('docs', JSON.stringify({ ...route, projectId: docs.id }));
    await fixture.assign('docs');
    expect(await fixture.route(`domain:${OWN}`)).toMatchObject({ projectId: docs.id });
    expect(traffic(fixture)).toEqual(COMPLETE);
  });

  // PGlite runs one transaction at a time, so only PostgreSQL shows a missing lock or a deadlock.
  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL)).each(['remove', 'deleteProject'] as const)(
    'deletes nothing of a new assignment that starts at the same time: %s',
    async (end) => {
      for (let round = 0; round < 8; round += 1) {
        const fixture = await platform({ zeroTrust: false, latency: randomWait });
        await createTestProject(env.db, fixture.user.id, 'docs');
        await fixture.assign('previews');
        const assignAgain = async () => {
          // Until the first assignment ended, the domain is in use.
          for (;;) {
            try {
              return await fixture.assign('docs');
            } catch {
              await randomWait();
            }
          }
        };

        await Promise.all([fixture[end](), assignAgain()]);
        await fixture.cleanUp();

        expect(traffic(fixture)).toEqual(COMPLETE);
        await clearTables(env.db);
        await env.ROUTING.delete(`domain:${OWN}`);
      }
    },
  );

  it('keeps the subdomains of a domain that the same project got again', async () => {
    const fixture = await platform({ zeroTrust: false });
    const live = await fixture.deploy(true);
    await fixture.assign('previews');
    await removeOnOlderPlatform(env, OWN);
    // The cleanup job has read that no project has the domain.
    const run = env.db.transaction.bind(env.db);
    vi.spyOn(env.db, 'transaction').mockImplementationOnce(async (...args) => {
      await fixture.assign('previews');
      return run(...args);
    });

    await fixture.cleanUp();

    expect((await fixture.live())?.manifest).toContain('"subdomains":true');
    expect(await fixture.route(`domain:${OWN}`)).toMatchObject({
      version: live,
      projectDomain: { hostname: OWN, subdomains: true, redirectsOldSubdomains: true },
    });
    expect(traffic(fixture)).toEqual(COMPLETE);
  });

  it('does not activate a new zone with the HTTPS check of the old one', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    const old = await fixture.assign('previews', { confirms: false });
    fixture.zone.id = 'b'.repeat(32);
    fixture.zone.records.length = 0;
    fixture.zone.routes.length = 0;
    const current = await fixture.assign('previews', { confirms: false });

    expect(await fixture.confirmAssignment(old, RESPONSES)).toMatchObject({
      status: 409,
      body: { error: 'preview_changed' },
    });
    expect(await fixture.route()).toMatchObject({ subdomains: true });
    expect(await fixture.confirmAssignment(current, RESPONSES)).toMatchObject({ status: 200 });
    await fixture.cleanUp();
    expect(traffic(fixture)).toEqual(COMPLETE);
  });

  it('deletes the custom hostname of a request that lost its hostname to a project domain', async () => {
    const fixture = await platform({ zeroTrust: false });
    await createTestProject(env.db, fixture.user.id, 'docs');
    const deleted: Array<string> = [];
    const cloudflare = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input.toString());
      if (!pathname.includes('/custom_hostnames')) {
        return cloudflare(input, init);
      }
      if (init?.method === 'DELETE') {
        deleted.push(pathname.split('/').at(-1)!);
        return Response.json({ success: true, result: {} });
      }
      await fixture.assign('docs');
      return Response.json({
        success: true,
        result: {
          id: 'created-hostname',
          hostname: OWN,
          status: 'pending',
          ssl: { status: 'pending_validation' },
        },
      });
    });

    const response = await fixture.send('/domains', { hostname: OWN });

    expect(response.status).toBe(409);
    expect(deleted).toEqual(['created-hostname']);
    expect((await fixture.row()).zone_setup).toMatchObject({ step: 'done' });
  });
});

describe('two responses that the client could not read', () => {
  type Platform = Awaited<ReturnType<typeof platform>>;
  const wildcard = ({ zone }: Platform) => zone.records.find(({ name }) => name === OWN_NAMES)!;

  it.each<{ but: string; change: (fixture: Platform) => void; repaired: boolean }>([
    {
      but: 'the wildcard record is DNS only',
      change: (fixture) => Object.assign(wildcard(fixture), { proxied: false }),
      repaired: true,
    },
    {
      but: 'the wildcard record has another address',
      change: (fixture) => Object.assign(wildcard(fixture), { content: '2001:db8::1' }),
      repaired: true,
    },
    {
      but: 'the wildcard record has another type',
      change: (fixture) => Object.assign(wildcard(fixture), { type: 'A', content: '192.0.2.1' }),
      repaired: true,
    },
    {
      but: 'a route goes to another Worker',
      change: ({ zone }) => Object.assign(zone.routes[1], { script: 'other' }),
      repaired: false,
    },
    {
      but: 'the zone is paused',
      change: ({ zone }) => Object.assign(zone, { paused: true }),
      repaired: false,
    },
    {
      but: 'the zone was replaced',
      change: ({ zone }) => Object.assign(zone, { id: 'b'.repeat(32) }),
      repaired: false,
    },
    {
      but: 'there is no certificate yet',
      change: ({ zone }) => Object.assign(zone, { certificate: null }),
      repaired: false,
    },
    {
      but: "the certificate doesn't cover the subdomains",
      change: ({ zone }) => Object.assign(zone, { certificate: [OWN] }),
      repaired: false,
    },
    {
      but: 'the SSL/TLS mode is Off',
      change: ({ zone }) => Object.assign(zone, { ssl: 'off' }),
      repaired: false,
    },
  ])('do not start the redirects when $but', async ({ change, repaired }) => {
    const fixture = await platform();
    await fixture.protect(true);
    await fixture.deploy(true);
    const assignment = await fixture.assign('previews', { confirms: false });
    change(fixture);

    expect(await fixture.confirmAssignment(assignment, UNREADABLE)).toMatchObject({
      status: 409,
      body: { error: 'https_check_failed' },
    });
    expect((await fixture.route())?.projectDomain?.redirectsOldSubdomains).toBe(false);

    if (repaired) {
      // A repeated setup repairs what is ours.
      await fixture.assign('previews', { confirms: false });
      expect(wildcard(fixture)).toMatchObject({ type: 'AAAA', content: '100::', proxied: true });
      expect(traffic(fixture)).toEqual(COMPLETE);
      expect(await fixture.confirmAssignment(assignment, UNREADABLE)).toMatchObject({
        status: 200,
      });
    }
  });

  it.each([true, false])(
    'are enough when everything at Cloudflare is right (the token can read the SSL/TLS mode: %s)',
    async (readsMode) => {
      const fixture = await platform();
      if (!readsMode) {
        fixture.zone.denied.add('settings');
      }
      await fixture.protect(true);
      await fixture.deploy(true);
      const assignment = await fixture.assign('previews', { confirms: false });

      expect(await fixture.confirmAssignment(assignment, UNREADABLE)).toMatchObject({
        status: 200,
      });
      expect((await fixture.route())?.projectDomain?.redirectsOldSubdomains).toBe(true);
    },
  );

  it('say how to turn on HTTPS when the SSL/TLS mode is Off', async () => {
    const fixture = await platform();
    await fixture.protect(true);
    const assignment = await fixture.assign('previews', { confirms: false });
    fixture.zone.ssl = 'off';

    expect(await fixture.confirmAssignment(assignment, UNREADABLE)).toMatchObject({
      body: {
        message:
          "The SSL/TLS encryption mode of example-previews.dev is Off in Cloudflare, so the domain doesn't work over HTTPS. Choose another mode, such as Full (strict), then check again.",
      },
    });
  });
});

describe('the cleanup job of a domain that the token lost its access to', () => {
  const jobs = () =>
    env.db.select({ error: projectCleanupJobs.last_error }).from(projectCleanupJobs);

  it.each(['remove', 'deleteProject'] as const)(
    'ends when the DNS records and routes were deleted before: %s',
    async (end) => {
      const fixture = await platform({ zeroTrust: false });
      await fixture.assign('previews');
      await fixture[end]();
      expect(traffic(fixture)).toEqual({ records: [], routes: [] });
      expect(await jobs()).toHaveLength(1);
      fixture.zone.hidden = true;

      await fixture.cleanUp();

      expect(await jobs()).toEqual([]);
    },
  );

  it.each([
    { zone: 'was replaced', change: { id: 'b'.repeat(32), otherZone: 403 } },
    { zone: 'is gone', change: { hidden: true } },
  ])('ends and logs it when the zone $zone', async ({ change }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fixture = await platform({ zeroTrust: false });
    await fixture.assign('previews');
    fixture.zone.denied.add('routes');
    await fixture.remove();
    Object.assign(fixture.zone, change);

    await fixture.cleanUp();

    expect(await jobs()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Its cleanup ended.'));
  });

  it.each([
    { still: 'sees the zone', change: {} },
    { still: 'may see the paused zone', change: { paused: true, status: 'pending' } },
  ])('goes on while the token $still', async ({ change }) => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.assign('previews');
    fixture.zone.denied.add('routes');
    Object.assign(fixture.zone, change);
    await fixture.remove();

    await fixture.cleanUp();
    expect(await jobs()).toEqual([
      { error: expect.stringContaining('missing permissions for example-previews.dev') },
    ]);

    fixture.zone.denied.clear();
    await fixture.cleanUp();
    expect(await jobs()).toEqual([]);
    expect(traffic(fixture)).toEqual({ records: [], routes: [] });
  });

  it('goes on after a new assignment of the zone ended too', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.assign('previews');
    await fixture.remove();
    await fixture.assign('previews');
    fixture.zone.denied.add('routes');
    await fixture.remove();

    await fixture.cleanUp();

    // The first assignment has nothing left. The second one does.
    expect(await jobs()).toHaveLength(1);
    expect(traffic(fixture)).toEqual(COMPLETE);
  });
});

describe('a domain that an older platform version removed', () => {
  const withoutCertificate = () => Response.json({ success: true, result: [] });

  it('needs a certificate for the platform subdomains in a deploy before the cleanup', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.assign('previews');
    await removeOnOlderPlatform(env, OWN);
    fixture.answerCertificates(withoutCertificate);

    await expect(fixture.deploy(true)).rejects.toThrow(`No certificate covers ${NAMES}`);
    expect(fixture.zoneReads).not.toEqual([]);
    expect(await fixture.route()).not.toHaveProperty('subdomains');
  });

  it('is cleaned up after a deploy without subdomains', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.assign('previews');
    await removeOnOlderPlatform(env, OWN);
    fixture.answerCertificates(withoutCertificate);
    const live = await fixture.deploy(false);

    await fixture.cleanUp();

    expect(traffic(fixture)).toEqual({ records: [], routes: [] });
    const route = await fixture.route();
    expect(route?.version).toBe(live);
    expect(route).not.toHaveProperty('subdomains');
    expect(route).not.toHaveProperty('projectDomain');
    await expect(fixture.deploy(true)).rejects.toThrow(`No certificate covers ${NAMES}`);
  });

  it('is cleaned up after the deployment that runs, which can restore the redirect', async () => {
    const fixture = await platform({ zeroTrust: false, worker: true });
    const earlier = await fixture.deploy(true);
    await fixture.deploy(true);
    await fixture.assign('previews');
    await removeOnOlderPlatform(env, OWN);
    fixture.answerCertificates(withoutCertificate);

    await expect(fixture.rollback(earlier)).rejects.toThrow(`No certificate covers ${NAMES}`);
    await fixture.cleanUp();
    expect(await fixture.route()).not.toHaveProperty('subdomains');
    expect(await fixture.route()).not.toHaveProperty('projectDomain');
  });
});

/** Runs `other` before one of the transactions of `work`. Returns whether `work` had that many. */
async function interruptTransaction(
  at: number,
  other: () => Promise<unknown>,
  work: () => Promise<unknown>,
): Promise<boolean> {
  const transaction = vi.mocked(env.db.transaction).getMockImplementation()!;
  let started = 0;
  let reached = false;
  vi.mocked(env.db.transaction).mockImplementation(async (run, config) => {
    if (started++ === at) {
      reached = true;
      await other();
    }
    return transaction(run, config);
  });
  try {
    await work();
  } finally {
    vi.mocked(env.db.transaction).mockImplementation(transaction);
  }
  return reached;
}

describe('a deployment that starts during the cleanup of a removed domain', () => {
  it.each(['fails', 'goes live', 'goes live without subdomains'] as const)(
    'does not keep the old redirect when it %s',
    { timeout: 60_000 },
    async (how) => {
      const fixture = await platform({ zeroTrust: false });
      for (let at = 0; ; at += 1) {
        await fixture.deploy(true);
        await fixture.assign('previews');
        await removeOnOlderPlatform(env, OWN);
        expect(await fixture.route()).toHaveProperty('projectDomain');

        let failing: string | undefined;
        const reached = await interruptTransaction(
          at,
          async () => {
            if (how === 'fails') {
              failing = (await createTestDeployment(env.db, fixture.project.id, 'pending')).id;
            } else {
              await fixture.deploy(how === 'goes live');
            }
          },
          () => fixture.cleanUp(),
        );
        if (failing) {
          await env.db
            .update(deployments)
            .set({ status: 'failed' })
            .where(eq(deployments.id, failing));
        }
        await fixture.cleanUp();

        expect(await fixture.route()).not.toHaveProperty('projectDomain');
        expect(traffic(fixture)).toEqual({ records: [], routes: [] });
        if (!reached) {
          expect(at).toBeGreaterThan(2);
          return;
        }
      }
    },
  );
});

describe('a domain that is assigned and removed while a deployment starts', () => {
  it.each(['deploy', 'rollback'] as const)(
    'does not let a %s skip the certificate of the old subdomains',
    { timeout: 60_000 },
    async (how) => {
      const fixture = await platform({ zeroTrust: false, worker: true });
      let refused = 0;
      for (let at = 0; ; at += 1) {
        fixture.answerCertificates(() => undefined as unknown as Response);
        const target = await fixture.deploy(true);
        await fixture.deploy(true);
        fixture.answerCertificates(() => Response.json({ success: true, result: [] }));
        expect(await fixture.live()).toMatchObject({ platform_subdomains: true });

        let ended = false;
        const reached = await interruptTransaction(
          at,
          async () => {
            await fixture.assign('previews').then(
              () => fixture.remove(),
              // The deployment has started already, so this waits for it.
              (error: unknown) => expect(String(error)).toContain('deployment_in_progress'),
            );
            ended = !(await fixture.route())?.subdomains;
          },
          () =>
            (how === 'deploy' ? fixture.deploy(true) : fixture.rollback(target)).catch(
              (error: unknown) => {
                // It started before the change, or after it.
                expect(String(error)).toMatch(
                  /changed while this was starting|No certificate covers/,
                );
                refused += 1;
              },
            ),
        );

        // Nobody checked the certificate again, so they are only served if they always were.
        expect((await fixture.route())?.subdomains === true).toBe(!ended);
        if (!reached) {
          expect(refused).toBeGreaterThan(0);
          return;
        }
      }
    },
  );
});

describe('a deployment that did not finish', () => {
  it('does not decide where the next one has its subdomains', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);
    await fixture.assign('previews', { confirms: false });
    // The next deploy makes this one live, and then nothing serves the old subdomains any more.
    const recovered = await dieInCutover(env, fixture, false);

    await expect(fixture.deploy(true)).rejects.toThrow(
      'The domain or the live deployment of previews changed while this was starting',
    );
    expect((await fixture.live())?.id).toBe(recovered);

    await fixture.deploy(true);
    expect(await fixture.live()).toMatchObject({ platform_subdomains: false });
    expect(await fixture.route()).not.toHaveProperty('subdomains');
    expect(await fixture.route(`domain:${OWN}`)).toMatchObject({
      projectDomain: { subdomains: true },
    });
  });

  it.each(['rollback', 'deploy'] as const)(
    'does not open old subdomains again that the live one no longer has: %s',
    async (how) => {
      const fixture = await platform();
      const earlier = await fixture.deploy(false);
      const live = await fixture.deploy(true);
      await fixture.assign('previews');
      await fixture.remove();
      expect(fixture.atAccess(NAMES)).toBe('none');

      for (let at = 0; ; at += 1) {
        const reached = await fixture.breakAt({ at, applied: false }, () =>
          how === 'rollback' ? fixture.rollback(earlier) : fixture.deploy(false),
        );
        if (!reached) {
          expect(at).toBeGreaterThan(0);
          return;
        }
        expect((await fixture.live())?.id).toBe(live);
        expect(fixture.atAccess(NAMES)).toBe('none');
      }
    },
  );
});

describe('the domains of one Access application', () => {
  /** Custom domains of a project that is deployed. An active one has a route. */
  async function fill(projectId: string, count: number, status: 'active' | 'pending') {
    const rows = Array.from({ length: count }, (_, index) => ({
      id: `dom_${index}`,
      project_id: projectId,
      hostname: `${status}-${index}.example.org`,
      cf_hostname_id: `hostname-${index}`,
      status,
    }));
    await env.db.insert(domains).values(rows);
    if (status === 'active') {
      const route = (await env.ROUTING.get('previews'))!;
      for (const { hostname } of rows) {
        await env.ROUTING.put(`domain:${hostname}`, route);
      }
    }
  }

  it.each(['active', 'pending'] as const)(
    'leave no room for a separate domain when a public project has 99 (%s)',
    async (status) => {
      const fixture = await platform({ zeroTrust: false });
      await fixture.configure('public', true);
      await fixture.deploy(true);
      await fill(fixture.project.id, 99, status);

      expect(await fixture.planAssignment('previews')).toMatchObject({
        status: 409,
        body: { error: 'domain_limit_reached' },
      });

      await env.db.delete(domains).where(eq(domains.id, 'dom_0'));
      await fixture.assign('previews');
      await fixture.deploy(true);
      expect(fixture.atAccess(OWN_NAMES)).toBe('open');

      // One more ordinary custom domain would be over the limit too.
      const added = await fixture.send('/domains', { hostname: 'one-more.example.org' });
      expect(added.status).toBe(409);
      expect(await added.json()).toEqual({
        error: 'domain_limit_reached',
        message:
          'Projects on this platform with a separate domain can have at most 99 domains, including the separate one.',
      });
    },
  );

  it('do not delay the route of a separate domain', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    // One run writes at most 300 routes: the project's own, and these.
    await fill(fixture.project.id, 299, 'active');

    await fixture.assign('previews', { confirms: false });

    expect(await fixture.row()).toMatchObject({ zone_setup: { step: 'https' } });
    expect(await fixture.route(`domain:${OWN}`)).toMatchObject({
      projectId: fixture.project.id,
      projectDomain: { hostname: OWN, subdomains: true },
    });
  });

  it('do not limit a public project that Access lists no domains for', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fill(fixture.project.id, 99, 'pending');
    await fixture.assign('previews');

    // Protection lists them all, so it needs room first.
    await expect(fixture.protect(true)).rejects.toThrow('at most 98 custom domains');
    expect(await getProjectDomain(env.db, fixture.project.id)).not.toBeNull();
    await fixture.deploy(true);

    await env.db.delete(domains).where(eq(domains.id, 'dom_0'));
    await env.db.delete(domains).where(eq(domains.id, 'dom_1'));
    await fixture.protect(true);
    expect(fixture.atAccess(OWN_NAMES)).toBe('sign-in');
  });
});
