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
import { getProject } from '../../src/db.ts';
import { processDeploymentBatch } from '../../src/deployment-execution.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { settleDeploymentForSandboxDrain } from '../../src/routes/deploy.ts';
import { deployments, domains, projectZeroTrust, securityScans } from '../../src/schema.ts';
import { disablePlatformZeroTrust } from '../../src/zero-trust/installation.ts';
import { reconcilePendingProjectZeroTrust } from '../../src/zero-trust/maintenance.ts';
import {
  initializeNewProjectZeroTrust,
  reconcileProjectZeroTrust,
} from '../../src/zero-trust/project.ts';
import {
  clearTables,
  createTestCiCredential,
  createTestDeployment,
  createTestPreviewProject,
  createTestProject,
  createTestUser,
  readAllEvents,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { createSubdomainPlatform, FUTURE, NAMES } from './project-subdomains-fixture.ts';
import type { SubdomainPlatform } from './project-subdomains-fixture.ts';
import { saveSecurityPolicy, securityBindings } from './security-fixtures.ts';

const OWN = 'previews.example.app';
const CERTIFICATE_WARNING =
  "Cloudflare didn't let this Void platform check certificates. The project's subdomains only work if a certificate covers *.previews.example.app. A platform administrator can check that the runtime token is valid and has SSL and Certificates: Read for the zone containing example.app, not only for the account: https://void.cloud/guide/platform/installation/domains#project-subdomains.";

/** Cloudflare's answer to an invalid or deleted token. A missing permission is a 403 too. */
const invalidToken = () =>
  Response.json(
    { success: false, errors: [{ code: 9109, message: 'Invalid access token' }] },
    { status: 403 },
  );
const authenticationError = (status: 401 | 403) => () =>
  Response.json(
    { success: false, errors: [{ code: 10_000, message: 'Authentication error' }] },
    { status },
  );

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

async function reset(): Promise<void> {
  await clearTables(env.db);
  await env.ROUTING.delete('previews');
}

beforeEach(reset);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Fixture = SubdomainPlatform;
const platform = (options?: Parameters<typeof createSubdomainPlatform>[1]) =>
  createSubdomainPlatform(env, options);

/** The rule everything here defends: Access lists the names only for the live deployment's setting. */
async function expectSettled(fixture: Fixture, open: boolean): Promise<void> {
  const deployment = await fixture.live();
  expect(await fixture.names()).toEqual({
    access: open,
    route: open,
    version: deployment?.id,
  });
}

describe('the names of a public project with routing.subdomains', () => {
  it('open at Access before the route and close after it', async () => {
    const fixture = await platform();

    expect(await fixture.record(() => fixture.deploy(true))).toEqual([
      `access: ${OWN} ${NAMES}`,
      'route: with names',
    ]);
    await expectSettled(fixture, true);

    expect(await fixture.record(() => fixture.deploy(false))).toEqual([
      'route: plain',
      `access: ${OWN}`,
    ]);
    await expectSettled(fixture, false);
  });

  it('do the same for a Worker app', async () => {
    const fixture = await platform({ worker: true });

    expect(await fixture.record(() => fixture.deploy(true))).toEqual([
      `access: ${OWN} ${NAMES}`,
      'route: with names',
    ]);
    await expectSettled(fixture, true);
    expect(await fixture.record(() => fixture.deploy(false))).toEqual([
      'route: plain',
      `access: ${OWN}`,
    ]);
    await expectSettled(fixture, false);
  });

  it('make no Access or certificate request for a project that never used the setting', async () => {
    const fixture = await platform();

    expect(await fixture.record(() => fixture.deploy(false))).toEqual(['route: plain']);
    // The same app again needs no route switch either.
    expect(await fixture.record(() => fixture.deploy(false))).toEqual([]);
    expect(fixture.zoneReads).toEqual([]);
    const route = JSON.parse((await env.ROUTING.get('previews'))!) as object;
    expect(Object.keys(route)).not.toContain('subdomains');
  });

  it('follow a rollback and going forward again', async () => {
    const fixture = await platform();
    const without = await fixture.deploy(false);
    const withNames = await fixture.deploy(true);

    expect(await fixture.record(() => fixture.rollback(without))).toEqual([
      'route: plain',
      `access: ${OWN}`,
    ]);
    await expectSettled(fixture, false);
    expect(await fixture.record(() => fixture.rollback(withNames))).toEqual([
      `access: ${OWN} ${NAMES}`,
      'route: with names',
    ]);
    await expectSettled(fixture, true);
  });

  it('work on a platform without Zero Trust, where Access has nothing to open', async () => {
    const fixture = await platform({ zeroTrust: false });

    expect(await fixture.record(() => fixture.deploy(true))).toEqual(['route: with names']);
    expect(await fixture.names()).toMatchObject({ access: false, route: true });

    // Turning it on later gives the public project its exception, names included.
    await fixture.configure('public');
    await expectSettled(fixture, true);
  });

  it('close when the project is protected and open again when it is public', async () => {
    const fixture = await platform();
    await fixture.deploy(true);

    await fixture.protect(true);
    expect(await fixture.names()).toMatchObject({ access: false, route: false });

    await fixture.protect(false);
    await expectSettled(fixture, true);
  });

  it('close when Zero Trust is turned on with existing projects protected', async () => {
    const fixture = await platform({ zeroTrust: false });
    await fixture.deploy(true);

    await fixture.configure('protected');

    expect(await fixture.names()).toMatchObject({ access: false, route: false });
  });

  it('leave no application behind when Zero Trust is turned off', async () => {
    const fixture = await platform();
    await fixture.deploy(true);

    await disablePlatformZeroTrust(fixture.bindings, env.db);

    expect([...fixture.applications.values()]).toEqual([]);
    expect(await fixture.names()).toMatchObject({ access: false, route: true });
  });

  it('go with a deleted project, and a new project of the same name starts without them', async () => {
    const fixture = await platform();
    await fixture.deploy(true);

    const response = await app.fetch(
      new Request(`http://localhost/projects/${fixture.project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${fixture.user.jwt}` },
      }),
      fixture.bindings,
    );
    expect(response.status).toBe(200);
    expect(await fixture.names()).toMatchObject({ access: false, route: false });

    const next = await createTestProject(env.db, fixture.user.id, 'previews');
    await initializeNewProjectZeroTrust(fixture.bindings, env.db, next.id);
    expect(await fixture.names()).toMatchObject({ access: false, route: false });
  });

  it('keep what the deployment in cutover asks for when a reconcile runs in the middle', async () => {
    const fixture = await platform();
    await fixture.deploy(false);
    const put = env.ROUTING.put.bind(env.ROUTING);
    let reconciled = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, putOptions) => {
      await put(key, value, putOptions);
      if (key.startsWith('cutover-ready:') && !reconciled) {
        reconciled = true;
        await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id);
      }
    });

    await fixture.deploy(true);

    expect(reconciled).toBe(true);
    await expectSettled(fixture, true);
  });

  it('survive two reconciles at the same time', async () => {
    const fixture = await platform();
    await fixture.deploy(true);

    await Promise.all([
      reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id),
      reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id),
    ]);

    await expectSettled(fixture, true);
  });
});

