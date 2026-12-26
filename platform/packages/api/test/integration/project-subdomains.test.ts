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
import { computeAssetHash } from '../../src/assets.ts';
import { getDeployment, getProject } from '../../src/db.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { settleDeploymentForSandboxDrain } from '../../src/routes/deploy.ts';
import { deployments, projects, projectZeroTrust } from '../../src/schema.ts';
import {
  configurePlatformZeroTrust,
  disablePlatformZeroTrust,
} from '../../src/zero-trust/installation.ts';
import { reconcilePendingProjectZeroTrust } from '../../src/zero-trust/maintenance.ts';
import {
  initializeNewProjectZeroTrust,
  reconcileProjectZeroTrust,
  setProjectZeroTrustProtection,
} from '../../src/zero-trust/project.ts';
import {
  clearTables,
  createTestCiCredential,
  createTestDeployment,
  createTestPreviewProject,
  createTestProject,
  createTestUser,
  mockCfApi,
  readAllEvents,
  setupEnv,
  stageUploadedAsset,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const OWN = 'previews.example.app';
const NAMES = '*.previews.example.app';
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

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

type Failure = { at: number; applied: boolean };

/**
 * One public project on a platform with Zero Trust, in front of a stateful Cloudflare Access. Every
 * Access write and every write of the project's route is one step in `steps`. `fail` breaks one step,
 * before it takes effect or, with `applied`, after it did but before its answer arrived.
 */
async function platform(
  options: {
    certificate?: () => Response;
    zeroTrust?: boolean;
    bindings?: object;
    /** Deploy a Worker app instead of a static site. */
    worker?: boolean;
  } = {},
) {
  const applications = new Map<string, Record<string, unknown>>();
  const steps: Array<string> = [];
  const zoneReads: Array<string> = [];
  let failure: Failure | undefined;
  let nextApplication = 1;

  const step = async <T>(name: string, apply: () => T | Promise<T>): Promise<T> => {
    steps.push(name);
    const fails = failure && steps.length - 1 === failure.at;
    if (fails && !failure?.applied) {
      throw new TypeError(`injected failure at ${name}`);
    }
    const result = await apply();
    if (fails) {
      throw new TypeError(`injected lost answer at ${name}`);
    }
    return result;
  };
  const destinations = (application: Record<string, unknown> | undefined) =>
    ((application?.destinations ?? []) as Array<{ uri: string }>).map(({ uri }) => uri);
  const exception = () =>
    [...applications.values()].find((entry) => String(entry.name).includes('-public-'));

  const access = async (url: URL, init?: RequestInit): Promise<Response> => {
    const path = url.pathname.split('/access/')[1] ?? '';
    const ok = (result: unknown) => Response.json({ success: true, result });
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const describeDestinations = () => destinations(body).join(' ');
    if (path === 'organizations') {
      return ok({ auth_domain: 'company.cloudflareaccess.com', deny_unmatched_requests: false });
    }
    if (path === 'identity_providers/idp-1') {
      return ok({ id: 'idp-1' });
    }
    if (path === 'policies/policy-1') {
      return ok({
        id: 'policy-1',
        decision: 'allow',
        include: [{ email_domain: { domain: 'example.com' } }],
      });
    }
    if (path === 'apps' && init?.method === 'POST') {
      return step(`access: create ${describeDestinations()}`, () => {
        const id = `app-${nextApplication++}`;
        const application = { ...body, id, aud: `aud-${id}` };
        applications.set(id, application);
        return ok(application);
      });
    }
    if (path === 'apps') {
      return ok(url.searchParams.get('page') === '1' ? [...applications.values()] : []);
    }
    const id = path.replace('apps/', '');
    const previous = applications.get(id);
    if (!previous) {
      return Response.json({ success: false, errors: [{ message: 'missing' }] }, { status: 404 });
    }
    if (init?.method === 'PUT') {
      return step(`access: ${describeDestinations()}`, () => {
        const application = { ...body, id, aud: previous.aud };
        applications.set(id, application);
        return ok(application);
      });
    }
    if (init?.method === 'DELETE') {
      return step(`access: delete ${destinations(previous).join(' ')}`, () => {
        applications.delete(id);
        return ok({ id });
      });
    }
    return ok(previous);
  };
  if (options.worker) {
    mockCfApi();
  }
  const workersApi = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname.includes('/access/')) {
      return access(url, init);
    }
    if (url.pathname.endsWith('/ssl/certificate_packs')) {
      zoneReads.push(url.pathname);
      return (
        options.certificate?.() ??
        Response.json({
          success: true,
          result: [{ certificates: [{ status: 'active', hosts: [NAMES], expires_on: FUTURE }] }],
        })
      );
    }
    if (url.pathname.endsWith('/custom_certificates')) {
      return Response.json({ success: true, result: [] });
    }
    if (options.worker) {
      return workersApi(input, init);
    }
    // The Worker and queue clean-up of static deploys: nothing exists.
    return Response.json({ success: false, errors: [{ message: 'missing' }] }, { status: 404 });
  });

  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'previews');
  await env.db
    .update(projects)
    .set({ type: options.worker ? 'void' : 'static' })
    .where(eq(projects.id, project.id));
  const routing = new Proxy(env.ROUTING, {
    get(target, property): unknown {
      const value = (target as unknown as Record<PropertyKey, unknown>)[property];
      if (typeof value !== 'function') {
        return value;
      }
      const call = value.bind(target) as (key: string, value?: string) => Promise<unknown>;
      return (key: string, written?: string, ...rest: Array<unknown>) =>
        key === project.slug && (property === 'put' || property === 'delete')
          ? step(
              property === 'put'
                ? `route: ${(JSON.parse(written ?? '{}') as { subdomains?: boolean }).subdomains ? 'with names' : 'plain'}`
                : 'route: delete',
              () => call(key, written),
            )
          : (value as (...args: Array<unknown>) => unknown).call(target, key, written, ...rest);
    },
  });
  const bindings = {
    ...env,
    ROUTING: routing,
    SITE_DOMAIN: 'example.app',
    PLATFORM_INSTALLATION_ID: 'installation-test',
    ...options.bindings,
  } as unknown as ApiEnv['Bindings'];
  const configure = (existingProjects: 'public' | 'protected' = 'public') =>
    configurePlatformZeroTrust(bindings, env.db, {
      apiToken: 'test-token',
      identityProviderIds: ['idp-1'],
      policyIds: ['policy-1'],
      protectNewProjects: false,
      publicApproval: 'project',
      existingProjects,
    });
  if (options.zeroTrust !== false) {
    await configure();
  }

  const bytes = new TextEncoder().encode('page');
  const hash = computeAssetHash(bytes.buffer, '/index.html');
  await stageUploadedAsset(env, project.id, hash, bytes);
  const send = (path: string, body?: object, token = user.jwt, target = project) =>
    app.fetch(
      new Request(`http://localhost/projects/${target.id}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      bindings,
    );
  const deployBody = (subdomains: boolean) => ({
    manifest: {
      version: 3,
      assetManifestVersion: 2,
      bindings: {},
      ...(options.worker
        ? { type: 'void' }
        : { type: 'static', assetConfig: { not_found_handling: '404-page' } }),
      ...(subdomains ? { subdomains: true } : {}),
    },
    assetManifest: { '/index.html': { blake3: hash, md5: hash, size: bytes.length } },
    ...(options.worker
      ? {
          workerFiles: {
            'index.js': btoa("export default { fetch() { return new Response('ok'); } }"),
          },
        }
      : {}),
  });
  const deploy = async (subdomains: boolean): Promise<string> => {
    const response = await send('/deploy', deployBody(subdomains));
    if (response.status !== 200) {
      throw new Error((await response.json<{ message: string }>()).message);
    }
    const last = (await readAllEvents(response)).at(-1) as {
      event: string;
      deployment?: string;
      message?: string;
    };
    if (last.event !== 'done' || !last.deployment) {
      throw new Error(last.message);
    }
    return last.deployment;
  };
  const rollback = async (deploymentId: string): Promise<void> => {
    const response = await send('/rollback', { deploymentId });
    if (response.status !== 200) {
      throw new Error((await response.json<{ message?: string }>()).message ?? 'failed');
    }
  };
  /** What a visitor to a name meets: Access has to let them in, and the route has to answer. */
  const names = async () => {
    const raw = await env.ROUTING.get(project.slug);
    const route = raw
      ? (JSON.parse(raw) as { subdomains?: boolean; zeroTrust?: unknown; version?: string })
      : null;
    return {
      access: destinations(exception()).includes(NAMES),
      route: route?.subdomains === true && !route.zeroTrust,
      version: route?.version,
    };
  };
  const live = async () => {
    const current = await getProject(env.db, project.id);
    return current?.active_deployment_id
      ? getDeployment(env.db, current.active_deployment_id)
      : null;
  };
  return {
    user,
    project,
    bindings,
    steps,
    zoneReads,
    applications,
    configure,
    send,
    deployBody,
    deploy,
    rollback,
    names,
    live,
    protect: (protectedProject: boolean) =>
      setProjectZeroTrustProtection(bindings, env.db, project.id, protectedProject),
    async record(work: () => Promise<unknown>): Promise<Array<string>> {
      steps.length = 0;
      await work();
      return [...steps];
    },
    /** Run `work` with one broken step, and report whether that step was reached. */
    async breakAt(at: Failure, work: () => Promise<unknown>): Promise<boolean> {
      steps.length = 0;
      failure = at;
      await work().catch(() => {});
      failure = undefined;
      return steps.length > at.at;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof platform>>;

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
      // The process died after it switched the route, with Access open for whichever side needs it.
      const abandoned = await createTestDeployment(env.db, fixture.project.id, 'pending');
      await env.db
        .update(deployments)
        .set({
          status: 'cutover',
          updated_at: '2020-01-01T00:00:00.000Z',
          manifest: JSON.stringify(fixture.deployBody(abandonedHasNames).manifest),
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
          ...(abandonedHasNames ? { subdomains: true } : {}),
        }),
      );
      // A reconcile meanwhile follows the deployment in cutover, so Access matches the dead one.
      await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id);
      expect(await fixture.names()).toMatchObject({
        access: abandonedHasNames,
        route: abandonedHasNames,
      });

      await settleDeploymentForSandboxDrain(fixture.bindings, env.db, abandoned.id);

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
        const names = await fixture.names();
        // Access may only still list the names while the route also belongs to a public project, or
        // once the route answers 404.
        expect(names.route && !names.access).toBe(false);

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

  it('refuses a protected project', async () => {
    const fixture = await platform();
    await fixture.protect(true);

    expect(await refusal(fixture)).toEqual({
      status: 409,
      error: 'subdomains_need_public_project',
      message:
        "routing.subdomains needs a public project, and previews is protected. Access doesn't cover names two levels deep, so anyone could open them. Put them on a public project of their own.",
    });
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
        'No certificate covers *.previews.example.app. A platform administrator can order one: https://void.cloud/guide/platform/installation/domains#project-subdomains. Nothing was changed.',
    });
  });

  it('names the missing token permission', async () => {
    const fixture = await platform({
      certificate: () =>
        Response.json(
          { success: false, errors: [{ code: 10_000, message: 'Authentication error' }] },
          { status: 403 },
        ),
    });

    expect(await refusal(fixture)).toMatchObject({
      status: 409,
      error: 'certificate_check_failed',
      message: expect.stringContaining('SSL and Certificates: Read'),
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

  it('refuses a rollback of a protected project before it changes anything', async () => {
    const fixture = await platform();
    const withNames = await fixture.deploy(true);
    const without = await fixture.deploy(false);
    await fixture.protect(true);

    fixture.steps.length = 0;
    const response = await fixture.send('/rollback', { deploymentId: withNames });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'subdomains_need_public_project' });
    expect(fixture.steps).toEqual([]);
    expect((await fixture.live())?.id).toBe(without);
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

  it('refuses a deploy when the project is protected while it runs', async () => {
    const fixture = await platform();
    const without = await fixture.deploy(false);
    const put = env.ROUTING.put.bind(env.ROUTING);
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, putOptions) => {
      await put(key, value, putOptions);
      if (key.startsWith('cutover-intent:')) {
        await fixture.protect(true);
      }
    });

    await expect(fixture.deploy(true)).rejects.toThrow('needs a public project');

    expect((await fixture.live())?.id).toBe(without);
    expect(await fixture.names()).toMatchObject({ access: false, route: false });
  });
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
