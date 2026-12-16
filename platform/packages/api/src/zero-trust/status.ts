import { readPlatformApplication } from '@void/platform';
import { sql } from 'drizzle-orm';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { projectZeroTrust } from '../schema.ts';
import { countPublicRequestsWaitingApproval } from '../security/public-gate.ts';
import { resolveZeroTrustApplicationEnvironment } from './application.ts';
import {
  ZeroTrustConfigurationError,
  readZeroTrustConfigurationStrict,
  redactedZeroTrustConfiguration,
  zeroTrustSharedApplication,
} from './configuration.ts';
import type { ZeroTrustConfiguration } from './configuration.ts';
import { clientForConfiguration, projectZeroTrustState } from './state.ts';

/** Settings that suit an installation where any employee can publish. */
function zeroTrustRecommendations(configuration: ZeroTrustConfiguration): Array<string> {
  if (configuration.publicAccess) {
    return [];
  }
  return [
    ...(configuration.protectNewProjects
      ? []
      : [
          'New projects start public: configure Zero Trust again with --protect-new-projects, or choose it in Admin → Zero Trust.',
        ]),
    ...(configuration.publicApproval === 'admin'
      ? []
      : [
          'Only platform administrators should make projects public: configure Zero Trust again with --public-approval admin, or choose it in Admin → Zero Trust.',
        ]),
  ];
}

/**
 * Installation status from saved state. `check` also asks Cloudflare whether
 * the account, selections, and shared application with its health exception
 * still match; it makes several Access API calls, so reads leave it off unless
 * an operator asks.
 */
export async function zeroTrustStatus(
  env: ApiEnv['Bindings'],
  db: Db,
  options: Readonly<{ check?: boolean }> = {},
) {
  const groups = await db
    .select({
      desiredProtected: projectZeroTrust.desired_protected,
      effectiveProtected: projectZeroTrust.effective_protected,
      status: projectZeroTrust.status,
      count: sql<number>`count(*)::int`,
    })
    .from(projectZeroTrust)
    .groupBy(
      projectZeroTrust.desired_protected,
      projectZeroTrust.effective_protected,
      projectZeroTrust.status,
    );
  const projectCounts = groups.map(({ desiredProtected, effectiveProtected, status, count }) => ({
    desiredProtected,
    effectiveProtected,
    state: projectZeroTrustState({ status, desired_protected: desiredProtected }),
    count,
  }));
  const waitingApproval = await countPublicRequestsWaitingApproval(db);
  let configuration: ZeroTrustConfiguration | null;
  try {
    configuration = await readZeroTrustConfigurationStrict(db);
  } catch (error) {
    if (!(error instanceof ZeroTrustConfigurationError)) {
      throw error;
    }
    return {
      configured: true,
      enabled: false,
      status: 'invalid_configuration' as const,
      lastError: error.message,
      checked: false,
      live: null,
      projects: projectCounts,
      waitingApproval,
      recommendations: [],
    };
  }
  const checked =
    !!options.check && !!configuration?.enabled && !!configuration.wildcardApplication;
  let live: { present: boolean; drifted: boolean } | null = null;
  if (checked && configuration?.wildcardApplication) {
    try {
      env = await resolveZeroTrustApplicationEnvironment(env, db, configuration);
      const client = await clientForConfiguration(env, configuration);
      const selection = configuration.publicAccess
        ? await client.getOrganization()
        : await client.validateSelection({
            identityProviderIds: configuration.identityProviderIds,
            policyIds: configuration.policyIds,
          });
      // The shared application carries the health exception: a missing
      // override sends platform health probes to Access, and a wider one
      // leaves project paths outside it. Both count as drift.
      live = await client.inspectApplication(
        configuration.wildcardApplication,
        zeroTrustSharedApplication(
          configuration,
          readPlatformApplication(env),
          env.DISPATCH_WORKER_NAME,
        ),
      );
      if (selection.teamDomain !== configuration.teamDomain) {
        live = { ...live, drifted: true };
      }
    } catch (error) {
      live = { present: false, drifted: true };
      console.error('[zero-trust] live status check failed', error);
    }
  }
  return {
    ...redactedZeroTrustConfiguration(configuration),
    checked,
    live,
    projects: projectCounts,
    waitingApproval,
    recommendations: checked && configuration ? zeroTrustRecommendations(configuration) : [],
  };
}