/** Leave behind what a deploy does whose process dies after it switched the route. */
async function dieInCutover(fixture: Fixture, subdomains: boolean): Promise<string> {
  const abandoned = await createTestDeployment(env.db, fixture.project.id, 'pending');
  await env.db
    .update(deployments)
    .set({
      status: 'cutover',
      updated_at: '2020-01-01T00:00:00.000Z',
      manifest: JSON.stringify(fixture.deployBody(subdomains).manifest),
    })
    .where(eq(deployments.id, abandoned.id));
  await env.ROUTING.put(
    `cutover-intent:${abandoned.id}`,
    JSON.stringify({ projectId: fixture.project.id, ownerId: 'dead-owner', buildId: null }),
  );
  await env.ROUTING.put(
    'previews',
    JSON.stringify({
      projectId: fixture.project.id,
      staticDeploymentId: abandoned.id,
      version: abandoned.id,
      ...(subdomains ? { subdomains: true } : {}),
    }),
  );
  return abandoned.id;
}

describe('a change that breaks halfway', () => {
  const changes: ReadonlyArray<{
    name: string;
    prepare: (fixture: Fixture) => Promise<() => Promise<unknown>>;
  }> = [
    {
      name: 'the first deploy with the setting',
      prepare: async (fixture) => () => fixture.deploy(true),
    },
    {
      name: 'a deploy that turns it on',
      prepare: async (fixture) => {
        await fixture.deploy(false);
        return () => fixture.deploy(true);
      },
    },
    {
      name: 'a deploy that turns it off',
      prepare: async (fixture) => {
        await fixture.deploy(true);
        return () => fixture.deploy(false);
      },
    },
    {
      name: 'a rollback that turns it off',
      prepare: async (fixture) => {
        const without = await fixture.deploy(false);
        await fixture.deploy(true);
        return () => fixture.rollback(without);
      },
    },
    {
      name: 'a rollback that turns it on',
      prepare: async (fixture) => {
        const withNames = await fixture.deploy(true);
        await fixture.deploy(false);
        return () => fixture.rollback(withNames);
      },
    },
  ];

  it.each(changes.flatMap((change) => [false, true].map((applied) => ({ ...change, applied }))))(
    'leaves $name settled, and a retry finishes it (after taking effect: $applied)',
    async ({ prepare, applied }) => {
      for (let at = 0; ; at += 1) {
        await reset();
        const fixture = await platform();
        const change = await prepare(fixture);

        const reached = await fixture.breakAt({ at, applied }, change);
        const afterFailure = await fixture.live();
        const wanted = Boolean(
          afterFailure?.manifest &&
          (JSON.parse(afterFailure.manifest) as { subdomains?: boolean }).subdomains,
        );
        const names = await fixture.names();
        expect(names.access, `Access after a failure at step ${at}`).toBe(wanted);
        expect(names.route, `the route after a failure at step ${at}`).toBe(wanted);

        await change();
        const committed = JSON.parse((await fixture.live())!.manifest!) as {
          subdomains?: boolean;
        };
        await expectSettled(fixture, committed.subdomains === true);
        if (!reached) {
          expect(at).toBeGreaterThan(1);
          return;
        }
      }
    },
  );

  it.each([true, false])(
    'puts back the live deployment after a deploy that died in cutover (it had the names: %s)',
    async (abandonedHasNames) => {
      const fixture = await platform();
      const committed = await fixture.deploy(!abandonedHasNames);
      const abandoned = await dieInCutover(fixture, abandonedHasNames);
      // A reconcile meanwhile follows the deployment in cutover, so Access matches the dead one.
      await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id);
      expect(await fixture.names()).toMatchObject({
        access: abandonedHasNames,
        route: abandonedHasNames,
      });

      await settleDeploymentForSandboxDrain(fixture.bindings, env.db, abandoned);

      expect((await fixture.live())?.id).toBe(committed);
      await expectSettled(fixture, !abandonedHasNames);
    },
  );

  it.each([false, true])(
    'never opens a protected project, and the hourly repair finishes it (after taking effect: %s)',
    async (applied) => {
      for (let at = 0; ; at += 1) {
        await reset();
        const fixture = await platform();
        await fixture.deploy(true);

        const reached = await fixture.breakAt({ at, applied }, () => fixture.protect(true));
        // The names may be open only while the project's own address still is.
        if (fixture.atAccess(OWN) !== 'open') {
          expect(fixture.atAccess(NAMES)).toBe('sign-in');
        }

        await reconcilePendingProjectZeroTrust(fixture.bindings, env.db);
        expect(await fixture.names()).toMatchObject({ access: false, route: false });
        if (!reached) {
          return;
        }
      }
    },
  );
});

