import {
  PLATFORM_APPLICATION_KEY,
  platformHealthPublicDestination,
  readPlatformApplication,
  platformHealthHostname,
} from '@void/platform';
import type { PlatformAccessHealthMode, PlatformApplication } from '@void/platform';
import { sql } from 'drizzle-orm';
import type { Db, DbOrTx } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { armFastMaintenance } from '../fast-maintenance.ts';
import { getPlatformSetting, setPlatformSetting } from '../platform-settings.ts';
import { encryptPlatformCredential } from '../project-secrets.ts';
import { assertPublicGateOff, listOpenRequestSlugs } from '../security/public-gate.ts';
import {
  applicationTargetEnvironment,
  PLATFORM_APPLICATION_SETTING,
  resolveZeroTrustApplicationEnvironment,
} from './application.ts';
import {
  ZeroTrustCloudflareClient,
  protectedWildcardApplication,
  publicAppManagementApplication,
  publicAppManagementDestination,
} from './cloudflare.ts';
import {
  ZERO_TRUST_CREDENTIAL_ID,
  parseZeroTrustApplicationTarget,
  zeroTrustConfigurationStatus,
  readZeroTrustConfigurationStrict,
  redactedZeroTrustConfiguration,
  writeZeroTrustConfiguration,
  zeroTrustHealthHostname,
  zeroTrustWildcardDestinations,
} from './configuration.ts';
import type { ZeroTrustConfiguration, ZeroTrustConfigureInput } from './configuration.ts';
import { ZeroTrustUnavailableError } from './errors.ts';
import { lockZeroTrustConfiguration } from './lock.ts';
import {
  claimConfiguration,
  leaseActive,
  leaseExpiresAt,
  operationStartedAt,
  runConfigureOperation,
  runDisableOperation,
} from './operation.ts';
import { applicationName, clientForConfiguration, installationId } from './state.ts';

/**
 * Prepare Access health reachability for a pending first custom domain without
 * publishing `PLATFORM_APPLICATION_KEY`, so the installer can probe
 * `https://void-platform-health.<domain>/health` before activation.
 */
