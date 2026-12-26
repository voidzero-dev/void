import { CloudflareApiError, hasActiveCertificateForHostname } from '@void/deploy-cloudflare/api';
import { platformProjectSubdomains, readPlatformApplication } from '@void/platform';
import { platformCloudflareApi } from './cloudflare-client.ts';
import { getDeployment, getDomainsByProjectId } from './db.ts';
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
  const limit = projectCustomDomainLimit(true);
  const count = (await getDomainsByProjectId(db, project.id)).length;
  return count > limit
    ? `A protected project with routing.subdomains can have at most ${limit} custom domains, and ${project.slug} has ${count}. Remove one first.`
    : null;
}

/**
 * Check that a project can answer `*.<project>.<domain>` before a deploy with `routing.subdomains`
 * changes anything. The certificate is checked only when the live deployment lacks the setting: an
 * administrator orders it, so it is also their permission to turn the setting on. A platform whose
 * token can't read certificates answers with `certificateWarning` instead of refusing, since
 * without a certificate the names don't open: dispatch sends plain HTTP to HTTPS.
 */
export async function inspectProjectSubdomains(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
): Promise<{ hostname: string; certificateWarning?: string } | { refusal: SubdomainRefusal }> {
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
  const hostname = platformProjectSubdomains(project, readPlatformApplication(env));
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
  const platformHostname = platformHostnameUnder(env, hostname);
  if (platformHostname) {
    return refuse(
      'subdomains_unavailable',
      `${hostname} covers ${platformHostname}, an address of this Void platform. Use a project with another name.`,
    );
  }
  const live = project.active_deployment_id
    ? await getDeployment(db, project.active_deployment_id)
    : null;
  if (live?.manifest && (JSON.parse(live.manifest) as DeployManifest).subdomains) {
    return { hostname };
  }
  try {
    if (
      await hasActiveCertificateForHostname(
        platformCloudflareApi(env.CF_API_TOKEN),
        env.CF_ZONE_ID,
        hostname,
      )
    ) {
      return { hostname };
    }
  } catch (error) {
    console.error('[subdomains] certificate check failed', { projectId: project.id, error });
    const status = error instanceof CloudflareApiError ? error.status : undefined;
    if (status === 403) {
      return {
        hostname,
        certificateWarning: `This Void platform isn't allowed to check certificates. The project's names open only if a certificate covers ${hostname}. A platform administrator can give the runtime token SSL and Certificates: Read on the zone: ${DOMAINS_GUIDE}#project-subdomains.`,
      };
    }
    // Every Worker deploy fails with a token Cloudflare doesn't accept, so this isn't about one permission.
    return status === 401
      ? refuse(
          'certificate_check_failed',
          `The certificate for ${hostname} could not be checked, because Cloudflare doesn't accept this Void platform's runtime token. A platform administrator has to replace the token.`,
        )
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
