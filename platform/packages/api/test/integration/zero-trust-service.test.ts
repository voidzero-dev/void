import { eq, isNull } from 'drizzle-orm';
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
import { beginDeploymentCutover } from '../../src/db.ts';
import type { ApiEnv } from '../../src/env.ts';
import { FAST_MAINTENANCE_KEY } from '../../src/fast-maintenance.ts';
import { FAST_CRON, scheduled } from '../../src/index.ts';
import {
  domains,
  platformSettings,
  projects as projectTable,
  projectAuditEvents,
  projectZeroTrust,
} from '../../src/schema.ts';
import { readZeroTrustConfigurationStrict } from '../../src/zero-trust/configuration.ts';
import type { ZeroTrustConfigureInput } from '../../src/zero-trust/configuration.ts';
import {
  configurePlatformZeroTrust,
  disablePlatformZeroTrust,
  reconcilePlatformZeroTrust,
} from '../../src/zero-trust/installation.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as zeroTrustLock from '../../src/zero-trust/lock.ts';
import {
  cleanupProjectZeroTrust,
  initializeNewProjectZeroTrust,
  reconcileProjectZeroTrust,
  reconcileProjectZeroTrustDomains,
  setProjectZeroTrustManagedOAuth,
  setProjectZeroTrustProtection,
} from '../../src/zero-trust/project.ts';
import { resolveProjectZeroTrustRouting } from '../../src/zero-trust/routing.ts';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as zeroTrustState from '../../src/zero-trust/state.ts';
import { getProjectZeroTrustState } from '../../src/zero-trust/state.ts';
import { zeroTrustStatus } from '../../src/zero-trust/status.ts';
import {
  clearTables,
  createTestDeployment,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function platformBindings(): ApiEnv['Bindings'] {
  return {
    ...env,
    SITE_DOMAIN: 'apps.example.com',
    PLATFORM_INSTALLATION_ID: 'installation-test',
  } as unknown as ApiEnv['Bindings'];
}

const PROTECTED_CONFIGURATION: ZeroTrustConfigureInput = {
  apiToken: 'access-management-token',
  identityProviderIds: ['idp-1'],
  policyIds: ['policy-1'],
  protectNewProjects: true,
  publicApproval: 'project' as const,
  existingProjects: 'protected',
};

function accessApi(options?: {
  beforeCreateApplication?: (application: Record<string, unknown>) => Promise<void> | void;
  /** Accept writes but drop public path overrides. */
  stripOverrides?: () => boolean;
}) {
  const applications = new Map<string, Record<string, unknown>>();
  let nextApplication = 1;
  const requestBody = (init: RequestInit): Record<string, unknown> => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    return options?.stripOverrides?.() && Array.isArray(body.destinations)
      ? {
          ...body,
          destinations: body.destinations.map(
            ({ overrides: _overrides, ...destination }: Record<string, unknown>) => destination,
          ),
        }
      : body;
  };
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input.toString());
    const path = url.pathname.split('/access/')[1] ?? '';
    if (path === 'organizations') {
      return Response.json({
        success: true,
        result: { auth_domain: 'company.cloudflareaccess.com' },
      });
    }
    if (path === 'identity_providers/idp-1') {
      return Response.json({ success: true, result: { id: 'idp-1', name: 'Company SSO' } });
    }
    if (path === 'policies/policy-1' || path === 'policies/policy-2') {
      const id = path.split('/').at(-1)!;
      return Response.json({
        success: true,
        result: {
          id,
          decision: 'allow',
          include: [{ email_domain: { domain: 'example.com' } }],
        },
      });
    }
    if (path === 'apps' && init?.method === 'POST') {
      const body = requestBody(init);
      await options?.beforeCreateApplication?.(body);
      if ([...applications.values()].some((app) => app.domain === body.domain)) {
        return Response.json(
          { success: false, errors: [{ message: 'access.api.error.application_already_exists' }] },
          { status: 409 },
        );
      }
      const id = `app-${nextApplication++}`;
      const application = { ...body, id, aud: `aud-${id}` };
      applications.set(id, application);
      return Response.json({ success: true, result: application });
    }
    if (path === 'apps') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const perPage = Number(url.searchParams.get('per_page') ?? '100');
      const start = (page - 1) * perPage;
      return Response.json({
        success: true,
        result: [...applications.values()].slice(start, start + perPage),
      });
    }
    const policyMatch = path.match(/^apps\/([^/]+)\/policies$/);
    if (policyMatch) {
      return Response.json({
        success: true,
        result: applications.get(policyMatch[1])?.policies ?? [],
      });
    }
    const match = path.match(/^apps\/([^/]+)$/);
    if (match && init?.method === 'PUT') {
      const body = requestBody(init);
      const previous = applications.get(match[1]);
      const application = { ...body, id: match[1], aud: previous?.aud ?? `aud-${match[1]}` };
      applications.set(match[1], application);
      return Response.json({ success: true, result: application });
    }
    if (match && init?.method === 'DELETE') {
      applications.delete(match[1]);
      return Response.json({ success: true, result: { id: match[1] } });
    }
    if (match) {
      const application = applications.get(match[1]);
      return application
        ? Response.json({ success: true, result: application })
        : Response.json(
            { success: false, errors: [{ message: 'application not found' }] },
            { status: 404 },
          );
    }
    throw new Error(`unexpected Cloudflare request: ${url}`);
  });
  return { applications, fetcher };
}