describe('refusals before anything changes', () => {
  async function refusal(fixture: Fixture) {
    const inspected = await fixture.send('/deploy/subdomains');
    const deployed = await fixture.send('/deploy', fixture.deployBody(true));
    const [inspectedBody, deployedBody] = [
      await inspected.json<{ error: string; message: string }>(),
      await deployed.json<{ error: string; message: string }>(),
    ];
    // The CLI asks before the build; an API client that doesn't gets the same answer from the deploy.
    expect(deployed.status).toBe(inspected.status);
    expect(deployedBody).toEqual({ ...inspectedBody, event: 'error' });
    expect(await env.db.select().from(deployments)).toEqual([]);
    return { status: inspected.status, ...inspectedBody };
  }

  it('answers with the names when everything is in place', async () => {
    const fixture = await platform();
    const response = await fixture.send('/deploy/subdomains');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hostname: NAMES });
  });

  it('lets a deploy credential ask for its own project', async () => {
    const fixture = await platform();
    const { token } = await createTestCiCredential(env.db, {
      projectId: fixture.project.id,
      userId: fixture.user.id,
    });

    expect((await fixture.send('/deploy/subdomains', undefined, token)).status).toBe(200);
  });

  it.each([
    ['no certificate', () => Response.json({ success: true, result: [] })],
    [
      'a pending one',
      () =>
        Response.json({
          success: true,
          result: [
            {
              hosts: [NAMES],
              certificates: [{ status: 'pending_validation', hosts: [NAMES], expires_on: FUTURE }],
            },
          ],
        }),
    ],
    [
      'only the wildcard one level up',
      () =>
        Response.json({
          success: true,
          result: [
            {
              certificates: [
                { status: 'active', hosts: ['example.app', '*.example.app'], expires_on: FUTURE },
              ],
            },
          ],
        }),
    ],
  ])('refuses %s', async (_name, certificate) => {
    expect(await refusal(await platform({ certificate }))).toEqual({
      status: 409,
      error: 'certificate_missing',
      message:
        'No certificate covers *.previews.example.app. A platform administrator can order one: https://void.cloud/guide/platform/installation/domains#project-subdomains.',
    });
  });

  it('asks to try again when Cloudflare is unavailable', async () => {
    const fixture = await platform({
      certificate: () => new Response('unavailable', { status: 502 }),
    });

    expect(await refusal(fixture)).toMatchObject({
      status: 503,
      error: 'certificate_check_failed',
    });
  });

  it.each([false, true])(
    'returns a receipt without rechecking certificates (worker: %s)',
    async (worker) => {
      const certificate = vi.fn<() => Response>();
      const send = vi.fn(async () => {});
      const fixture = await platform({
        worker,
        certificate,
        zeroTrust: false,
        bindings: { PLATFORM_INSTALLATION_ID: undefined, DEPLOYMENTS_QUEUE: { send } },
      });
      const deploy = async (key: string) => {
        const response = await app.fetch(
          new Request(`http://localhost/projects/${fixture.project.id}/deploy`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${fixture.user.jwt}`,
              'Content-Type': 'application/json',
              'x-void-deploy-idempotency-key': key,
            },
            body: JSON.stringify(fixture.deployBody(true)),
          }),
          fixture.bindings,
        );
        await response.body?.cancel();
        return response;
      };

      const first = await deploy('original');
      expect(first.status).toBe(200);
      const id = first.headers.get('x-void-deployment-id');
      expect(id).toMatch(/^dpl_/);
      certificate
        .mockClear()
        .mockImplementation(() => new Response('unavailable', { status: 502 }));
      const retry = await deploy('original');
      expect(retry.status).toBe(200);
      expect(retry.headers.get('x-void-deployment-id')).toBe(id);
      expect(certificate).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      expect((await deploy('fresh')).status).toBe(503);
    },
  );

  it('refuses to reopen names on rollback after their certificate is removed', async () => {
    const certificate = vi.fn<() => Response>();
    const fixture = await platform({ certificate });
    const withNames = await fixture.deploy(true);
    const without = await fixture.deploy(false);
    certificate.mockImplementation(() => Response.json({ success: true, result: [] }));
    fixture.steps.length = 0;

    const response = await fixture.send('/rollback', { deploymentId: withNames });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'certificate_missing' });
    expect(fixture.steps).toEqual([]);
    expect((await fixture.live())?.id).toBe(without);
    await expectSettled(fixture, false);

    certificate.mockReset();
    await fixture.rollback(withNames);
    await expectSettled(fixture, true);
  });

  it('checks the certificate only when a deploy turns the setting on', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    fixture.zoneReads.length = 0;

    await fixture.deploy(true);
    expect(fixture.zoneReads).toEqual([]);

    await fixture.deploy(false);
    await fixture.deploy(true);
    expect(fixture.zoneReads).not.toEqual([]);
  });

  it.each([
    ['API', { AUTH_REDIRECT_URI: 'https://api.previews.example.app/auth/callback' }],
    ['dashboard', { DASHBOARD_URL: 'https://dash.previews.example.app' }],
    ['proxy', { PROXY_URL: 'https://a.b.previews.example.app' }],
  ])("refuses names that cover the platform's own %s", async (_name, bindings) => {
    const fixture = await platform({ zeroTrust: false, bindings });

    expect(await refusal(fixture)).toMatchObject({
      status: 409,
      error: 'subdomains_unavailable',
      message: expect.stringContaining('an address of this Void platform'),
    });
  });

  it('refuses a workers.dev platform', async () => {
    const installationId = 'installation-abcdefabcdef';
    const fixture = await platform({
      zeroTrust: false,
      bindings: {
        PLATFORM_INSTALLATION_ID: installationId,
        PLATFORM_APPLICATION: JSON.stringify({
          baseDomain: 'company.workers.dev',
          dedicatedZone: false,
          zoneName: '',
          workersDev: { subdomain: 'company', installationId },
        }),
      },
    });

    expect(await refusal(fixture)).toMatchObject({
      status: 409,
      error: 'subdomains_unavailable',
      message: expect.stringContaining('needs a Void platform with a domain'),
    });
  });

  it('tells a public project whose exception is not settled to reconcile, not that it is protected', async () => {
    const fixture = await platform();
    const withNames = await fixture.deploy(true);
    await fixture.deploy(false);
    await env.db
      .update(projectZeroTrust)
      .set({ status: 'reconciling', bypass_application_id: null })
      .where(eq(projectZeroTrust.project_id, fixture.project.id));

    const response = await fixture.send('/rollback', { deploymentId: withNames });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'zero_trust_not_ready',
      message: expect.stringContaining('void project zero-trust reconcile'),
    });
  });
});

describe("a platform that Cloudflare doesn't let check certificates", () => {
  it.each([false, true])(
    'returns the admission warning when names reopen during a build (queued: %s)',
    async (queued) => {
      const fixture = await platform({ zeroTrust: false, certificate: invalidToken });
      await fixture.deploy(true);
      expect(await (await fixture.send('/deploy/subdomains')).json()).toEqual({ hostname: NAMES });
      await fixture.deploy(false);
      if (queued) {
        Object.assign(fixture.bindings, {
          DEPLOYMENTS_QUEUE: { send: vi.fn() },
          PLATFORM_INSTALLATION_ID: undefined,
        });
      }
      const response = await fixture.send('/deploy', fixture.deployBody(true));
      expect(response.status).toBe(200);
      if (queued) {
        const body = { deploymentId: response.headers.get('x-void-deployment-id') };
        await processDeploymentBatch(
          {
            queue: 'void-deployments',
            messages: [{ body, ack: vi.fn(), retry: vi.fn() }],
          } as unknown as MessageBatch<unknown>,
          fixture.bindings,
        );
      }
      expect((await readAllEvents(response)).at(-1)).toMatchObject({
        event: 'done',
        certificateWarning: CERTIFICATE_WARNING,
      });
    },
  );

  it.each([
    ['a static site', 'an invalid token', false, invalidToken],
    ['a Worker app', 'an invalid token', true, invalidToken],
    ['a static site', 'a 403', false, authenticationError(403)],
    ['a static site', 'a 401', false, authenticationError(401)],
  ])('deploys %s with a warning before the build after %s', async (_app, _name, worker, answer) => {
    const fixture = await platform({ worker, certificate: answer });

    const inspected = await fixture.send('/deploy/subdomains');
    expect(inspected.status).toBe(200);
    expect(await inspected.json()).toEqual({
      hostname: NAMES,
      certificateWarning: CERTIFICATE_WARNING,
    });
    await fixture.deploy(true);
    await expectSettled(fixture, true);
  });

  it('does not assume the application domain is the zone when only SITE_DOMAIN is configured', async () => {
    const fixture = await platform({
      zeroTrust: false,
      certificate: invalidToken,
      bindings: { SITE_DOMAIN: 'apps.example.app' },
    });

    expect(await (await fixture.send('/deploy/subdomains')).json()).toEqual({
      hostname: '*.previews.apps.example.app',
      certificateWarning: expect.stringContaining('the zone containing apps.example.app'),
    });
  });

  it('names the zone of a nested application domain', async () => {
    const fixture = await platform({
      zeroTrust: false,
      certificate: invalidToken,
      bindings: {
        PLATFORM_APPLICATION: JSON.stringify({
          baseDomain: 'apps.example.app',
          zoneName: 'example.app',
          dedicatedZone: false,
        }),
      },
    });

    expect(await (await fixture.send('/deploy/subdomains')).json()).toEqual({
      hostname: '*.previews.apps.example.app',
      certificateWarning: expect.stringContaining('for example.app, not only'),
    });
  });

  it('rolls back with the same warning, only when that opens the names', async () => {
    const fixture = await platform({ certificate: invalidToken });
    const withNames = await fixture.deploy(true);
    const without = await fixture.deploy(false);
    const rollback = async (deploymentId: string) => {
      const response = await fixture.send('/rollback', { deploymentId });
      expect(response.status).toBe(200);
      return response.json();
    };

    expect(await rollback(withNames)).toEqual({
      ok: true,
      deploymentId: withNames,
      migrationDiff: [],
      certificateWarning: CERTIFICATE_WARNING,
    });
    await expectSettled(fixture, true);
    expect(await rollback(without)).toEqual({
      ok: true,
      deploymentId: without,
      migrationDiff: [],
    });
    await expectSettled(fixture, false);
  });
});

describe('a Worker deploy with a token that Cloudflare refuses everywhere', () => {
  it("fails with Cloudflare's error and leaves the live app alone", async () => {
    const fixture = await platform({ worker: true });
    const live = await fixture.deploy(false);
    const access = globalThis.fetch;
    // Access has a token of its own.
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
      new URL(input instanceof Request ? input.url : input).pathname.includes('/access/')
        ? access(input, init)
        : invalidToken(),
    );

    expect((await fixture.send('/deploy/subdomains')).status).toBe(200);
    await expect(fixture.deploy(true)).rejects.toThrow('Invalid access token');

    expect((await fixture.live())?.id).toBe(live);
    await expectSettled(fixture, false);
  });
});

describe('the names of a protected project', () => {
  const PROTECTED = { access: 'sign-in', route: true, checked: true, sameAudience: true };
  const CLOSED = { access: 'none', route: false, checked: true, sameAudience: false };

  async function protectedPlatform() {
    const fixture = await platform();
    await fixture.deploy(false);
    await fixture.protect(true);
    return fixture;
  }

  /** Runs at every Access and route write: no name may be easier to open than the project's own address. */
  function watchProtection(fixture: Fixture): Array<string> {
    const broken: Array<string> = [];
    fixture.watch(() => {
      // Dispatch may still use the public route for a minute, so Access has to ask on the names by
      // the time it asks on the project's own address.
      if (fixture.atAccess(OWN) !== 'open' && fixture.atAccess(NAMES) !== 'sign-in') {
        broken.push(fixture.steps.at(-1) ?? '');
      }
    });
    return broken;
  }

  it('ask for a sign-in before the route has them, and go when no route has them', async () => {
    const fixture = await protectedPlatform();

    expect(await fixture.record(() => fixture.deploy(true))).toEqual([
      `access: create ${NAMES}`,
      'route: with names',
    ]);
    expect(await fixture.protection()).toEqual(PROTECTED);
    const [application] = [...fixture.applications.values()].filter((entry) =>
      String(entry.name).includes('-protected-'),
    );
    expect(application).toMatchObject({
      http_only_cookie_attribute: true,
      allowed_idps: ['idp-1'],
      policies: [{ id: 'policy-1', precedence: 1 }],
    });

    expect(await fixture.record(() => fixture.deploy(false))).toEqual([
      'route: plain',
      // The repair takes the names out and writes the route once more, unchanged.
      `access: delete ${NAMES}`,
      'route: plain',
    ]);
    expect(await fixture.protection()).toEqual(CLOSED);
  });

  it('share the application with custom domains, which keep it afterwards', async () => {
    const fixture = await platform();
    await fixture.deploy(false);
    await env.db.insert(domains).values({
      id: 'dom_previews',
      project_id: fixture.project.id,
      hostname: 'www.example.com',
      cf_hostname_id: 'cf-previews',
      status: 'pending',
    });
    await fixture.protect(true);

    expect(await fixture.record(() => fixture.deploy(true))).toEqual([
      `access: www.example.com ${NAMES}`,
      'route: with names',
    ]);
    expect(await fixture.protection()).toEqual(PROTECTED);
    expect(await fixture.record(() => fixture.deploy(false))).toEqual([
      'route: plain',
      'access: www.example.com',
      'route: plain',
    ]);
    expect(fixture.atAccess('www.example.com')).toBe('sign-in');
  });

  it('follow a rollback and going forward again', async () => {
    const fixture = await protectedPlatform();
    const without = await fixture.live();
    const withNames = await fixture.deploy(true);

    await fixture.rollback(without!.id);
    expect(await fixture.protection()).toEqual(CLOSED);
    await fixture.rollback(withNames);
    expect(await fixture.protection()).toEqual(PROTECTED);
  });

  it('never answer without a sign-in once the project is protected', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    const broken = watchProtection(fixture);

    expect(await fixture.record(() => fixture.protect(true))).toEqual([
      `access: ${OWN}`,
      `access: create ${NAMES}`,
      'route: with names',
      `access: delete ${OWN}`,
    ]);

    expect(broken).toEqual([]);
    expect(await fixture.protection()).toEqual(PROTECTED);
  });

  it('are open again after the project is public', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.protect(true);

    expect(await fixture.record(() => fixture.protect(false))).toEqual([
      `access: create ${OWN}`,
      'route: with names',
      `access: delete ${NAMES}`,
      `access: ${OWN} ${NAMES}`,
    ]);

    await expectSettled(fixture, true);
    expect(fixture.duplicates).toEqual([]);
  });

  it('get a changed policy, and follow Zero Trust off and on', async () => {
    const fixture = await protectedPlatform();
    await fixture.deploy(true);

    await disablePlatformZeroTrust(fixture.bindings, env.db);
    expect([...fixture.applications.values()]).toEqual([]);
    expect(await fixture.protection()).toMatchObject({ access: 'none', checked: false });

    await fixture.configure('protected');
    expect(await fixture.protection()).toEqual(PROTECTED);
  });

  it('go with a deleted project', async () => {
    const fixture = await protectedPlatform();
    await fixture.deploy(true);

    const response = await app.fetch(
      new Request(`http://localhost/projects/${fixture.project.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${fixture.user.jwt}` },
      }),
      fixture.bindings,
    );

    expect(response.status).toBe(200);
    expect(await fixture.protection()).toMatchObject({ access: 'none', route: false });
  });

  it('are protected when the project is protected while a deploy turns them on', async () => {
    const fixture = await platform();
    await fixture.deploy(false);
    const put = env.ROUTING.put.bind(env.ROUTING);
    let protectedNow = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, putOptions) => {
      await put(key, value, putOptions);
      if (key.startsWith('cutover-ready:') && !protectedNow) {
        protectedNow = true;
        await fixture.protect(true);
      }
    });

    await fixture.deploy(true);

    expect(await fixture.protection()).toEqual(PROTECTED);
  });

  /** Fail the next deploy after its route switch, and run `meanwhile` just before that. */
  function failCutover(meanwhile: () => Promise<unknown>): void {
    const put = env.ROUTING.put.bind(env.ROUTING);
    let failed = false;
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, putOptions) => {
      if (key.startsWith('cutover-ready:') && !failed) {
        failed = true;
        await meanwhile();
        throw new Error('injected failure before the commit');
      }
      await put(key, value, putOptions);
    });
  }

  it.each(['a reconcile', 'protecting the project'])(
    'come back with the live deployment when %s runs during a deploy without them that fails',
    async (change) => {
      const fixture = await platform();
      const withNames = await fixture.deploy(true);
      if (change === 'a reconcile') {
        await fixture.protect(true);
      }
      failCutover(() =>
        change === 'a reconcile'
          ? reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id)
          : fixture.protect(true),
      );

      await expect(fixture.deploy(false)).rejects.toThrow('injected failure before the commit');

      expect((await fixture.live())?.id).toBe(withNames);
      expect(await fixture.protection()).toEqual(PROTECTED);
      // The project isn't stuck: the next deploy goes through.
      await fixture.deploy(false);
      expect(await fixture.protection()).toEqual(CLOSED);
    },
  );

  it.each([true, false])(
    'follow the live deployment after a deploy that died in cutover (it had the names: %s)',
    async (abandonedHasNames) => {
      const fixture = await platform();
      const committed = await fixture.deploy(!abandonedHasNames);
      await fixture.protect(true);
      const abandoned = await dieInCutover(fixture, abandonedHasNames);
      await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id);

      await expect(
        settleDeploymentForSandboxDrain(fixture.bindings, env.db, abandoned),
      ).resolves.toEqual({ state: 'terminal' });

      expect((await fixture.live())?.id).toBe(committed);
      // What the dead deploy left at Access goes with the hourly repair.
      await reconcilePendingProjectZeroTrust(fixture.bindings, env.db);
      expect(await fixture.protection()).toEqual(abandonedHasNames ? CLOSED : PROTECTED);
    },
  );

  it('keep their application while a rollback to them is running', async () => {
    const fixture = await platform();
    const withNames = await fixture.deploy(true);
    await fixture.protect(true);
    await fixture.deploy(false);
    const lease = await createTestDeployment(
      env.db,
      fixture.project.id,
      'pending',
      'rollback-lease',
    );
    await env.db
      .update(deployments)
      .set({
        manifest: JSON.stringify({
          version: 1,
          targetDeploymentId: withNames,
          state: 'running',
          ownerId: 'owner',
        }),
      })
      .where(eq(deployments.id, lease.id));

    await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id);

    expect(fixture.atAccess(NAMES)).toBe('sign-in');
  });

  it('get no application from a deploy that is still building', async () => {
    const fixture = await protectedPlatform();
    const building = await createTestDeployment(env.db, fixture.project.id, 'uploading');
    await env.db
      .update(deployments)
      .set({ manifest: JSON.stringify(fixture.deployBody(true).manifest) })
      .where(eq(deployments.id, building.id));

    // The build can still fail before cutover, and then nothing would take the names out again.
    await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id);

    expect(fixture.atAccess(NAMES)).toBe('none');
  });

  it('keep their place among the custom domains while a deploy turns them off', async () => {
    const fixture = await platform();
    await fixture.deploy(true);
    await fixture.protect(true);
    await addDomains(fixture, 99);
    await dieInCutover(fixture, false);

    const response = await fixture.send('/domains', { hostname: 'hundredth.example.com' });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'domain_limit_reached',
      message: 'Protected projects with routing.subdomains support at most 99 custom domains.',
    });
  });

  it("don't change that a protected project's deploys are not scanned", async () => {
    const { PLATFORM_CAPABILITIES, SECURITY_SCAN_SCHEDULER } = securityBindings(env);
    const fixture = await platform({
      worker: true,
      bindings: { PLATFORM_CAPABILITIES, SECURITY_SCAN_SCHEDULER },
    });
    await saveSecurityPolicy(env, { mode: 'public' });
    await fixture.deploy(true);
    await fixture.protect(true);
    await env.db.delete(securityScans);

    const without = await fixture.deploy(false);

    const scans = await env.db
      .select()
      .from(securityScans)
      .where(eq(securityScans.deployment_id, without));
    expect(scans.map(({ status, status_reason }) => [status, status_reason])).toEqual([
      ['skipped', 'protected'],
    ]);
  });

  it('say which limit a rollback to them would exceed', async () => {
    const fixture = await platform();
    const withNames = await fixture.deploy(true);
    await fixture.deploy(false);
    await fixture.protect(true);
    await addDomains(fixture, 100);

    const response = await fixture.send('/rollback', { deploymentId: withNames });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'subdomains_unavailable',
      message: expect.stringContaining('Remove one first'),
    });
  });

  const addDomains = (fixture: Fixture, count: number) =>
    env.db.insert(domains).values(
      Array.from({ length: count }, (_, index) => ({
        id: `dom_${index}`,
        project_id: fixture.project.id,
        hostname: `www${index}.example.com`,
        cf_hostname_id: `cf-${index}`,
        status: 'pending' as const,
      })),
    );

  it('leave room for 99 custom domains', async () => {
    const fixture = await protectedPlatform();
    await addDomains(fixture, 100);

    const response = await fixture.send('/deploy/subdomains');

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'subdomains_unavailable',
      message: expect.stringContaining('at most 99 custom domains'),
    });
  });

  const changes: ReadonlyArray<{
    name: string;
    prepare: (fixture: Fixture) => Promise<() => Promise<unknown>>;
  }> = [
    {
      name: 'protecting the project',
      prepare: async (fixture) => {
        await fixture.deploy(true);
        return () => fixture.protect(true);
      },
    },
    {
      name: 'making it public',
      prepare: async (fixture) => {
        await fixture.deploy(true);
        await fixture.protect(true);
        return () => fixture.protect(false);
      },
    },
    {
      name: 'a deploy that turns the names on',
      prepare: async (fixture) => {
        await fixture.deploy(false);
        await fixture.protect(true);
        return () => fixture.deploy(true);
      },
    },
    {
      name: 'a deploy that turns them off',
      prepare: async (fixture) => {
        await fixture.deploy(true);
        await fixture.protect(true);
        return () => fixture.deploy(false);
      },
    },
    {
      name: 'a rollback that turns them on',
      prepare: async (fixture) => {
        const withNames = await fixture.deploy(true);
        await fixture.deploy(false);
        await fixture.protect(true);
        return () => fixture.rollback(withNames);
      },
    },
    {
      name: 'a rollback that turns them off',
      prepare: async (fixture) => {
        const without = await fixture.deploy(false);
        await fixture.deploy(true);
        await fixture.protect(true);
        return () => fixture.rollback(without);
      },
    },
  ];

  it.each(changes.flatMap((change) => [false, true].map((applied) => ({ ...change, applied }))))(
    'stay behind the sign-in when $name breaks halfway, and a retry finishes it (after taking effect: $applied)',
    async ({ name, prepare, applied }) => {
      for (let at = 0; ; at += 1) {
        await reset();
        const fixture = await platform();
        const change = await prepare(fixture);
        const wasPublic = name === 'protecting the project';
        const becomesPublic = name === 'making it public';

        const reached = await fixture.breakAt({ at, applied }, change);
        const state = await fixture.protection();
        if (!wasPublic && !becomesPublic) {
          expect(state.checked, `the route after a failure at step ${at}`).toBe(true);
        }
        if (fixture.atAccess(OWN) !== 'open') {
          // Asked for on the project's own address: the names ask too, or don't answer.
          expect(state.access === 'sign-in' || !state.route || state.checked).toBe(true);
        }
        const deployment = await fixture.live();
        const has = (deployment?.manifest ?? '').includes('"subdomains":true');
        if (state.checked && has) {
          // The live deployment keeps its names: the route checks the application Access has.
          expect(state, `the names after a failure at step ${at}`).toEqual(PROTECTED);
        }

        await change();
        // A switch that committed doesn't fail over what it leaves behind: the hourly repair does it.
        await reconcilePendingProjectZeroTrust(fixture.bindings, env.db);
        const committed = (await fixture.live())!.manifest!.includes('"subdomains":true');
        if (becomesPublic) {
          await expectSettled(fixture, true);
        } else {
          expect(await fixture.protection()).toEqual(committed ? PROTECTED : CLOSED);
        }
        expect(fixture.duplicates).toEqual([]);
        if (!reached) {
          return;
        }
      }
    },
  );
});

it('refuses a private preview, which has no names of its own', async () => {
  const { inspectProjectSubdomains } = await import('../../src/project-subdomains.ts');
  const user = await createTestUser(env.db);
  const preview = await createTestPreviewProject(env.db, user.id, 'preview-abc');

  expect(
    await inspectProjectSubdomains(
      env as unknown as ApiEnv['Bindings'],
      env.db,
      (await getProject(env.db, preview.id))!,
    ),
  ).toMatchObject({ refusal: { code: 'subdomains_unavailable' } });
});
