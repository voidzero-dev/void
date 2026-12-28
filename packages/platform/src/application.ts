import { createPlatformDeploymentManifest, readPlatformApplicationInput } from './manifest.ts';
import { isRecord, record, requiredString } from './validate.ts';

/** Public application addressing, independent of the platform API's origin. */
export type PlatformApplication = Readonly<{
  baseDomain: string;
  dedicatedZone: boolean;
  /** Empty only for an explicitly selected workers.dev installation. */
  zoneName: string;
  zoneId?: string;
  /** Retained after adding a domain so existing test URLs keep working. */
  workersDev?: Readonly<{ subdomain: string; installationId: string }>;
}>;

/** The Cloudflare zone of the application domain, which also holds the custom hostnames. */
export type PlatformZone = Readonly<{
  name: string;
  /** All of the zone's traffic goes to the router, so a custom domain needs no route of its own. */
  dedicated: boolean;
}>;

/** The zone of an application; null while it only has workers.dev. */
export function platformZone(
  application: Pick<PlatformApplication, 'zoneName' | 'dedicatedZone'>,
): PlatformZone | null {
  return application.zoneName
    ? { name: application.zoneName, dedicated: application.dedicatedZone }
    : null;
}

/**
 * The zone of the running platform. Null on Void Cloud, on workers.dev, and until an upgrade writes
 * `PLATFORM_ZONE`. `PLATFORM_APPLICATION` can't hold it for every platform: it marks those that
 * started on workers.dev, which an older version also relies on after a rollback.
 */
export function readPlatformZone(
  env: Readonly<{ PLATFORM_APPLICATION?: string; PLATFORM_ZONE?: string }>,
): PlatformZone | null {
  if (env.PLATFORM_APPLICATION) {
    return platformZone(readPlatformApplication(env));
  }
  if (!env.PLATFORM_ZONE) {
    return null;
  }
  const zone = record(JSON.parse(env.PLATFORM_ZONE), 'PLATFORM_ZONE');
  return {
    name: requiredString(zone.name, 'PLATFORM_ZONE.name'),
    dedicated: zone.dedicated === true,
  };
}

export type PlatformApplicationProject = Readonly<{ id: string; slug: string }>;

/** Minimal public-origin adapter; request policy remains in the service-bound dispatcher. */
export const PLATFORM_PROJECT_INGRESS_SOURCE: string = `export default {
  fetch(request, env) {
    if (new URL(request.url).hostname !== env.VOID_APP_HOSTNAME) {
      return new Response('Not Found', {status: 404});
    }
    return env.PLATFORM_DISPATCH.fetch(request);
  }
};`;

export function readPlatformApplication(
  env: Readonly<{ PLATFORM_APPLICATION?: string; SITE_DOMAIN?: string; BASE_HOSTNAME?: string }>,
): PlatformApplication {
  const baseDomain = env.SITE_DOMAIN ?? env.BASE_HOSTNAME ?? 'void.app';
  if (!env.PLATFORM_APPLICATION) {
    return { baseDomain, zoneName: baseDomain, dedicatedZone: false };
  }
  return parsePlatformApplication(JSON.parse(env.PLATFORM_APPLICATION));
}

/** Applies the deployment manifest's application rules to a parsed value. */
export function parsePlatformApplication(value: unknown): PlatformApplication {
  return createPlatformDeploymentManifest({
    installationSlug: 'runtime',
    displayName: 'Runtime',
    application: readPlatformApplicationInput(value),
  }).application;
}

export function platformWorkersDevAliasKey(hostname: string): string {
  return `workers-dev:${hostname}`;
}

export const PLATFORM_APPLICATION_KEY = '__void/platform/application/v1';

export async function resolvePlatformApplicationEnvironment<
  T extends {
    PLATFORM_APPLICATION?: string;
    ROUTING: { get(key: string): Promise<string | null> };
  },
>(env: T): Promise<T> {
  if (!env.PLATFORM_APPLICATION) {
    return env;
  }
  const raw = await env.ROUTING.get(PLATFORM_APPLICATION_KEY);
  if (!raw) {
    return env;
  }
  const previous = readPlatformApplication(env);
  const next = readPlatformApplication({ PLATFORM_APPLICATION: raw });
  if (
    !previous.workersDev ||
    !next.workersDev ||
    previous.workersDev.installationId !== next.workersDev.installationId ||
    previous.workersDev.subdomain !== next.workersDev.subdomain
  ) {
    throw new Error('Application routing belongs to another platform installation.');
  }
  return {
    ...env,
    PLATFORM_APPLICATION: raw,
    SITE_DOMAIN: next.baseDomain,
    BASE_HOSTNAME: next.baseDomain,
    ...(next.zoneId ? { CF_ZONE_ID: next.zoneId } : {}),
  };
}

type ProjectIngressBinding =
  | Readonly<{ type: 'plain_text'; name: string; text: string }>
  | Readonly<{ type: 'service'; name: string; service: string }>;

export function platformProjectIngressBindings(
  projectId: string,
  installationId: string,
  hostname: string,
  dispatchWorker: string,
): ReadonlyArray<ProjectIngressBinding> {
  return [
    { type: 'plain_text', name: 'VOID_APP_HOSTNAME', text: hostname },
    { type: 'plain_text', name: 'VOID_PROJECT_ID', text: projectId },
    { type: 'plain_text', name: 'PLATFORM_INSTALLATION_ID', text: installationId },
    { type: 'service', name: 'PLATFORM_DISPATCH', service: dispatchWorker },
  ];
}

