import { CloudflareApiError, hasActiveCertificateForHostname } from '@void/deploy-cloudflare/api';
import type { ProjectZeroTrustRouting } from '@void/edge';
import { platformProjectSubdomains, readPlatformApplication } from '@void/platform';
import { platformCloudflareApi } from './cloudflare-client.ts';
import { getDeployment } from './db.ts';
import type { Db } from './db.ts';
import type { ApiEnv } from './env.ts';
import type { DeployManifest, Project } from './types.ts';
import { zeroTrustNotReadyMessage } from './zero-trust/errors.ts';
import { resolveProjectZeroTrustRouting } from './zero-trust/routing.ts';
import { platformHostnameUnder } from './zero-trust/state.ts';

const DOMAINS_GUIDE = 'https://void.cloud/guide/platform/installation/domains';

type SubdomainRefusal = Readonly<{
  status: 409 | 503;
  code:
    | 'certificate_check_failed'
    | 'certificate_missing'
    | 'subdomains_need_public_project'
    | 'subdomains_unavailable'
    | 'zero_trust_not_ready';
  message: string;
}>;

/**
 * Why a deployment with `routing.subdomains` can't be routed under this protection, or null. Access
 * covers one level, so only a public project may have these names.
 */
export function protectedSubdomainsMessage(
  manifest: Pick<DeployManifest, 'subdomains'> | null,
  zeroTrust: ProjectZeroTrustRouting | null,
  slug: string,
): string | null {
  return manifest?.subdomains && zeroTrust
    ? `routing.subdomains needs a public project, and ${slug} is protected. Access doesn't cover names two levels deep, so anyone could open them. Put them on a public project of their own.`
    : null;
}

/**
 * Check that a project can answer `*.<project>.<domain>` before a deploy with `routing.subdomains`
 * changes anything. The certificate is checked only when the live deployment lacks the setting: an
 * administrator orders it, so it is also their permission to turn the setting on.
 */
export async function inspectProjectSubdomains(
  env: ApiEnv['Bindings'],
  db: Db,
  project: Project,
): Promise<{ hostname: string } | { refusal: SubdomainRefusal }> {
  const refuse = (
    code: SubdomainRefusal['code'],
    message: string,
    status: SubdomainRefusal['status'] = 409,
  ) => ({ refusal: { status, code, message } });
  if (project.preview_client_id) {
    return refuse(
      'subdomains_unavailable',
      "routing.subdomains doesn't work in a private preview. It needs a public project.",
    );
  }
  const hostname = platformProjectSubdomains(project, readPlatformApplication(env));
  if (!hostname) {
    return refuse(
      'subdomains_unavailable',
      `routing.subdomains needs a Void platform with a domain, and this one serves projects on workers.dev. A platform administrator can add a domain: ${DOMAINS_GUIDE}`,
    );
  }
  let zeroTrust: ProjectZeroTrustRouting | null;
  try {
    zeroTrust = await resolveProjectZeroTrustRouting(db, project.id);
  } catch (error) {
    const message = zeroTrustNotReadyMessage(error);
    if (!message) {
      throw error;
    }
    return refuse('zero_trust_not_ready', message);
  }
  const protectedMessage = protectedSubdomainsMessage(
    { subdomains: true },
    zeroTrust,
    project.slug,
  );
  if (protectedMessage) {
    return refuse('subdomains_need_public_project', protectedMessage);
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
    return error instanceof CloudflareApiError && (error.status === 401 || error.status === 403)
      ? refuse(
          'certificate_check_failed',
          `This Void platform can't check the certificate for ${hostname}. A platform administrator has to give its runtime token SSL and Certificates: Read on the zone: ${DOMAINS_GUIDE}#project-subdomains. Nothing was changed.`,
        )
      : refuse(
          'certificate_check_failed',
          `The certificate for ${hostname} could not be checked. Nothing was changed. Try again.`,
          503,
        );
  }
  return refuse(
    'certificate_missing',
    `No certificate covers ${hostname}. A platform administrator can order one: ${DOMAINS_GUIDE}#project-subdomains. Nothing was changed.`,
  );
}