export async function preparePlatformDomainHealth(
  env: ApiEnv['Bindings'],
  db: Db,
  value: PlatformApplication,
): Promise<{ prepared: boolean; healthAccessMode?: PlatformAccessHealthMode }> {
  const target = parseZeroTrustApplicationTarget(value);
  return db.transaction(async (tx) => {
    await lockZeroTrustConfiguration(tx, 'exclusive');
    const current = await readZeroTrustConfigurationStrict(tx);
    if (!current?.enabled || !current.wildcardApplication) {
      return {
        prepared: false,
        ...(current?.healthAccessMode ? { healthAccessMode: current.healthAccessMode } : {}),
      };
    }
    if (current.operation) {
      throw new ZeroTrustUnavailableError(
        'Finish the saved Zero Trust operation before preparing this domain.',
      );
    }
    const currentEnv = await resolveZeroTrustApplicationEnvironment(env, tx, current);
    applicationTargetEnvironment(currentEnv, target);
    const client = await clientForConfiguration(currentEnv, current);
    const newHealthHostname = platformHealthHostname(target);
    if (!newHealthHostname) {
      throw new ZeroTrustUnavailableError('Application domain target has no health hostname.');
    }
    if (current.healthAccessMode === 'public-path-override') {
      const currentApplication = readPlatformApplication(currentEnv);
      const currentHealthHostname = zeroTrustHealthHostname(
        currentApplication,
        currentEnv.DISPATCH_WORKER_NAME,
      );
      const healthDestinations = [
        ...(currentHealthHostname && currentHealthHostname !== newHealthHostname
          ? [platformHealthPublicDestination(currentHealthHostname)]
          : []),
        platformHealthPublicDestination(newHealthHostname),
      ];
      let wildcard;
      if (current.publicAccess) {
        const guardDestination = current.publicAccessGuardDestination;
        if (!guardDestination) {
          throw new ZeroTrustUnavailableError('Public app management destination is missing.');
        }
        wildcard = await client.ensureApplication(
          {
            ...publicAppManagementApplication(
              current.wildcardApplicationName,
              guardDestination,
              newHealthHostname,
            ),
            destinations: healthDestinations,
          },
          { id: current.wildcardApplication.id, name: current.wildcardApplicationName },
        );
      } else {
        // Keep only the active wildcard destinations until phased activation creates
        // public-project bypasses for the new domain.
        assertWildcardExcludesControlPlane(currentEnv, zeroTrustWildcardDestinations(target));
        const activeWildcards = zeroTrustWildcardDestinations(currentApplication);
        wildcard = await client.ensureApplication(
          {
            ...protectedWildcardApplication({
              name: current.wildcardApplicationName,
              wildcardDestinations: activeWildcards,
              allowedIdentityProviderIds: current.identityProviderIds,
              policyIds: current.policyIds,
              healthOverrideHostname: newHealthHostname,
            }),
            destinations: [...activeWildcards, ...healthDestinations],
          },
          { id: current.wildcardApplication.id, name: current.wildcardApplicationName },
        );
      }
      await writeZeroTrustConfiguration(tx, {
        ...current,
        revision: current.revision + 1,
        wildcardApplication: wildcard,
        updatedAt: new Date().toISOString(),
      });
      return { prepared: true, healthAccessMode: 'public-path-override' as const };
    }
    const healthName =
      current.healthApplicationName ?? (await applicationName(env, 'platform-health'));
    const health = await client.ensureHealthApplication(
      healthName,
      newHealthHostname,
      current.healthApplication,
    );
    await writeZeroTrustConfiguration(tx, {
      ...current,
      revision: current.revision + 1,
      healthApplicationName: healthName,
      healthApplication: health,
      updatedAt: new Date().toISOString(),
    });
    return { prepared: true };
  });
}

/** The installer calls this only after DNS, token permissions and HTTPS are verified. */
export async function activatePlatformApplication(
  env: ApiEnv['Bindings'],
  db: Db,
  value: PlatformApplication,
): Promise<{ ready: boolean }> {
  const target = parseZeroTrustApplicationTarget(value);
  const claim = await db.transaction(async (tx) => {
    await lockZeroTrustConfiguration(tx, 'exclusive');
    const current = await readZeroTrustConfigurationStrict(tx);
    const currentEnv = await resolveZeroTrustApplicationEnvironment(env, tx, current);
    applicationTargetEnvironment(currentEnv, target);
    if (current?.operation) {
      if (
        !current.operation.applicationTarget ||
        JSON.stringify(current.operation.applicationTarget) !== JSON.stringify(target)
      ) {
        throw new ZeroTrustUnavailableError(
          'Finish the saved Zero Trust operation before adding this domain.',
        );
      }
      if (leaseActive(current.operation)) {
        return { ready: false, configuration: null };
      }
    } else {
      const completed = await getPlatformSetting(tx, PLATFORM_APPLICATION_SETTING);
      if (
        !current?.enabled ||
        (completed &&
          JSON.stringify(parseZeroTrustApplicationTarget(completed)) === JSON.stringify(target))
      ) {
        await setPlatformSetting(tx, PLATFORM_APPLICATION_SETTING, target);
        await env.ROUTING.put(PLATFORM_APPLICATION_KEY, JSON.stringify(target));
        return { ready: true, configuration: null };
      }
    }
    if (!current) {
      throw new ZeroTrustUnavailableError('Project Zero Trust configuration is unavailable.');
    }
    if (!current.publicAccess) {
      assertWildcardExcludesControlPlane(env, zeroTrustWildcardDestinations(target));
    }
    const now = new Date().toISOString();
    const configuration: ZeroTrustConfiguration = {
      ...current,
      revision: current.revision + 1,
      operation: {
        ...(current.operation ?? {
          id: crypto.randomUUID(),
          kind: 'reconcile' as const,
          phase: 'seed' as const,
          startedAt: await operationStartedAt(tx),
          existingProjects: null,
          applicationTarget: target,
        }),
        owner: crypto.randomUUID(),
        leaseExpiresAt: leaseExpiresAt(),
      },
      lastError: null,
      updatedAt: now,
    };
    await writeZeroTrustConfiguration(tx, configuration);
    return { ready: false, configuration };
  });
  if (!claim.configuration) {
    return { ready: claim.ready };
  }
  // A cancelled request never reaches the after-request hook, so arm the two-minute
  // cron here; it resumes the operation once the lease frees.
  await armFastMaintenance(env);
  const completed = await runConfigureOperation(env, db, claim.configuration);
  return { ready: completed.operation === null };
}