describe('project Zero Trust reconciliation', () => {
  it('resumes, protects existing and new projects, and never touches the installer health exception', async () => {
    let failWildcard = true;
    const cloudflare = accessApi({
      beforeCreateApplication: (app) => {
        if (failWildcard && app.domain === '*.apps.example.com') {
          throw new Error('interrupted wildcard creation');
        }
      },
    });
    const existing = {
      id: 'installer-health',
      name: 'void-installation-health-dispatch-nonce',
      aud: 'installer-audience',
      type: 'self_hosted',
      domain: 'void-platform-health.apps.example.com/health',
      destinations: [{ type: 'public', uri: 'void-platform-health.apps.example.com/health' }],
      session_duration: '24h',
      policies: [{ decision: 'bypass', include: [{ everyone: {} }], require: [], exclude: [] }],
    };
    cloudflare.applications.set(existing.id, existing);
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    const owner = await createTestUser(env.db, 'installer-health-owner');
    const project = await createTestProject(env.db, owner.id, 'existing-protected-app');
    await expect(
      configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION),
    ).rejects.toThrow('interrupted wildcard creation');
    expect(await readZeroTrustConfigurationStrict(env.db)).toMatchObject({
      enabled: false,
      operation: { phase: 'wildcard' },
      healthApplication: null,
    });

    failWildcard = false;
    await reconcilePlatformZeroTrust(bindings, env.db);
    const configured = (await readZeroTrustConfigurationStrict(env.db))!;
    expect(configured.operation).toBeNull();
    expect(configured).toMatchObject({ healthApplication: null, healthApplicationName: null });
    expect(await getProjectZeroTrustState(env.db, project.id)).toMatchObject({
      desired_protected: true,
      effective_protected: true,
      status: 'ready',
    });
    const newProject = await createTestProject(env.db, owner.id, 'new-protected-app');
    await initializeNewProjectZeroTrust(bindings, env.db, newProject.id);
    expect(await getProjectZeroTrustState(env.db, newProject.id)).toMatchObject({
      desired_protected: true,
      effective_protected: true,
      status: 'ready',
    });
    await expect(zeroTrustStatus(bindings, env.db, { check: true })).resolves.toMatchObject({
      live: { present: true, drifted: false },
    });

    await reconcilePlatformZeroTrust(bindings, env.db);
    await disablePlatformZeroTrust(bindings, env.db);
    expect(cloudflare.applications.get(existing.id)).toEqual(existing);
    expect(
      cloudflare.fetcher.mock.calls.some(
        ([input, init]) =>
          (init?.method ?? 'GET') !== 'GET' && input.toString().includes(`/apps/${existing.id}`),
      ),
    ).toBe(false);
    expect(cloudflare.applications.size).toBe(1);
  });

  it('fails closed when saved routing configuration is malformed', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-malformed-owner');
    const project = await createTestProject(env.db, owner.id, 'zero-trust-malformed-app');
    await env.db.insert(projectZeroTrust).values({
      project_id: project.id,
      desired_protected: true,
      effective_protected: true,
      status: 'ready',
    });
    await env.db.insert(platformSettings).values({
      key: 'zeroTrust.configuration',
      value: { version: 999 },
    });

    await expect(resolveProjectZeroTrustRouting(env.db, project.id)).rejects.toThrow(
      'unsupported Zero Trust configuration version',
    );
  });

  it('rejects an existing-project selection on a resumed reconcile operation', async () => {
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const configuration = (await readZeroTrustConfigurationStrict(env.db))!;
    await env.db
      .update(platformSettings)
      .set({
        value: {
          ...configuration,
          operation: {
            id: 'reconcile-operation',
            kind: 'reconcile',
            phase: 'seed',
            owner: null,
            leaseExpiresAt: null,
            startedAt: new Date().toISOString(),
            existingProjects: 'protected',
          },
        },
      })
      .where(eq(platformSettings.key, 'zeroTrust.configuration'));

    await expect(readZeroTrustConfigurationStrict(env.db)).rejects.toThrow(
      'Zero Trust existing-project selection is inconsistent',
    );
  });

  it('blocks routing while enabled project protection state is missing or incomplete', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-routing-guard-owner');
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);

    const missing = await createTestProject(env.db, owner.id, 'zero-trust-missing-state');
    await expect(resolveProjectZeroTrustRouting(env.db, missing.id)).rejects.toThrow(
      'still being initialized',
    );

    const incomplete = await createTestProject(env.db, owner.id, 'zero-trust-incomplete-state');
    await env.db.insert(projectZeroTrust).values({
      project_id: incomplete.id,
      desired_protected: true,
      effective_protected: false,
      status: 'reconciling',
    });
    await expect(resolveProjectZeroTrustRouting(env.db, incomplete.id)).rejects.toThrow(
      'still reconciling',
    );
  });

  it('keeps protected routing until the project disable batch processes it', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-disable-routing-owner');
    const project = await createTestProject(env.db, owner.id, 'zero-trust-disable-routing');
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const configuration = (await readZeroTrustConfigurationStrict(env.db))!;
    await env.db
      .update(platformSettings)
      .set({
        value: {
          ...configuration,
          operation: {
            id: 'disable-operation',
            kind: 'disable',
            phase: 'projects',
            owner: null,
            leaseExpiresAt: null,
            startedAt: new Date().toISOString(),
            existingProjects: null,
          },
        },
      })
      .where(eq(platformSettings.key, 'zeroTrust.configuration'));

    await expect(resolveProjectZeroTrustRouting(env.db, project.id)).resolves.toMatchObject({
      teamDomain: 'https://company.cloudflareaccess.com',
      audiences: [
        {
          hostname: '*.apps.example.com',
          audience: expect.stringMatching(/^aud-app-/),
        },
      ],
    });
  });

  it('gives a protected project its own Managed OAuth application and routes its audience', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-owner');
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-app');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);

    const enabled = await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);
    expect(enabled).toMatchObject({
      managed_oauth: true,
      effective_protected: true,
      status: 'ready',
    });
    const application = cloudflare.applications.get(enabled.protected_application_id!)!;
    expect(application).toMatchObject({
      destinations: [{ type: 'public', uri: 'zero-trust-oauth-app.apps.example.com' }],
      oauth_configuration: { enabled: true },
      allowed_idps: ['idp-1'],
    });
    await expect(resolveProjectZeroTrustRouting(env.db, project.id)).resolves.toMatchObject({
      audiences: [
        { hostname: '*.apps.example.com' },
        { hostname: 'zero-trust-oauth-app.apps.example.com', audience: application.aud },
      ],
    });

    const disabled = await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, false);
    expect(disabled).toMatchObject({
      managed_oauth: false,
      protected_application_id: null,
      protected_application_platform_hostnames: null,
      status: 'ready',
    });
    expect(cloudflare.applications.has(application.id as string)).toBe(false);
    const routing = await resolveProjectZeroTrustRouting(env.db, project.id);
    expect(routing?.audiences.map((entry) => entry.hostname)).toEqual(['*.apps.example.com']);
  });

  it('switches a Managed OAuth project to public and back to protected', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-visibility-owner');
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-visibility');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);

    const madePublic = await setProjectZeroTrustProtection(bindings, env.db, project.id, false);
    expect(madePublic.row).toMatchObject({
      desired_protected: false,
      effective_protected: false,
      managed_oauth: false,
      protected_application_id: null,
      status: 'ready',
    });
    await expect(resolveProjectZeroTrustRouting(env.db, project.id)).resolves.toBeNull();

    const madeProtected = await setProjectZeroTrustProtection(bindings, env.db, project.id, true);
    expect(madeProtected.row).toMatchObject({
      desired_protected: true,
      effective_protected: true,
      managed_oauth: false,
      protected_application_id: null,
      bypass_application_id: null,
      status: 'ready',
    });
    expect(
      [...cloudflare.applications.values()].filter(
        (app) => app.domain === 'zero-trust-oauth-visibility.apps.example.com',
      ),
    ).toHaveLength(0);
    const audit = await env.db
      .select({ action: projectAuditEvents.action })
      .from(projectAuditEvents)
      .where(eq(projectAuditEvents.project_id, project.id))
      .orderBy(projectAuditEvents.seq);
    expect(audit.map((event) => event.action)).toEqual([
      'managed_oauth_on',
      'protection_off',
      'managed_oauth_off',
      'protection_on',
    ]);
  });

  it('keeps Managed OAuth while a public request waits, and turns it off once approved', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-approval-owner');
    const admin = await createTestUser(env.db, 'zero-trust-oauth-approval-admin');
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, {
      ...PROTECTED_CONFIGURATION,
      publicApproval: 'admin',
    });
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-approval');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    const enabled = await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);

    const asked = await setProjectZeroTrustProtection(bindings, env.db, project.id, false, {
      actorUserId: owner.id,
    });
    expect(asked.held).toBe(true);
    expect(await getProjectZeroTrustState(env.db, project.id)).toMatchObject({
      managed_oauth: true,
      protected_application_id: enabled.protected_application_id,
      status: 'ready',
    });

    const approved = await setProjectZeroTrustProtection(bindings, env.db, project.id, false, {
      requester: { userId: admin.id, via: 'operator' },
    });
    expect(approved.row).toMatchObject({ managed_oauth: false, effective_protected: false });
    expect(cloudflare.applications.has(enabled.protected_application_id!)).toBe(false);
  });

  it('turns Managed OAuth off when the platform disables Zero Trust', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-disable-owner');
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-platform-off');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);

    await disablePlatformZeroTrust(bindings, env.db);
    expect(await getProjectZeroTrustState(env.db, project.id)).toMatchObject({
      managed_oauth: false,
      protected_application_id: null,
      protected_application_platform_hostnames: null,
    });
    expect(cloudflare.applications.size).toBe(0);
    const audit = await env.db
      .select({ action: projectAuditEvents.action, actor: projectAuditEvents.actor_kind })
      .from(projectAuditEvents)
      .where(eq(projectAuditEvents.project_id, project.id))
      .orderBy(projectAuditEvents.seq);
    expect(audit).toEqual([
      { action: 'managed_oauth_on', actor: 'system' },
      { action: 'managed_oauth_off', actor: 'system' },
    ]);
  });

  it('blocks routing until a deleted Managed OAuth application is replaced', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-replaced-owner');
    const cloudflare = accessApi();
    const hostname = 'zero-trust-oauth-replaced.apps.example.com';
    let dropResponse = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const response = await cloudflare.fetcher(input, init);
      if (dropResponse && init?.method === 'POST' && String(init.body).includes(hostname)) {
        dropResponse = false;
        throw new Error('connection reset');
      }
      return response;
    });
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-replaced');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    const enabled = await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);
    cloudflare.applications.delete(enabled.protected_application_id!);

    dropResponse = true;
    await expect(reconcileProjectZeroTrust(bindings, env.db, project.id)).rejects.toThrow();
    await expect(resolveProjectZeroTrustRouting(env.db, project.id)).rejects.toThrow(
      'still reconciling',
    );

    const repaired = await reconcileProjectZeroTrust(bindings, env.db, project.id);
    const [replacement] = [...cloudflare.applications.values()].filter(
      (app) => app.domain === hostname,
    );
    expect(repaired).toMatchObject({
      status: 'ready',
      protected_application_platform_pending: false,
      protected_application_audience: replacement.aud,
    });
    await expect(resolveProjectZeroTrustRouting(env.db, project.id)).resolves.toMatchObject({
      audiences: expect.arrayContaining([{ hostname, audience: replacement.aud }]),
    });
  });

  it('blocks routing when the transaction that replaces a Managed OAuth application dies', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-evicted-owner');
    const cloudflare = accessApi();
    const hostname = 'zero-trust-oauth-evicted.apps.example.com';
    let evict = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const response = await cloudflare.fetcher(input, init);
      if (evict && init?.method === 'POST' && String(init.body).includes(hostname)) {
        evict = false;
        vi.spyOn(zeroTrustState, 'markProjectError').mockRejectedValueOnce(
          new Error('worker evicted'),
        );
        throw new Error('connection reset');
      }
      return response;
    });
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-evicted');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    const enabled = await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);
    cloudflare.applications.delete(enabled.protected_application_id!);

    evict = true;
    await expect(reconcileProjectZeroTrust(bindings, env.db, project.id)).rejects.toThrow(
      'worker evicted',
    );
    await expect(resolveProjectZeroTrustRouting(env.db, project.id)).rejects.toThrow(
      'still reconciling',
    );

    const repaired = await reconcileProjectZeroTrust(bindings, env.db, project.id);
    const [replacement] = [...cloudflare.applications.values()].filter(
      (app) => app.domain === hostname,
    );
    expect(repaired).toMatchObject({
      status: 'ready',
      last_error: null,
      protected_application_platform_pending: false,
      protected_application_audience: replacement.aud,
    });
  });

  it('settles when Managed OAuth is turned off while its replacement waits for the flag', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-race-owner');
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-race');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    const enabled = await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);
    cloudflare.applications.delete(enabled.protected_application_id!);
    const lock = zeroTrustLock.withProjectZeroTrustLock;
    let calls = 0;
    // The third lock commits the flag, after the first reconcile asked for it.
    vi.spyOn(zeroTrustLock, 'withProjectZeroTrustLock').mockImplementation(async (...args) => {
      if (++calls === 3) {
        await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, false);
      }
      return lock(...args);
    });

    await expect(reconcileProjectZeroTrust(bindings, env.db, project.id)).resolves.toMatchObject({
      status: 'ready',
      managed_oauth: false,
      protected_application_platform_pending: false,
    });
    const routing = await resolveProjectZeroTrustRouting(env.db, project.id);
    expect(routing?.audiences.map((entry) => entry.hostname)).toEqual(['*.apps.example.com']);
  });

  it('refuses Managed OAuth while protection is still being applied', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-unsettled-owner');
    const cloudflare = accessApi();
    let refusePut = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (refusePut && init?.method === 'PUT') {
        return Response.json({ success: false, errors: [{ message: 'refused' }] }, { status: 500 });
      }
      return cloudflare.fetcher(input, init);
    });
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, {
      ...PROTECTED_CONFIGURATION,
      managePublicCustomDomains: true,
    });
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-unsettled');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    await setProjectZeroTrustProtection(bindings, env.db, project.id, false);
    await env.db.insert(domains).values({
      id: 'domain-oauth-unsettled',
      project_id: project.id,
      hostname: 'unsettled.example.com',
      cf_hostname_id: 'cf-domain-oauth-unsettled',
      status: 'active',
    });
    await env.ROUTING.put(project.slug, JSON.stringify({ worker: 'test' }));
    await env.ROUTING.put('domain:unsettled.example.com', JSON.stringify({ worker: 'test' }));
    const bypass = await reconcileProjectZeroTrustDomains(bindings, env.db, project.id);
    refusePut = true;
    await expect(
      setProjectZeroTrustProtection(bindings, env.db, project.id, true),
    ).rejects.toThrow();
    refusePut = false;

    await expect(
      setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true),
    ).rejects.toThrow('let that finish');
    const madePublic = await setProjectZeroTrustProtection(bindings, env.db, project.id, false);
    expect(madePublic.row).toMatchObject({
      status: 'ready',
      managed_oauth: false,
      protected_application_id: bypass?.protected_application_id,
    });
  });

  it('refuses Managed OAuth on a public project and on the platform health hostname', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-refused-owner');
    vi.stubGlobal('fetch', accessApi().fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const publicProject = await createTestProject(env.db, owner.id, 'zero-trust-oauth-public');
    await initializeNewProjectZeroTrust(bindings, env.db, publicProject.id);
    await setProjectZeroTrustProtection(bindings, env.db, publicProject.id, false);
    await expect(
      setProjectZeroTrustManagedOAuth(bindings, env.db, publicProject.id, true),
    ).rejects.toThrow('Protect the project, and let that finish, before turning on Managed OAuth.');
    expect(await getProjectZeroTrustState(env.db, publicProject.id)).toMatchObject({
      managed_oauth: false,
      status: 'ready',
    });

    const health = await createTestProject(env.db, owner.id, 'void-platform-health');
    await initializeNewProjectZeroTrust(bindings, env.db, health.id);
    await expect(
      setProjectZeroTrustManagedOAuth(bindings, env.db, health.id, true),
    ).rejects.toThrow('not available on the platform health hostname');
  });

  it('keeps routing when an unrelated write to a Managed OAuth application fails', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-unrelated-owner');
    const cloudflare = accessApi();
    let failPut = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (failPut && init?.method === 'PUT') {
        failPut = false;
        throw new Error('connection reset');
      }
      return cloudflare.fetcher(input, init);
    });
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-unrelated');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);
    const before = await resolveProjectZeroTrustRouting(env.db, project.id);
    await env.db.insert(domains).values({
      id: 'domain-oauth-unrelated',
      project_id: project.id,
      hostname: 'unrelated.example.com',
      cf_hostname_id: 'cf-domain-oauth-unrelated',
      status: 'active',
    });
    await env.ROUTING.put(project.slug, JSON.stringify({ worker: 'test' }));
    await env.ROUTING.put('domain:unrelated.example.com', JSON.stringify({ worker: 'test' }));
    failPut = true;
    await expect(reconcileProjectZeroTrustDomains(bindings, env.db, project.id)).rejects.toThrow();
    expect(await getProjectZeroTrustState(env.db, project.id)).toMatchObject({
      protected_application_platform_pending: false,
    });
    const routing = await resolveProjectZeroTrustRouting(env.db, project.id);
    expect(routing?.audiences).toEqual(
      expect.arrayContaining(
        before?.audiences.filter((entry) => !entry.hostname.includes('*')) ?? [],
      ),
    );
  });

  it('makes a project public after the Managed OAuth create response was lost', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-lost-owner');
    const cloudflare = accessApi();
    const hostname = 'zero-trust-oauth-lost.apps.example.com';
    let dropResponse = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const response = await cloudflare.fetcher(input, init);
      if (dropResponse && init?.method === 'POST' && String(init.body).includes(hostname)) {
        dropResponse = false;
        throw new Error('connection reset');
      }
      return response;
    });
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-lost');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    dropResponse = true;
    await expect(
      setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true),
    ).rejects.toThrow();
    expect(await getProjectZeroTrustState(env.db, project.id)).toMatchObject({
      protected_application_id: null,
    });

    const madePublic = await setProjectZeroTrustProtection(bindings, env.db, project.id, false);
    expect(madePublic.row).toMatchObject({
      desired_protected: false,
      effective_protected: false,
      status: 'ready',
    });
    expect([...cloudflare.applications.values()].filter((app) => app.domain === hostname)).toEqual([
      expect.objectContaining({ id: madePublic.row.bypass_application_id }),
    ]);
  });

  it('goes public after the PUT that adds the platform hostname lost its response', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-lost-put-owner');
    const cloudflare = accessApi();
    const hostname = 'zero-trust-oauth-lost-put.apps.example.com';
    let dropResponse = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const response = await cloudflare.fetcher(input, init);
      if (dropResponse && init?.method === 'PUT' && String(init.body).includes(hostname)) {
        dropResponse = false;
        throw new Error('connection reset');
      }
      return response;
    });
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-lost-put');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    await env.db.insert(domains).values({
      id: 'domain-oauth-lost-put',
      project_id: project.id,
      hostname: 'lost-put.example.com',
      cf_hostname_id: 'cf-domain-oauth-lost-put',
      status: 'active',
    });
    await env.ROUTING.put(project.slug, JSON.stringify({ worker: 'test' }));
    await env.ROUTING.put('domain:lost-put.example.com', JSON.stringify({ worker: 'test' }));
    await reconcileProjectZeroTrustDomains(bindings, env.db, project.id);
    const confirmed = await resolveProjectZeroTrustRouting(env.db, project.id);
    dropResponse = true;
    await expect(
      setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true),
    ).rejects.toThrow();
    expect(confirmed).not.toBeNull();
    // Cloudflare may already require the new audience, so a deploy must wait.
    await expect(resolveProjectZeroTrustRouting(env.db, project.id)).rejects.toThrow(
      'still reconciling',
    );

    const madePublic = await setProjectZeroTrustProtection(bindings, env.db, project.id, false);
    expect(madePublic.row).toMatchObject({ effective_protected: false, status: 'ready' });
    expect([...cloudflare.applications.values()].filter((app) => app.domain === hostname)).toEqual([
      expect.objectContaining({ id: madePublic.row.bypass_application_id }),
    ]);
  });

  it('blocks routing after disabling Managed OAuth lost its response', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-lost-disable-owner');
    const cloudflare = accessApi();
    let dropResponse = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const response = await cloudflare.fetcher(input, init);
      if (dropResponse && init?.method === 'DELETE') {
        dropResponse = false;
        throw new Error('connection reset');
      }
      return response;
    });
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-lost-disable');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);
    dropResponse = true;
    await expect(
      setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, false),
    ).rejects.toThrow();
    await expect(resolveProjectZeroTrustRouting(env.db, project.id)).rejects.toThrow(
      'still reconciling',
    );
    await expect(
      setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, false),
    ).resolves.toMatchObject({ status: 'ready', protected_application_platform_pending: false });
    const routing = await resolveProjectZeroTrustRouting(env.db, project.id);
    expect(routing?.audiences.map((entry) => entry.hostname)).toEqual(['*.apps.example.com']);
  });

  it('recovers a public custom-domain bypass after Managed OAuth without deleting it', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-public-lost-owner');
    const cloudflare = accessApi();
    let dropResponse = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const response = await cloudflare.fetcher(input, init);
      if (
        dropResponse &&
        init?.method === 'POST' &&
        String(init.body).includes('public-lost.example.com')
      ) {
        dropResponse = false;
        throw new Error('connection reset');
      }
      return response;
    });
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, {
      ...PROTECTED_CONFIGURATION,
      managePublicCustomDomains: true,
    });
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-public-lost');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true);
    await setProjectZeroTrustProtection(bindings, env.db, project.id, false);
    await env.db.insert(domains).values({
      id: 'domain-oauth-public-lost',
      project_id: project.id,
      hostname: 'public-lost.example.com',
      cf_hostname_id: 'cf-domain-oauth-public-lost',
      status: 'active',
    });
    await env.ROUTING.put('domain:public-lost.example.com', JSON.stringify({ worker: 'test' }));
    dropResponse = true;
    await expect(reconcileProjectZeroTrustDomains(bindings, env.db, project.id)).rejects.toThrow();
    const [created] = [...cloudflare.applications.values()].filter(
      (app) => app.domain === 'public-lost.example.com',
    );
    expect(created).toBeDefined();

    cloudflare.fetcher.mockClear();
    const recovered = await reconcileProjectZeroTrustDomains(bindings, env.db, project.id);
    expect(recovered).toMatchObject({ status: 'ready', protected_application_id: created.id });
    expect(cloudflare.fetcher.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('refuses Managed OAuth before saving it when the destinations exceed the Access limit', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-oauth-limit-owner');
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const project = await createTestProject(env.db, owner.id, 'zero-trust-oauth-limit');
    await initializeNewProjectZeroTrust(bindings, env.db, project.id);
    await env.db.insert(domains).values(
      Array.from({ length: 98 }, (_, index) => ({
        id: `domain-oauth-limit-${index}`,
        project_id: project.id,
        hostname: `limit-${index}.example.com`,
        cf_hostname_id: `cf-domain-oauth-limit-${index}`,
        status: 'active' as const,
      })),
    );
    await env.ROUTING.put(project.slug, JSON.stringify({ worker: 'test' }));
    for (let index = 0; index < 99; index++) {
      await env.ROUTING.put(
        `domain:limit-${index}.example.com`,
        JSON.stringify({ worker: 'test' }),
      );
    }
    await expect(
      setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true),
    ).resolves.toMatchObject({ managed_oauth: true, status: 'ready' });
    await setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, false);

    await env.db.insert(domains).values({
      id: 'domain-oauth-limit-98',
      project_id: project.id,
      hostname: 'limit-98.example.com',
      cf_hostname_id: 'cf-domain-oauth-limit-98',
      status: 'active',
    });
    const before = await getProjectZeroTrustState(env.db, project.id);
    await expect(
      setProjectZeroTrustManagedOAuth(bindings, env.db, project.id, true),
    ).rejects.toThrow('at most 98 custom domains');
    expect(await getProjectZeroTrustState(env.db, project.id)).toEqual(before);
  });

  it('keeps working on applications from before SameSite=Lax until reconcile sets it', async () => {
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    const owner = await createTestUser(env.db, 'older-cookie-owner');
    const project = await createTestProject(env.db, owner.id, 'older-cookie-app');
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const [shared] = [...cloudflare.applications.values()];
    expect(shared).toMatchObject({
      domain: '*.apps.example.com',
      same_site_cookie_attribute: 'lax',
    });
    delete shared.same_site_cookie_attribute;

    // Changing protection, creating a project and deploying need no reconcile first.
    for (const isProtected of [false, true]) {
      await setProjectZeroTrustProtection(bindings, env.db, project.id, isProtected);
      expect(await getProjectZeroTrustState(env.db, project.id)).toMatchObject({
        effective_protected: isProtected,
        status: 'ready',
      });
    }
    const newProject = await createTestProject(env.db, owner.id, 'newer-cookie-app');
    await initializeNewProjectZeroTrust(bindings, env.db, newProject.id);
    for (const { id } of [project, newProject]) {
      const deployment = await createTestDeployment(env.db, id, 'pending');
      expect(await beginDeploymentCutover(env.db, deployment.id)).toBe(true);
      expect(await resolveProjectZeroTrustRouting(env.db, id)).toMatchObject({
        audiences: expect.arrayContaining([
          { hostname: '*.apps.example.com', audience: shared.aud },
        ]),
      });
    }
    expect(cloudflare.applications.get(String(shared.id))).not.toHaveProperty(
      'same_site_cookie_attribute',
    );
    await expect(zeroTrustStatus(bindings, env.db, { check: true })).resolves.toMatchObject({
      enabled: true,
      status: 'ready',
      live: { present: true, drifted: true },
    });
  });

  it('sets SameSite=Lax on older applications when reconciled', async () => {
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const [shared] = [...cloudflare.applications.values()];
    delete shared.same_site_cookie_attribute;

    for (let run = 0; run < 2; run++) {
      await reconcilePlatformZeroTrust(bindings, env.db);
      expect([...cloudflare.applications.values()]).toEqual([
        { ...shared, same_site_cookie_attribute: 'lax' },
      ]);
    }
    await expect(zeroTrustStatus(bindings, env.db, { check: true })).resolves.toMatchObject({
      live: { present: true, drifted: false },
    });
  });

  it('reports wildcard drift when the platform application domain changes', async () => {
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);

    await expect(
      zeroTrustStatus({ ...bindings, SITE_DOMAIN: 'new.example.com' }, env.db, { check: true }),
    ).resolves.toMatchObject({ checked: true, live: { present: true, drifted: true } });
    cloudflare.fetcher.mockClear();
    // Reads use saved state unless an operator asks for the live check.
    await expect(
      zeroTrustStatus({ ...bindings, SITE_DOMAIN: 'new.example.com' }, env.db),
    ).resolves.toMatchObject({ enabled: true, status: 'ready', checked: false, live: null });
    expect(cloudflare.fetcher).not.toHaveBeenCalled();
  });

  it('opens only /health on the platform health hostname with a public path override', async () => {
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    const destinations = [
      { type: 'public', uri: '*.apps.example.com' },
      {
        type: 'public',
        uri: 'void-platform-health.apps.example.com',
        overrides: [{ behavior: 'public', path_pattern: '/health' }],
      },
    ];

    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);

    const configured = (await readZeroTrustConfigurationStrict(env.db))!;
    expect(configured).toMatchObject({ healthApplication: null, healthApplicationName: null });
    const shared = configured.wildcardApplication!.id;
    // The shared application is the only one; no separate bypass exists.
    expect([...cloudflare.applications.keys()]).toEqual([shared]);
    expect(cloudflare.applications.get(shared)?.destinations).toEqual(destinations);
    await expect(zeroTrustStatus(bindings, env.db, { check: true })).resolves.toMatchObject({
      live: { present: true, drifted: false },
    });

    // Without the override, health probes would meet Access.
    cloudflare.applications.set(shared, {
      ...cloudflare.applications.get(shared),
      destinations: destinations.map(({ type, uri }) => ({ type, uri })),
    });
    await expect(zeroTrustStatus(bindings, env.db, { check: true })).resolves.toMatchObject({
      live: { present: true, drifted: true },
    });
    await reconcilePlatformZeroTrust(bindings, env.db);
    expect(cloudflare.applications.get(shared)?.destinations).toEqual(destinations);

    await disablePlatformZeroTrust(bindings, env.db);
    expect(cloudflare.applications.size).toBe(0);
  });

  it('opens /health on the dispatch host of a workers.dev-only installation', async () => {
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = {
      ...env,
      SITE_DOMAIN: 'test-account.workers.dev',
      DISPATCH_WORKER_NAME: 'void-example-dispatch',
      PLATFORM_INSTALLATION_ID: 'example-123456abcdef',
      PLATFORM_APPLICATION: JSON.stringify({
        baseDomain: 'test-account.workers.dev',
        zoneName: '',
        dedicatedZone: false,
        workersDev: { subdomain: 'test-account', installationId: 'example-123456abcdef' },
      }),
    } as unknown as ApiEnv['Bindings'];
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    expect((await readZeroTrustConfigurationStrict(env.db))!.healthApplication).toBeNull();
    expect([...cloudflare.applications.values()].map((app) => app.destinations)).toEqual([
      [
        { type: 'public', uri: 'void-123456abcdef-*.test-account.workers.dev' },
        {
          type: 'public',
          uri: 'void-example-dispatch.test-account.workers.dev',
          overrides: [{ behavior: 'public', path_pattern: '/health' }],
        },
      ],
    ]);
  });

  it('replaces the health bypass of an older version once Cloudflare keeps the override', async () => {
    let strip = false;
    const cloudflare = accessApi({ stripOverrides: () => strip });
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();
    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);
    const configured = (await readZeroTrustConfigurationStrict(env.db))!;
    const shared = configured.wildcardApplication!.id;
    const destination = 'void-platform-health.apps.example.com/health';
    const saveHealthApplication = async (id: string, name: string, ownName: string) => {
      cloudflare.applications.set(id, { id, name, aud: `aud-${id}`, domain: destination });
      await env.db
        .update(platformSettings)
        .set({
          value: {
            ...(await readZeroTrustConfigurationStrict(env.db))!,
            healthApplicationName: ownName,
            healthApplication: { id, name, audience: `aud-${id}`, destinations: [destination] },
          },
        })
        .where(eq(platformSettings.key, 'zeroTrust.configuration'));
    };
    // As saved by an older version: a Void-owned bypass and no override.
    await saveHealthApplication('bypass', 'void-platform-health', 'void-platform-health');
    cloudflare.applications.set(shared, {
      ...cloudflare.applications.get(shared),
      destinations: [{ type: 'public', uri: '*.apps.example.com' }],
    });
    await expect(zeroTrustStatus(bindings, env.db, { check: true })).resolves.toMatchObject({
      live: { present: true, drifted: true },
    });

    // The bypass stays until Cloudflare has kept the override.
    strip = true;
    await expect(reconcilePlatformZeroTrust(bindings, env.db)).rejects.toThrow(
      'Cloudflare Access did not retain the requested application configuration.',
    );
    expect(cloudflare.applications.has('bypass')).toBe(true);
    expect((await readZeroTrustConfigurationStrict(env.db))!.healthApplication?.id).toBe('bypass');

    strip = false;
    await reconcilePlatformZeroTrust(bindings, env.db);
    expect(await readZeroTrustConfigurationStrict(env.db)).toMatchObject({
      healthApplicationName: null,
      healthApplication: null,
      operation: null,
    });
    expect([...cloudflare.applications.keys()]).toEqual([shared]);
    await expect(zeroTrustStatus(bindings, env.db, { check: true })).resolves.toMatchObject({
      live: { present: true, drifted: false },
    });

    // An installer- or operator-owned bypass is forgotten, never deleted.
    await saveHealthApplication('installer', 'void-installation-health', 'void-platform-health');
    await reconcilePlatformZeroTrust(bindings, env.db);
    expect(cloudflare.applications.has('installer')).toBe(true);
    expect((await readZeroTrustConfigurationStrict(env.db))!.healthApplication).toBeNull();
  });

  // Exercises several persisted reconciliation batches across more than 100 projects.
  it('bounds installation work and resumes it on the fast maintenance tier', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-bounded-owner');
    await env.db.insert(projectTable).values(
      Array.from({ length: 101 }, (_, index) => ({
        id: `proj_bounded${index}`,
        user_id: owner.id,
        slug: `zero-trust-bounded-${index}`,
      })),
    );
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();

    const initial = await configurePlatformZeroTrust(bindings, env.db, {
      apiToken: 'access-management-token',
      identityProviderIds: ['idp-1'],
      policyIds: ['policy-1'],
      protectNewProjects: true,
      publicApproval: 'project' as const,
      existingProjects: 'public',
    });
    expect(initial).toMatchObject({
      status: 'configuring',
      operation: { kind: 'configure', phase: 'seed' },
    });
    const [unseeded] = await env.db
      .select({ id: projectTable.id })
      .from(projectTable)
      .leftJoin(projectZeroTrust, eq(projectZeroTrust.project_id, projectTable.id))
      .where(isNull(projectZeroTrust.project_id))
      .limit(1);
    expect(unseeded).toBeDefined();
    await expect(
      initializeNewProjectZeroTrust(bindings, env.db, unseeded.id),
    ).resolves.toMatchObject({ desired_protected: false, status: 'reconciling' });

    // Configuration is saved by an operator request, which arms the fast tier.
    await env.ROUTING.put(FAST_MAINTENANCE_KEY, 'armed');
    const controller = {
      cron: FAST_CRON,
      scheduledTime: Date.now(),
    } as ScheduledController;
    const context = {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    await scheduled(controller, bindings, context);
    expect(await readZeroTrustConfigurationStrict(env.db)).toMatchObject({
      lastError: null,
      operation: { kind: 'configure', phase: 'public-bypasses' },
    });

    // Public projects finish in the public-bypass phase, so the projects
    // phase has nothing left to repeat and the operation completes.
    await scheduled(controller, bindings, context);
    const completed = (await readZeroTrustConfigurationStrict(env.db))!;
    expect(completed).toMatchObject({ lastError: null, operation: null });
    const bypassWrites = new Map<string, number>();
    for (const [input, init] of cloudflare.fetcher.mock.calls) {
      if ((init?.method === 'POST' || init?.method === 'PUT') && String(input).includes('/apps')) {
        const name = String(JSON.parse(String(init.body)).name);
        if (name.includes('-public-')) {
          bypassWrites.set(name, (bypassWrites.get(name) ?? 0) + 1);
        }
      }
    }
    expect(bypassWrites.size).toBe(101);
    // Only the project initialized during the operation is written twice:
    // once at creation and once by the operation batch.
    expect([...bypassWrites.values()].filter((count) => count > 1)).toHaveLength(1);
    expect(
      await env.db
        .select({ id: projectZeroTrust.project_id })
        .from(projectZeroTrust)
        .where(isNull(projectZeroTrust.reconciled_operation)),
    ).toEqual([]);
  }, 10_000);

  it('creates public exceptions before the wildcard app and preserves owner opt-outs on reconfigure', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-owner');
    const protectedProject = await createTestProject(env.db, owner.id, 'protected-app');
    const publicProject = await createTestProject(env.db, owner.id, 'public-app');
    const cloudflare = accessApi();
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();

    await configurePlatformZeroTrust(bindings, env.db, {
      apiToken: 'access-management-token',
      identityProviderIds: ['idp-1'],
      policyIds: ['policy-1'],
      protectNewProjects: true,
      publicApproval: 'project' as const,
      existingProjects: 'public',
    });

    expect(await getProjectZeroTrustState(env.db, protectedProject.id)).toMatchObject({
      desired_protected: false,
      effective_protected: false,
      status: 'ready',
    });
    expect(await getProjectZeroTrustState(env.db, publicProject.id)).toMatchObject({
      desired_protected: false,
      effective_protected: false,
      status: 'ready',
    });
    expect(
      [...cloudflare.applications.values()].filter((application) =>
        String(application.name).includes('-public-'),
      ),
    ).toHaveLength(2);
    expect(
      [...cloudflare.applications.values()].some((application) =>
        String(application.domain).startsWith('*.'),
      ),
    ).toBe(true);
    expect(
      [...cloudflare.applications.values()].find((application) =>
        String(application.domain).startsWith('*.'),
      )?.name,
    ).toMatch(/^void-installation-test-[a-f0-9]{16}-[a-f0-9]{32}-project-zero-trust$/);

    await setProjectZeroTrustProtection(bindings, env.db, protectedProject.id, true);
    expect(await getProjectZeroTrustState(env.db, protectedProject.id)).toMatchObject({
      desired_protected: true,
      effective_protected: true,
      status: 'ready',
    });

    await configurePlatformZeroTrust(bindings, env.db, {
      apiToken: 'replacement-access-token',
      identityProviderIds: ['idp-1'],
      policyIds: ['policy-2'],
      protectNewProjects: false,
      publicApproval: 'project' as const,
    });

    expect(await getProjectZeroTrustState(env.db, protectedProject.id)).toMatchObject({
      desired_protected: true,
      effective_protected: true,
      status: 'ready',
    });
    expect(await getProjectZeroTrustState(env.db, publicProject.id)).toMatchObject({
      desired_protected: false,
      effective_protected: false,
      status: 'ready',
    });
    expect(
      [...cloudflare.applications.values()].find((application) =>
        String(application.domain).startsWith('*.'),
      )?.policies,
    ).toEqual([{ id: 'policy-2', precedence: 1 }]);
  });

  it('serializes a newer protected intent behind an in-flight public transition', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-race-owner');
    const project = await createTestProject(env.db, owner.id, 'zero-trust-race-app');
    await env.db.insert(domains).values({
      id: 'domain-zero-trust-race',
      project_id: project.id,
      hostname: 'race.example.com',
      cf_hostname_id: 'cf-domain-zero-trust-race',
      status: 'active',
    });
    await env.ROUTING.put(project.slug, JSON.stringify({ worker: 'test' }));
    await env.ROUTING.put('domain:race.example.com', JSON.stringify({ worker: 'test' }));

    let releaseBypassCreation = () => {};
    const bypassCreationReleased = new Promise<void>((resolve) => {
      releaseBypassCreation = resolve;
    });
    let reportBypassCreation = () => {};
    const bypassCreationStarted = new Promise<void>((resolve) => {
      reportBypassCreation = resolve;
    });
    const cloudflare = accessApi({
      beforeCreateApplication: async (application) => {
        if (String(application.name).includes('-public-')) {
          reportBypassCreation();
          await bypassCreationReleased;
        }
      },
    });
    vi.stubGlobal('fetch', cloudflare.fetcher);
    const bindings = platformBindings();

    await configurePlatformZeroTrust(bindings, env.db, PROTECTED_CONFIGURATION);

    const publicTransition = setProjectZeroTrustProtection(bindings, env.db, project.id, false);
    await bypassCreationStarted;

    const protectedTransition = setProjectZeroTrustProtection(bindings, env.db, project.id, true);
    releaseBypassCreation();

    await expect(publicTransition).resolves.toMatchObject({
      row: { status: 'ready', desired_protected: false },
    });
    await expect(protectedTransition).resolves.toMatchObject({
      row: { status: 'ready', desired_protected: true },
    });
    expect(await getProjectZeroTrustState(env.db, project.id)).toMatchObject({
      desired_protected: true,
      effective_protected: true,
      status: 'ready',
      bypass_application_id: null,
      bypass_application_name: null,
    });
    expect(
      [...cloudflare.applications.values()].some((application) =>
        String(application.name).includes('-public-'),
      ),
    ).toBe(false);
    expect(JSON.parse((await env.ROUTING.get(project.slug))!)).toMatchObject({
      zeroTrust: {
        teamDomain: 'https://company.cloudflareaccess.com',
        audiences: [
          {
            hostname: '*.apps.example.com',
            audience: expect.stringMatching(/^aud-app-/),
          },
          {
            hostname: 'race.example.com',
            audience: expect.stringMatching(/^aud-app-/),
          },
        ],
      },
    });
    expect(JSON.parse((await env.ROUTING.get('domain:race.example.com'))!)).toMatchObject({
      zeroTrust: {
        audiences: expect.arrayContaining([
          {
            hostname: 'race.example.com',
            audience: expect.stringMatching(/^aud-app-/),
          },
        ]),
      },
    });
  });

  it('preserves cleanup handles when the management configuration is unavailable', async () => {
    const owner = await createTestUser(env.db, 'zero-trust-cleanup-owner');
    const project = await createTestProject(env.db, owner.id, 'zero-trust-cleanup-app');
    await env.db.insert(projectZeroTrust).values({
      project_id: project.id,
      desired_protected: false,
      effective_protected: false,
      status: 'reconciling',
      bypass_application_id: 'app-cleanup',
      bypass_application_name: 'void-installation-public-cleanup',
    });

    await expect(
      cleanupProjectZeroTrust(env as unknown as ApiEnv['Bindings'], env.db, project.id),
    ).rejects.toThrow('managed Access applications cannot be safely deleted');
    expect(await getProjectZeroTrustState(env.db, project.id)).toMatchObject({
      bypass_application_id: 'app-cleanup',
    });
  });
});
