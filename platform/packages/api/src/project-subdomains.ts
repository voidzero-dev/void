import { CloudflareApiError, hasActiveCertificateForHostname } from '@void/deploy-cloudflare/api';
import { platformProjectSubdomains, readPlatformApplication } from '@void/platform';
import { platformCloudflareApi } from './cloudflare-client.ts';
import { getDeployment, getDomainsByProjectId, getProjectOwnDomain } from './db.ts';
import type { Db } from './db.ts';
import type { ApiEnv } from './env.ts';
import type { DeployManifest, Project } from './types.ts';
import { zeroTrustNotReadyMessage } from './zero-trust/errors.ts';
import { resolveProjectZeroTrustRouting } from './zero-trust/routing.ts';
import {
  getProjectZeroTrustState,
  platformHostnameUnder,
  projectCustomDomainLimit,
} from './zero-trust/state.ts';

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
  project: Pick<Project, 'id' | 'slug'>,
): Promise<string | null> {
  if (!(await getProjectZeroTrustState(db, project.id))?.desired_protected) {
    return null;
  }
  const domains = await getDomainsByProjectId(db, project.id);
  const limit = projectCustomDomainLimit({
    protectedSubdomains: true,
    ownDomain: domains.some((domain) => domain.zone_id),
  });
  const count = domains.length;
  return count > limit
    ? `A protected project with routing.subdomains can have at most ${limit} custom domains, and ${project.slug} has ${count}. Remove one first.`
    : null;
}

/**
 * Why a deploy or rollback has to start again, or null. The domain decides whether the certificate is
 * checked, so it must be the same in the transaction that starts the deployment. From then on, a
 * domain can't be assigned or removed until the deployment ends.
 */
export async function projectDomainChangedMessage(
  db: Db,
  project: Pick<Project, 'id' | 'slug'>,
  inspectedDomain: string | null,
): Promise<string | null> {
  const current = (await getProjectOwnDomain(db, project.id))?.hostname ?? null;
  return current === inspectedDomain
    ? null
    : `The domain of ${project.slug} was assigned or removed while this was starting. Try again.`;
}

/**
 * Check that a project can answer `*.<project>.<domain>` before a deploy with `routing.subdomains`
 * changes anything. The certificate is checked only when the live deployment lacks the setting: an
 * administrator orders it, so it is also their permission to turn the setting on. When Cloudflare
 * doesn't let the platform's token read certificates, the answer has a `certificateWarning` instead
 * of a refusal: without a certificate the names don't open, and dispatch sends plain HTTP to HTTPS.
 */
export async function inspectProjectSubdomains(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
): Promise<
  | { hostname: string; ownDomain: string | null; certificateWarning?: string }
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
      "routing.subdomains doesn't work in a private preview. Publish the app to a project of its own.",
    );
  }
  const application = readPlatformApplication(env);
  const platformNames = platformProjectSubdomains(project, application);
  const ownDomain = await getProjectOwnDomain(db, project.id);
  // Until its own domain has answered, names that were open before stay where they are.
  const hostname =
    ownDomain && ownDomain.oldNames !== 'answer' ? `*.${ownDomain.hostname}` : platformNames;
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
  // With a domain of its own, Access still lists the names below the platform address.
  const platformHostname = platformNames && platformHostnameUnder(env, platformNames);
  if (platformHostname) {
    return refuse(
      'subdomains_unavailable',
      `${platformNames} covers ${platformHostname}, an address of this Void platform. Use a project with another name.`,
    );
  }
  // An administrator gave the project this domain, and Cloudflare's own certificate covers it.
  if (ownDomain) {
    return { hostname, ownDomain: ownDomain.hostname };
  }
  const live = project.active_deployment_id
    ? await getDeployment(db, project.active_deployment_id)
    : null;
  if (live?.manifest && (JSON.parse(live.manifest) as DeployManifest).subdomains) {
    return { hostname, ownDomain: null };
  }
  try {
    if (
      await hasActiveCertificateForHostname(
        platformCloudflareApi(env.CF_API_TOKEN),
        env.CF_ZONE_ID,
        hostname,
      )
    ) {
      return { hostname, ownDomain: null };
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
          ownDomain: null,
          certificateWarning: `Cloudflare didn't let this Void platform check certificates. The project's names open only if a certificate covers ${hostname}. A platform administrator can check that the runtime token is valid and has SSL and Certificates: Read for ${zone}, not only for the account: ${DOMAINS_GUIDE}#project-subdomains.`,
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