function wildcardDestinationMatches(pattern: string, hostname: string): boolean {
  // Treat `*` as any non-empty text, including dots. Over-matching only
  // rejects a configuration; under-matching could gate the control plane.
  const expression = pattern
    .toLowerCase()
    .split('*')
    .map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`))
    .join('.+');
  return new RegExp(`^${expression}$`).test(hostname);
}

/**
 * The project wildcard must never cover the API, proxy or email gateway. CLI,
 * webhooks and project Workers call them without an Access session.
 */
function assertWildcardExcludesControlPlane(
  env: ApiEnv['Bindings'],
  destinations: ReadonlyArray<string>,
  requestUrl?: string,
): void {
  const hostnames = new Set<string>();
  for (const url of [requestUrl, env.AUTH_REDIRECT_URI, env.PROXY_URL, env.EMAIL_GATEWAY_ORIGIN]) {
    if (url && URL.canParse(url)) {
      hostnames.add(new URL(url).hostname.toLowerCase());
    }
  }
  for (const hostname of hostnames) {
    const pattern = destinations.find((destination) =>
      wildcardDestinationMatches(destination, hostname),
    );
    if (pattern) {
      throw new ZeroTrustUnavailableError(
        `Project Zero Trust would put the platform control plane (${hostname}) behind the project Access application ${pattern}. Serve the API, proxy and email gateway from hostnames outside the project application domain, then configure Zero Trust again.`,
      );
    }
  }
}

/**
 * The existing-project choice applies only when a configure starts from
 * disabled, or when it resumes such an operation with a replacement token.
 */
export function assertExistingProjectsChoice(
  current: ZeroTrustConfiguration | null,
  input: ZeroTrustConfigureInput,
): void {
  if (
    (input.protectedProjectsOnly ?? current?.protectedProjectsOnly) &&
    (!input.protectNewProjects || input.publicAccess || input.existingProjects === 'public')
  ) {
    throw new ZeroTrustUnavailableError(
      'Protected-projects-only requires protected new and existing projects.',
    );
  }
  if (
    input.publicAccess &&
    (input.existingProjects === 'protected' ||
      input.protectNewProjects ||
      input.identityProviderIds.length ||
      input.policyIds.length)
  ) {
    throw new ZeroTrustUnavailableError(
      'Public app access cannot require identities or protect new projects.',
    );
  }
  if (input.publicAccess && current?.enabled && !current.publicAccess) {
    throw new ZeroTrustUnavailableError(
      'Disable the existing protected configuration before enabling public-only app rules.',
    );
  }
  const operation = current?.operation;
  if (operation) {
    if (
      input.existingProjects === undefined ||
      input.existingProjects === operation.existingProjects
    ) {
      return;
    }
    throw new ZeroTrustUnavailableError(
      operation.existingProjects === null
        ? 'The pending Zero Trust operation does not choose protection for existing projects. Configure again without an existing-projects choice.'
        : `The pending Zero Trust operation keeps existing projects ${operation.existingProjects}. Configure again with that choice or without one.`,
    );
  }
  if (!current?.enabled && input.existingProjects === undefined) {
    throw new ZeroTrustUnavailableError(
      'Enabling Zero Trust needs a choice for existing projects: protected or public.',
    );
  }
  if (current?.enabled && input.existingProjects !== undefined) {
    throw new ZeroTrustUnavailableError(
      'Zero Trust is already enabled, so existing projects keep their protection. Omit the existing-projects choice, and change individual projects with `void platform zero-trust project-protect` or `project-public`.',
    );
  }
}

const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((id) => right.includes(id));

export async function checkProtectedProjectsOnly(
  db: DbOrTx,
  current: ZeroTrustConfiguration | null,
  input: ZeroTrustConfigureInput,
) {
  assertExistingProjectsChoice(current, input);
  if (!input.protectedProjectsOnly || current?.protectedProjectsOnly) {
    return;
  }
  if (current?.operation) {
    throw new ZeroTrustUnavailableError(
      'Finish the current Zero Trust operation before requiring protected projects.',
    );
  }
  const openRequests = await listOpenRequestSlugs(db);
  if (openRequests.length) {
    throw new ZeroTrustUnavailableError(
      `Cancel open public-access requests before enabling protected-projects-only: ${openRequests.slice(0, 25).join(', ')}.`,
    );
  }
  // First-time enable with --existing-projects protected will protect every existing project.
  if (!current?.enabled && input.existingProjects === 'protected') {
    return;
  }
  const { rows } = await db.execute(sql`
    SELECT p.slug FROM projects p LEFT JOIN project_zero_trust z ON z.project_id = p.id
    WHERE p.status <> 'deleting' AND (
      ${!!current?.enabled} = false OR z.desired_protected IS NOT TRUE OR z.effective_protected IS NOT TRUE
      OR z.bypass_application_id IS NOT NULL
    ) ORDER BY p.slug LIMIT 25
  `);
  if (rows.length) {
    throw new ZeroTrustUnavailableError(
      `Protect these projects before enabling protected-projects-only: ${rows.map((row) => row.slug).join(', ')}.`,
    );
  }
}

/** Turn off protected-projects-only in PostgreSQL without requiring live Cloudflare IdP/policy validation. */
export async function allowPublicProjectsPlatformZeroTrust(
  db: Db,
): Promise<ReturnType<typeof redactedZeroTrustConfiguration>> {
  const updated = await db.transaction(async (tx) => {
    await lockZeroTrustConfiguration(tx, 'exclusive');
    const current = await readZeroTrustConfigurationStrict(tx);
    if (!current) {
      throw new ZeroTrustUnavailableError('Project Zero Trust is not configured.');
    }
    if (current.operation && leaseActive(current.operation)) {
      throw new ZeroTrustUnavailableError('Another Zero Trust operation is already running.');
    }
    if (!current.protectedProjectsOnly) {
      return current;
    }
    const { protectedProjectsOnly: _removed, ...rest } = current;
    const next: ZeroTrustConfiguration = {
      ...rest,
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    await writeZeroTrustConfiguration(tx, next);
    return next;
  });
  return redactedZeroTrustConfiguration(updated);
}

export async function configurePlatformZeroTrust(
  env: ApiEnv['Bindings'],
  db: Db,
  input: ZeroTrustConfigureInput,
  options: Readonly<{ requestUrl?: string }> = {},
): Promise<ReturnType<typeof redactedZeroTrustConfiguration>> {
  // Zero Trust always uses the Cloudflare account that owns the installation.
  const accountId = env.CF_ACCOUNT_ID;
  env = await resolveZeroTrustApplicationEnvironment(env, db);
  const destinations = zeroTrustWildcardDestinations(readPlatformApplication(env));
  if (destinations.length === 0) {
    throw new ZeroTrustUnavailableError(
      'Project Zero Trust needs a platform domain or workers.dev application hostname.',
    );
  }
  const previous = await readZeroTrustConfigurationStrict(db);
  // Fail before any Cloudflare call; the claim below checks again under the lock. The
  // gate refusal comes first: it names the real step for a public-only switch (#64).
  if (input.publicAccess) {
    await assertPublicGateOff(db, env);
  }
  await checkProtectedProjectsOnly(db, previous, input);
  const replacingDisableCredential = previous?.operation?.kind === 'disable';
  // A disable removes the wildcard, so a replacement credential for it must
  // not be blocked by hostnames that moved under the wildcard afterwards.
  if (!replacingDisableCredential && !input.publicAccess) {
    assertWildcardExcludesControlPlane(env, destinations, options.requestUrl);
  }
  const application = readPlatformApplication(env);
  const publicGuardHostname = zeroTrustHealthHostname(application, env.DISPATCH_WORKER_NAME);
  if (input.publicAccess && !publicGuardHostname) {
    throw new ZeroTrustUnavailableError(
      'The installation’s reserved dispatch hostname is unavailable. Repair the installation before configuring public app rules.',
    );
  }
  const publicAccessGuardDestination = input.publicAccess
    ? publicAppManagementDestination('https://' + publicGuardHostname)
    : undefined;
  const client = new ZeroTrustCloudflareClient(accountId, input.apiToken);
  // Teardown needs the account credential, not the IdPs/policies being removed.
  // Those selections may themselves have disappeared while cleanup was pending.
  const selection =
    replacingDisableCredential || input.publicAccess
      ? await client.getOrganization()
      : await client.validateSelection(input);
  const credential = await encryptPlatformCredential(
    env,
    installationId(env),
    ZERO_TRUST_CREDENTIAL_ID,
    input.apiToken,
  );
  const configuration = await claimConfiguration(
    db,
    async (current, owner, startedAt, tx) => {
      if (
        replacingDisableCredential &&
        (current?.revision !== previous.revision || current.operation?.kind !== 'disable')
      ) {
        throw new ZeroTrustUnavailableError(
          'The saved Zero Trust operation changed. Retry configuration.',
        );
      }
      await checkProtectedProjectsOnly(tx, current, input);
      const targetHealthAccessMode =
        input.healthAccessMode === 'public-path-override' &&
        current?.healthAccessMode !== 'public-path-override'
          ? ('public-path-override' as const)
          : undefined;
      if (current?.operation) {
        if (
          current.accountId !== accountId ||
          !!current.publicAccess !== !!input.publicAccess ||
          (input.protectedProjectsOnly !== undefined &&
            !!current.protectedProjectsOnly !== input.protectedProjectsOnly) ||
          current.protectNewProjects !== input.protectNewProjects ||
          !sameIds(current.identityProviderIds, input.identityProviderIds) ||
          !sameIds(current.policyIds, input.policyIds)
        ) {
          throw new ZeroTrustUnavailableError(
            'A saved Zero Trust operation is pending. To replace its API token, configure again with the same identity providers, policies, and project selections.',
          );
        }
        const { targetHealthAccessMode: previousTarget, ...baseOperation } = current.operation;
        const nextTarget =
          current.operation.kind === 'disable'
            ? undefined
            : (targetHealthAccessMode ?? previousTarget);
        const shouldRewind =
          nextTarget === 'public-path-override' &&
          current.operation.kind !== 'disable' &&
          current.operation.phase === 'projects';
        return {
          ...current,
          revision: current.revision + 1,
          credential,
          teamDomain: selection.teamDomain,
          operation: {
            ...baseOperation,
            ...(shouldRewind ? { phase: 'wildcard' as const } : {}),
            ...(nextTarget ? { targetHealthAccessMode: nextTarget } : {}),
            owner,
            leaseExpiresAt: leaseExpiresAt(),
          },
          lastError: null,
          updatedAt: new Date().toISOString(),
        };
      }
      const now = new Date().toISOString();
      const nextProtectedProjectsOnly =
        input.protectedProjectsOnly ?? current?.protectedProjectsOnly;
      const effectiveOverrideMode =
        current?.healthAccessMode === 'public-path-override' ||
        targetHealthAccessMode === 'public-path-override';
      return {
        version: 1,
        ...(nextProtectedProjectsOnly ? { protectedProjectsOnly: true as const } : {}),
        ...(current?.healthAccessMode ? { healthAccessMode: current.healthAccessMode } : {}),
        ...(input.publicAccess
          ? { publicAccess: true as const, publicAccessGuardDestination }
          : {}),
        ...(input.managePublicCustomDomains || current?.managePublicCustomDomains
          ? { managePublicCustomDomains: true as const }
          : {}),
        revision: (current?.revision ?? 0) + 1,
        enabled: current?.enabled ?? false,
        protectNewProjects: input.protectNewProjects,
        accountId,
        teamDomain: selection.teamDomain,
        identityProviderIds: [...input.identityProviderIds],
        policyIds: [...input.policyIds],
        credential,
        // The name is kept for the installation's lifetime so a retry or a later
        // re-enable can recover the same wildcard application.
        wildcardApplicationName:
          current?.wildcardApplicationName ?? (await applicationName(env, 'project-zero-trust')),
        wildcardApplication: current?.wildcardApplication ?? null,
        healthApplicationName: effectiveOverrideMode
          ? (current?.healthApplicationName ?? null)
          : (current?.healthApplicationName ?? (await applicationName(env, 'platform-health'))),
        healthApplication: current?.healthApplication ?? null,
        operation: {
          id: crypto.randomUUID(),
          kind: 'configure',
          phase: 'seed',
          owner,
          leaseExpiresAt: leaseExpiresAt(),
          startedAt,
          existingProjects: input.existingProjects ?? null,
          ...(targetHealthAccessMode ? { targetHealthAccessMode } : {}),
        },
        lastError: null,
        updatedAt: now,
      };
    },
    input.publicAccess ? { refuseWhileGateOn: env } : undefined,
  );
  // A cancelled request never reaches the after-request hook, so arm the two-minute
  // cron here; it resumes the operation once the lease frees.
  await armFastMaintenance(env);
  return redactedZeroTrustConfiguration(
    configuration.operation?.kind === 'disable'
      ? await runDisableOperation(env, db, configuration)
      : await runConfigureOperation(env, db, configuration, client, selection),
  );
}

async function claimReconcileOperation(
  db: Db,
  options?: Readonly<{
    healthAccessMode?: PlatformAccessHealthMode;
  }>,
): Promise<ZeroTrustConfiguration> {
  return claimConfiguration(db, (current, owner, startedAt) => {
    if (!current) {
      throw new ZeroTrustUnavailableError('Project Zero Trust is not configured.');
    }
    const now = new Date().toISOString();
    const requestedTarget =
      options?.healthAccessMode === 'public-path-override' &&
      current.healthAccessMode !== 'public-path-override'
        ? ('public-path-override' as const)
        : undefined;
    if (current.operation) {
      const { targetHealthAccessMode: previousTarget, ...baseOperation } = current.operation;
      const nextTarget =
        current.operation.kind === 'disable' ? undefined : (requestedTarget ?? previousTarget);
      const shouldRewind =
        nextTarget === 'public-path-override' &&
        current.operation.kind !== 'disable' &&
        current.operation.phase === 'projects';
      return {
        ...current,
        revision: current.revision + 1,
        operation: {
          ...baseOperation,
          ...(shouldRewind ? { phase: 'wildcard' as const } : {}),
          ...(nextTarget ? { targetHealthAccessMode: nextTarget } : {}),
          owner,
          leaseExpiresAt: leaseExpiresAt(),
        },
        lastError: null,
        updatedAt: now,
      };
    }
    if (!current.enabled) {
      throw new ZeroTrustUnavailableError('Project Zero Trust is not enabled.');
    }
    return {
      ...current,
      revision: current.revision + 1,
      operation: {
        id: crypto.randomUUID(),
        kind: 'reconcile',
        phase: 'seed',
        owner,
        leaseExpiresAt: leaseExpiresAt(),
        startedAt,
        existingProjects: null,
        ...(requestedTarget ? { targetHealthAccessMode: requestedTarget } : {}),
      },
      lastError: null,
      updatedAt: now,
    };
  });
}

async function runClaimedOperation(
  env: ApiEnv['Bindings'],
  db: Db,
  configuration: ZeroTrustConfiguration,
): Promise<ZeroTrustConfiguration> {
  return configuration.operation?.kind === 'disable'
    ? runDisableOperation(env, db, configuration)
    : runConfigureOperation(env, db, configuration);
}

export async function reconcilePlatformZeroTrust(
  env: ApiEnv['Bindings'],
  db: Db,
  options?: Readonly<{ healthAccessMode?: PlatformAccessHealthMode }>,
): Promise<ReturnType<typeof redactedZeroTrustConfiguration>> {
  const configuration = await claimReconcileOperation(db, options);
  // A cancelled request never reaches the after-request hook, so arm the two-minute
  // cron here; it resumes the operation once the lease frees.
  await armFastMaintenance(env);
  return redactedZeroTrustConfiguration(await runClaimedOperation(env, db, configuration));
}

export async function disablePlatformZeroTrust(
  env: ApiEnv['Bindings'],
  db: Db,
  options?: Readonly<{ uninstallBeforeFirstLogin?: true }>,
): Promise<ReturnType<typeof redactedZeroTrustConfiguration>> {
  const saved = await readZeroTrustConfigurationStrict(db);
  if (!saved) {
    return redactedZeroTrustConfiguration(null);
  }
  if (!saved.enabled && !saved.operation) {
    return redactedZeroTrustConfiguration(saved);
  }
  const configuration = await claimConfiguration(
    db,
    (current, owner, startedAt) => {
      if (!current) {
        throw new ZeroTrustUnavailableError('Project Zero Trust is not configured.');
      }
      if (current.protectedProjectsOnly && current.enabled && !options?.uninstallBeforeFirstLogin) {
        throw new ZeroTrustUnavailableError(
          'Turn off protected-projects-only before disabling project protection.',
        );
      }
      const { protectedProjectsOnly: _removedProtectedOnly, ...base } = current;
      const now = new Date().toISOString();
      return {
        ...base,
        revision: current.revision + 1,
        operation:
          current.operation?.kind === 'disable'
            ? { ...current.operation, owner, leaseExpiresAt: leaseExpiresAt() }
            : {
                id: crypto.randomUUID(),
                kind: 'disable',
                phase: 'seed',
                owner,
                leaseExpiresAt: leaseExpiresAt(),
                startedAt,
                existingProjects: null,
              },
        lastError: null,
        updatedAt: now,
      };
    },
    { refuseWhileGateOn: env },
  );
  // A cancelled request never reaches the after-request hook, so arm the two-minute
  // cron here; it resumes the operation once the lease frees.
  await armFastMaintenance(env);
  return redactedZeroTrustConfiguration(await runDisableOperation(env, db, configuration));
}

/**
 * Resume an installation operation whose lease is free. Returns true only when
 * a batch ran to its checkpoint; a batch that throws is recorded on the
 * operation and does not own the scheduled invocation. The fast tier leaves a
 * failed operation to the hourly tier or an explicit reconcile, so a
 * persistent failure is not retried every two minutes.
 */
export async function resumePlatformZeroTrustOperation(
  env: ApiEnv['Bindings'],
  db: Db,
  options: Readonly<{ saved?: ZeroTrustConfiguration; retryFailed?: boolean }> = {},
): Promise<boolean> {
  const configuration = options.saved ?? (await readZeroTrustConfigurationStrict(db));
  if (
    !configuration?.operation ||
    leaseActive(configuration.operation) ||
    (zeroTrustConfigurationStatus(configuration) === 'error' && !options.retryFailed)
  ) {
    return false;
  }
  // A run that stopped at its step limit leaves the rest to the two-minute cron,
  // including after an hourly retry of a failed operation.
  if ((await runClaimedOperation(env, db, await claimReconcileOperation(db))).operation) {
    await armFastMaintenance(env);
  }
  return true;
}
