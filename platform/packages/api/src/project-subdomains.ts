import { CloudflareApiError, hasActiveCertificateForHostname } from '@void/deploy-cloudflare/api';
import { platformProjectSubdomains, readPlatformApplication } from '@void/platform';
import { platformCloudflareApi } from './cloudflare-client.ts';
import { deploymentSubdomains, getCommittedDeployment, getProjectDomain } from './db.ts';
import type { Db } from './db.ts';
import type { ApiEnv } from './env.ts';
import { servesPlatformSubdomains } from './routing.ts';
import type { Project } from './types.ts';
import { zeroTrustNotReadyMessage } from './zero-trust/errors.ts';
import { resolveProjectZeroTrustRouting } from './zero-trust/routing.ts';
import { platformHostnameUnder, projectDomainLimit } from './zero-trust/state.ts';

const DOMAINS_GUIDE = 'https://void.cloud/guide/platform/installation/domains';

type SubdomainRefusal = Readonly<{
  status: 409 | 503;
  code:
    | 'certificate_check_failed'
    | 'certificate_missing'
    | 'subdomains_unavailable'
    | 'zero_trust_not_ready';
  message: string;
}>;

/** Why a protected project has too many custom domains for `routing.subdomains`, or null. */
export async function subdomainsDomainLimitMessage(
  db: Db,
  project: Pick<Project, 'id' | 'slug' | 'active_deployment_id'>,
): Promise<string | null> {
  const domains = await projectDomainLimit(db, project, { subdomains: true });
  return domains?.protectedProject && domains.count > domains.limit
    ? `A protected project with routing.subdomains can have at most ${domains.limit} custom domains, and ${project.slug} has ${domains.count}. Remove one first.`
    : null;
}

/** Where a new deployment with `routing.subdomains` has its subdomains, before it is live. */
export type ProjectSubdomainPlacement = Readonly<{
  /** The ID of the assignment of the project's domain, or null without one. */
  assignment: string | null;
  /**
   * On `*.<slug>.<platform domain>`. A project with a domain has them there only while the live
   * deployment does, until the domain is active.
   */
  onPlatformDomain: boolean;
  /**
   * Nobody has to look for a certificate. Cloudflare's Universal SSL certificate covers a project
   * domain, and the one for the platform domain was checked if the live deployment is there already.
   */
  hasCertificate: boolean;
}>;

async function projectSubdomainPlacement(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
): Promise<{
  placement: ProjectSubdomainPlacement;
  projectHostname: string | null;
}> {
  const domain = await getProjectDomain(db, project.id);
  const servedThere = servesPlatformSubdomains(
    deploymentSubdomains(await getCommittedDeployment(db, project)),
    domain,
  );
  return {
    placement: {
      assignment: domain?.id ?? null,
      onPlatformDomain: domain
        ? servedThere
        : platformProjectSubdomains(project, readPlatformApplication(env)) !== null,
      hasCertificate: domain !== null || servedThere,
    },
    projectHostname: domain?.hostname ?? null,
  };
}

/**
 * Why a deploy or rollback has to start again, or null. The certificate is checked for the place that
 * the subdomains had then, so it must be the same in the transaction that starts the deployment. From
 * then on, a domain can't be assigned, activated or removed until the deployment ends.
 */
export async function projectDomainChangedMessage(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
  inspected: ProjectSubdomainPlacement,
): Promise<string | null> {
  const { placement } = await projectSubdomainPlacement(env, db, project);
  return placement.assignment === inspected.assignment &&
    placement.onPlatformDomain === inspected.onPlatformDomain &&
    (placement.hasCertificate || !inspected.hasCertificate)
    ? null
    : `The domain or the live deployment of ${project.slug} changed while this was starting. Try again.`;
}

/**
 * Check that a project can answer `*.<project>.<domain>` before a deploy with `routing.subdomains`
 * changes anything. The certificate is checked only when the live deployment doesn't have them there:
 * an administrator orders it, so it is also their permission to turn the setting on. When Cloudflare
 * doesn't let the platform's token read certificates, the answer has a `certificateWarning` instead
 * of a refusal: without a certificate the names don't open, and dispatch sends plain HTTP to HTTPS.
 */
export async function inspectProjectSubdomains(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
): Promise<
  | { hostname: string; placement: ProjectSubdomainPlacement; certificateWarning?: string }
  | { refusal: SubdomainRefusal }
> {
  const refuse = (
    code: SubdomainRefusal['code'],
    message: string,
    status: SubdomainRefusal['status'] = 409,
  ) => ({ refusal: { status, code, message } });
  if (project.preview_client_id) {
    return refuse(
      'subdomains_unavailable',
      "routing.subdomains doesn't work in a private preview. Publish the app to a regular project first.",
    );
  }
  const application = readPlatformApplication(env);
  const platformSubdomains = platformProjectSubdomains(project, application);
  const { placement, projectHostname } = await projectSubdomainPlacement(env, db, project);
  const hostname =
    projectHostname && !placement.onPlatformDomain ? `*.${projectHostname}` : platformSubdomains;
  if (!hostname) {
    return refuse(
      'subdomains_unavailable',
      `routing.subdomains needs a Void platform with a domain, and this one serves projects on workers.dev. A platform administrator can add a domain: ${DOMAINS_GUIDE}`,
    );
  }
  try {
    await resolveProjectZeroTrustRouting(db, project.id);
  } catch (error) {
    const message = zeroTrustNotReadyMessage(error);
    if (!message) {
      throw error;
    }
    return refuse('zero_trust_not_ready', message);
  }
  const domainLimitMessage = await subdomainsDomainLimitMessage(db, project);
  if (domainLimitMessage) {
    return refuse('subdomains_unavailable', domainLimitMessage);
  }
  // With a project domain, the Access application still has the subdomains of the platform domain.
  const platformHostname = platformSubdomains && platformHostnameUnder(env, platformSubdomains);
  if (platformHostname) {
    return refuse(
      'subdomains_unavailable',
      `${platformSubdomains} covers ${platformHostname}, an address of this Void platform. Use a project with another name.`,
    );
  }
  if (placement.hasCertificate) {
    return { hostname, placement };
  }
  try {
    if (
      await hasActiveCertificateForHostname(
        platformCloudflareApi(env.CF_API_TOKEN),
        env.CF_ZONE_ID,
        hostname,
      )
    ) {
      return { hostname, placement };
    }
  } catch (error) {
    console.error('[subdomains] certificate check failed', { projectId: project.id, error });
    // Cloudflare answers 403 for a missing permission and for an invalid token alike. It also does
    // when the token has the permission for the account but not for the zone.
    const zone = env.PLATFORM_APPLICATION
      ? application.zoneName
      : `the zone containing ${application.baseDomain}`;
    return error instanceof CloudflareApiError && (error.status === 401 || error.status === 403)
      ? {
          hostname,
          placement,
          certificateWarning: `Cloudflare didn't let this Void platform check certificates. The project's subdomains only work if a certificate covers ${hostname}. A platform administrator can check that the runtime token is valid and has SSL and Certificates: Read for ${zone}, not only for the account: ${DOMAINS_GUIDE}#project-subdomains.`,
        }
      : refuse(
          'certificate_check_failed',
          `The certificate for ${hostname} could not be checked. Try again.`,
          503,
        );
  }
  return refuse(
    'certificate_missing',
    `No certificate covers ${hostname}. A platform administrator can order one: ${DOMAINS_GUIDE}#project-subdomains.`,
  );
}
