import { eq } from 'drizzle-orm';
import { vi } from 'vite-plus/test';
import { computeAssetHash } from '../../src/assets.ts';
import { getDeployment, getProject } from '../../src/db.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { deployments, projects } from '../../src/schema.ts';
import { configurePlatformZeroTrust } from '../../src/zero-trust/installation.ts';
import { setProjectZeroTrustProtection } from '../../src/zero-trust/project.ts';
import {
  createTestDeployment,
  createTestProject,
  createTestUser,
  mockCfApi,
  readAllEvents,
  stageUploadedAsset,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

export const NAMES = '*.previews.example.app';
export const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

type Failure = { at: number; applied: boolean };
type Audiences = { audiences: ReadonlyArray<{ hostname: string; audience: string }> };

/**
 * One public project on a platform with Zero Trust, in front of a stateful Cloudflare Access. Every
 * Access write and every write of the project's route is one step in `steps`. `fail` breaks one step,
 * before it takes effect or, with `applied`, after it did but before its answer arrived.
 */
export async function createSubdomainPlatform(
  env: TestEnv,
  options: {
    certificate?: () => Response | undefined;
    zeroTrust?: boolean;
    bindings?: object;
    /** Answers other Cloudflare requests, such as those for the zone of a project domain. */
    cloudflare?: (
      url: URL,
      init?: RequestInit,
    ) => Response | undefined | Promise<Response | undefined>;
    /** Deploy a Worker app instead of a static site. */
    worker?: boolean;
  } = {},
) {
  const applications = new Map<string, Record<string, unknown>>();
  const steps: Array<string> = [];
  const zoneReads: Array<string> = [];
  const duplicates: Array<string> = [];
  let onStep: (() => void) | undefined;
  let failure: Failure | undefined;
  let nextApplication = 1;

  const step = async <T>(name: string, apply: () => T | Promise<T>): Promise<T> => {
    steps.push(name);
    const fails = failure && steps.length - 1 === failure.at;
    if (fails && !failure?.applied) {
      throw new TypeError(`injected failure at ${name}`);
    }
    const result = await apply();
    onStep?.();
    if (fails) {
      throw new TypeError(`injected lost answer at ${name}`);
    }
    return result;
  };
  /** Void must never give one destination to two applications: Cloudflare may refuse it. */
  const assertUnclaimed = (body: Record<string, unknown>, id?: string) => {
    for (const [otherId, other] of applications) {
      const shared = destinations(body).filter((uri) => destinations(other).includes(uri));
      if (otherId !== id && shared.length > 0) {
        duplicates.push(...shared);
      }
    }
  };
  const destinations = (application: Record<string, unknown> | undefined) =>
    ((application?.destinations ?? []) as Array<{ uri: string }>).map(({ uri }) => uri);
  const exception = () =>
    [...applications.values()].find((entry) => String(entry.name).includes('-public-'));
  /** What Access does with an address: lets everyone in, asks for a sign-in, or doesn't know it. */
  const atAccess = (uri: string): 'open' | 'sign-in' | 'none' => {
    const application = [...applications.values()].find((entry) =>
      destinations(entry).includes(uri),
    );
    const [policy] = (application?.policies ?? []) as Array<{ decision?: string }>;
    return application ? (policy?.decision === 'bypass' ? 'open' : 'sign-in') : 'none';
  };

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
        assertUnclaimed(body);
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
        assertUnclaimed(body, id);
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
    const answer = await options.cloudflare?.(url, init);
    if (answer) {
      return answer;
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
  const configure = (
    existingProjects: 'public' | 'protected' = 'public',
    managePublicCustomDomains?: true,
  ) =>
    configurePlatformZeroTrust(bindings, env.db, {
      apiToken: 'test-token',
      identityProviderIds: ['idp-1'],
      policyIds: ['policy-1'],
      protectNewProjects: false,
      publicApproval: 'project',
      existingProjects,
      managePublicCustomDomains,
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
  const deployBody = (subdomains: boolean, manifest: object = {}) => ({
    manifest: {
      version: 3,
      assetManifestVersion: 2,
      bindings: {},
      ...(options.worker
        ? { type: 'void' }
        : { type: 'static', assetConfig: { not_found_handling: '404-page' } }),
      ...(subdomains ? { subdomains: true } : {}),
      ...manifest,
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
  const deploy = async (subdomains: boolean, manifest?: object): Promise<string> => {
    const response = await send('/deploy', deployBody(subdomains, manifest));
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
  /** Who a protected route asks for on the names, and whether that application is at Access. */
  const protection = async () => {
    const raw = await env.ROUTING.get(project.slug);
    const route = raw ? (JSON.parse(raw) as { subdomains?: boolean; zeroTrust?: Audiences }) : null;
    const entry = route?.zeroTrust?.audiences.find(({ hostname }) => hostname === NAMES);
    const application = [...applications.values()].find((candidate) =>
      destinations(candidate).includes(NAMES),
    );
    return {
      access: atAccess(NAMES),
      route: route?.subdomains === true,
      checked: route?.zeroTrust !== undefined,
      sameAudience: entry !== undefined && entry.audience === application?.aud,
    };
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
    protection,
    atAccess,
    duplicates,
    watch(check: () => void) {
      onStep = check;
    },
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

export type SubdomainPlatform = Awaited<ReturnType<typeof createSubdomainPlatform>>;

/** Leave behind what a deploy does whose process dies after it switched the route. */
export async function dieInCutover(
  env: TestEnv,
  fixture: Pick<SubdomainPlatform, 'project' | 'deployBody'>,
  subdomains: boolean,
): Promise<string> {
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