/** Compare the generated bindings with the Worker settings returned by Cloudflare. */
export function matchesPlatformProjectIngressBindings(
  current: ReadonlyArray<Record<string, unknown>>,
  expected: ReadonlyArray<ProjectIngressBinding>,
): boolean {
  return expected.every((binding) =>
    current.some(
      (live) =>
        Object.entries(binding).every(([key, value]) => live[key] === value) &&
        (binding.type !== 'service' ||
          ((live.entrypoint ?? 'default') === 'default' &&
            (live.environment ?? 'production') === 'production')),
    ),
  );
}

export function platformProjectIngressPrefix(
  workersDev: NonNullable<PlatformApplication['workersDev']>,
): string {
  return `void-${workersDev.installationId.slice(-12)}-`;
}

export function platformProjectIngressName(
  project: PlatformApplicationProject,
  workersDev: NonNullable<PlatformApplication['workersDev']>,
): string {
  if (!/^proj_[a-z0-9]{1,32}$/.test(project.id) || !/^[a-z0-9][a-z0-9-]*$/.test(project.slug)) {
    throw new Error('Invalid platform project identity.');
  }
  const prefix = platformProjectIngressPrefix(workersDev);
  const suffix = `-${project.id.slice(5)}`;
  const slug = project.slug.slice(0, 63 - prefix.length - suffix.length).replace(/-+$/, '');
  return `${prefix}${slug}${suffix}`;
}

export function platformProjectWorkersDevHostname(
  project: PlatformApplicationProject,
  workersDev: NonNullable<PlatformApplication['workersDev']>,
): string {
  return `${platformProjectIngressName(project, workersDev)}.${workersDev.subdomain}.workers.dev`;
}

/**
 * Project slug the platform keeps for its own health probe. Project Zero Trust
 * leaves only `/health` on this hostname outside Cloudflare Access so the
 * authenticated probe reaches dispatch, which never routes that path to a
 * project. New projects cannot claim the slug; a project that already owns it
 * keeps every other path, behind Access like any other project hostname.
 */
export const PLATFORM_HEALTH_HOSTNAME_LABEL = 'void-platform-health';

/**
 * On a project domain, the router responds to this path itself with a `ProjectDomainCheckResponse` that
 * any page may read. It proves that the domain reaches this installation over HTTPS.
 */
export const PROJECT_DOMAIN_CHECK_PATH = '/__void/domain-check';
export type ProjectDomainCheckResponse = Readonly<{ installationId: string; hostname: string }>;
/**
 * What a client got from the domain and from one of its subdomains. `unreadable` means that there was
 * a redirect or another response without JSON, or that the browser blocked it, for example because it
 * is a sign-in page.
 */
export type ProjectDomainCheckResponses = Readonly<
  Record<'domain' | 'subdomain', ProjectDomainCheckResponse | 'unreadable'>
>;

/**
 * Request the domain and a random subdomain over HTTPS, from a browser or the CLI. Returns null if
 * one of them doesn't respond, for example because there is no certificate yet. The platform decides
 * whether both responses came from itself.
 */
export async function checkProjectDomainOverHttps(
  hostname: string,
): Promise<ProjectDomainCheckResponses | null> {
  const [domain, subdomain] = await Promise.all([
    requestDomainCheck(hostname),
    requestDomainCheck(`x${Math.random().toString(36).slice(2, 10)}.${hostname}`),
  ]);
  return domain && subdomain && { domain, subdomain };
}

async function requestDomainCheck(
  host: string,
): Promise<ProjectDomainCheckResponse | 'unreadable' | null> {
  const request = (mode: 'cors' | 'no-cors', redirect: 'manual' | 'follow') =>
    fetch(`https://${host}${PROJECT_DOMAIN_CHECK_PATH}`, {
      mode,
      redirect,
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
    });
  try {
    // A redirect to a host that works doesn't show that this one does, so don't follow it. Another
    // server can respond with any JSON. The platform then gets fields that don't match.
    const response: unknown = await (await request('cors', 'manual')).json();
    const { installationId, hostname }: Record<string, unknown> = isRecord(response)
      ? response
      : {};
    return { installationId: String(installationId), hostname: String(hostname) };
  } catch {
    // A redirect has no JSON, and CORS blocks the response of a sign-in page or another server. Check
    // if there is a response. Browsers only allow this request if it follows redirects.
    return request('no-cors', 'follow').then(
      () => 'unreadable' as const,
      () => null,
    );
  }
}

/** The application-domain hostname for dispatch health probes; null without a zone. */
export function platformHealthHostname(application: PlatformApplication): string | null {
  return application.zoneName
    ? `${PLATFORM_HEALTH_HOSTNAME_LABEL}.${application.baseDomain}`
    : null;
}

export function platformProjectHostname(
  project: PlatformApplicationProject,
  application: PlatformApplication,
): string {
  if (!application.zoneName && application.workersDev) {
    return platformProjectWorkersDevHostname(project, application.workersDev);
  }
  return `${project.slug}.${application.baseDomain}`;
}

/**
 * The wildcard for the names one level below a project's own hostname (`routing.subdomains`); null
 * without an application domain, because `workers.dev` has no such names.
 */
export function platformProjectSubdomains(
  project: Pick<PlatformApplicationProject, 'slug'>,
  application: PlatformApplication,
): string | null {
  return application.zoneName ? `*.${project.slug}.${application.baseDomain}` : null;
}

export function platformProjectHostnames(
  project: PlatformApplicationProject,
  application: PlatformApplication,
): ReadonlyArray<string> {
  return [
    ...new Set([
      platformProjectHostname(project, application),
      ...(application.workersDev
        ? [platformProjectWorkersDevHostname(project, application.workersDev)]
        : []),
    ]),
  ];
}
