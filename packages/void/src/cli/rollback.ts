import { getToken } from './auth.ts';
import { parsePlatformErrorBody, PlatformApiError, PlatformClient } from './client.ts';
import { outro, log, select, confirm, isCancel, cancel } from './interactive-prompts.ts';
import { createSpinner, dim, formatCount, formatRelativeTime, printSuccess } from './output.ts';
import { readDeploymentPlatform, readProjectConfig } from './project.ts';

export async function runRollbackCommand(
  root: string,
  deployId?: string,
  explicitPlatform?: 'cloudflare',
): Promise<void> {
  console.log();

  // A one-off `deploy --platform cloudflare` keeps the saved platform, so its rollback names
  // the platform explicitly.
  const platform = readDeploymentPlatform(root);
  if (explicitPlatform === 'cloudflare' || platform === 'cloudflare') {
    return runCloudflareRollback(root, deployId, platform !== 'cloudflare');
  }
  if (platform === 'none') {
    throw new Error('rollback: Deployment is disabled. Run `void init` to choose a platform.');
  }

  const token = getToken(root);
  if (!token) {
    throw new Error('Not logged in. Run `void account login` first.');
  }

  const linked = readProjectConfig(root);
  if (!linked) {
    throw new Error('No linked project. Run `void project link` first.');
  }

  const client = new PlatformClient(token, { root });
  const { deployments, activeDeploymentId } = await client.listDeployments(linked.projectId);

  const candidates = deployments.filter(
    (d) => d.retained && d.status === 'live' && d.id !== activeDeploymentId,
  );

  if (candidates.length === 0) {
    log.warn('No retained deployments available for rollback.');
    outro(dim('Deploy more versions to enable rollback.'));
    return;
  }

  let targetId: string;

  if (deployId) {
    const target = candidates.find((d) => d.id === deployId);
    if (!target) {
      throw new Error(
        `Deployment ${deployId} is not available for rollback (not retained or not found).`,
      );
    }
    targetId = deployId;
  } else {
    const result = await select({
      message: 'Select a deployment to roll back to:',
      options: candidates.map((d) => ({
        value: d.id,
        label: `${d.id} ${dim(d.deployed_at ? formatRelativeTime(d.deployed_at) : '')}`,
        hint: d.source ? `via ${d.source}` : undefined,
      })),
    });

    if (isCancel(result)) {
      cancel('Rollback cancelled.');
      process.exit(0);
    }
    targetId = result;
  }

  // Compute migration diff client-side for warning
  const active = deployments.find((d) => d.id === activeDeploymentId);
  const target = candidates.find((d) => d.id === targetId);
  if (!target) {
    throw new Error(`Deployment ${targetId} is not available for rollback.`);
  }
  const currentMigrations: Array<string> = active?.applied_migrations
    ? (JSON.parse(active.applied_migrations) as Array<string>)
    : [];
  const targetMigrations: Array<string> = target.applied_migrations
    ? (JSON.parse(target.applied_migrations) as Array<string>)
    : [];
  let migrationDiff = currentMigrations.filter((m) => !targetMigrations.includes(m));
  if (target.unread_database) {
    warnSavedMigrations(target.unread_database);
  }
  const confirmDiff = () =>
    confirmUnrevertedMigrations(migrationDiff, 'deployment', ` --project=${linked.slug}`);
  await confirmDiff();

  let allowMissingMigrations: Array<string> | undefined;
  let result: Awaited<ReturnType<PlatformClient['rollback']>> | undefined;
  while (!result) {
    const s = createSpinner();
    s.start('Rolling back...');
    try {
      // Echo the confirmed diff so the server can reject if `currentActive`
      // drifted between our preflight and its in-lock re-read.
      result = await client.rollback(linked.projectId, targetId, {
        allowDestructive: migrationDiff.length > 0 ? migrationDiff : undefined,
        allowMissingMigrations,
      });
      s.stop('Rollback complete.');
    } catch (err) {
      const failure = err instanceof PlatformApiError ? err : undefined;
      const payload = failure && parsePlatformErrorBody(failure.body);
      if (failure?.code === 'destructive_rollback' && payload?.destructiveMigrations) {
        // After an earlier rollback, the platform still counts the migrations of the newer
        // deployment. The live one doesn't list them. Ask about the platform's list instead.
        s.stop('The platform has another list of applied migrations.');
        migrationDiff = payload.destructiveMigrations;
        await confirmDiff();
      } else if (
        failure?.code === 'rollback_migrations_unconfirmed' &&
        payload?.missingMigrations
      ) {
        s.stop('The database may not match this deployment.');
        if (payload.unreadDatabase && !target.unread_database) {
          warnSavedMigrations(payload.unreadDatabase);
        }
        await confirmMissingMigrations(payload.missingMigrations);
        allowMissingMigrations = payload.missingMigrations;
      } else {
        s.stop('Rollback failed.');
        throw err;
      }
    }
  }

  if (!result.ok) {
    throw new Error(result.error ?? 'Rollback failed.');
  }
  log.info('Traffic is now serving the rolled-back deployment.');
  if (result.certificateWarning) {
    log.warn(result.certificateWarning);
  }
  printSuccess(`Rolled back to ${targetId}.`);
}

async function runCloudflareRollback(
  root: string,
  deployId: string | undefined,
  restorePlatformFlag: boolean,
): Promise<void> {
  const {
    activateCloudflareExistingVersion,
    readCloudflareWorkerStatus,
    resolveCloudflareWorkerVersion,
    resolveCloudflareOperationContext,
  } = await import('./cloudflare-operations.ts');
  const context = resolveCloudflareOperationContext(root);
  const status = await readCloudflareWorkerStatus(context);
  const deployedVersionIds = new Set(status.deployedVersionIds);
  const candidates = [...status.versions]
    .reverse()
    .filter(
      (version) => version.id !== status.activeVersionId && deployedVersionIds.has(version.id),
    );
  if (candidates.length === 0) {
    log.warn('No previous Cloudflare Worker Versions are available for rollback.');
    outro(dim('Deploy more versions to enable rollback.'));
    return;
  }

  const requestedMatches = deployId
    ? candidates.filter((version) => version.id === deployId || version.id.startsWith(deployId))
    : [];
  if (requestedMatches.length > 1) {
    throw new Error(`Version prefix ${deployId} is ambiguous; pass the complete version id.`);
  }
  let target = requestedMatches[0];
  if (deployId && !target) {
    throw new Error(`Version ${deployId} is not available for rollback.`);
  }
  if (!target) {
    const result = await select({
      message: 'Select a version to roll back to:',
      options: candidates.map((version) => {
        const count =
          version.metadata?.migrations?.length ?? version.metadata?.migrationSummary?.count;
        return {
          value: version.id,
          label: `${version.id} ${dim(version.createdAt ? formatRelativeTime(version.createdAt) : '')}`,
          hint: count !== undefined ? formatCount(count, 'migration') : 'migration state unknown',
        };
      }),
    });
    if (isCancel(result)) {
      cancel('Rollback cancelled.');
      process.exit(0);
    }
    const selected = candidates.find((version) => version.id === result);
    if (!selected) {
      throw new Error(`Version ${result} is not available for rollback.`);
    }
    target = selected;
  }

  const active = status.versions.find((version) => version.id === status.activeVersionId);
  target = await resolveCloudflareWorkerVersion(context, target);
  const current = active && (await resolveCloudflareWorkerVersion(context, active));
  if (
    target.metadata?.schema !== 2 ||
    current?.metadata?.schema !== 2 ||
    target.metadata.triggerConfig.preserve ||
    current.metadata.triggerConfig.preserve
  ) {
    log.info(
      'This rollback keeps the current domains, routes, and schedules. The selected version has no complete trigger snapshot.',
    );
  }
  if (!current?.metadata?.migrations || !target.metadata?.migrations) {
    const { cloudflareMigrationSummary } = await import('@void/deploy-cloudflare');
    const currentHistory = cloudflareMigrationSummary(current?.metadata);
    const targetHistory = cloudflareMigrationSummary(target.metadata);
    if (!currentHistory || !targetHistory || currentHistory.digest !== targetHistory.digest) {
      log.warn(
        currentHistory && targetHistory
          ? `The versions have different migration histories (current: ${currentHistory.count}, selected: ${targetHistory.count}). The older code will run against the current database schema.`
          : 'Void migration metadata is unavailable for one of these versions. Database migrations are forward-only and will not be reverted.',
      );
      await confirmRollbackOrExit();
    }
  } else {
    const targetSet = new Set(target.metadata.migrations);
    const migrationDiff = current.metadata.migrations.filter(
      (migration) => !targetSet.has(migration),
    );
    await confirmUnrevertedMigrations(
      migrationDiff,
      'version',
      restorePlatformFlag ? ' --platform cloudflare' : '',
    );
  }

  const spinner = createSpinner();
  spinner.start('Rolling back...');
  try {
    await activateCloudflareExistingVersion(context, target, current);
    spinner.stop('Rollback complete.');
  } catch (error) {
    spinner.stop('Rollback failed.');
    throw error;
  }
  log.info('Traffic is now serving the selected Cloudflare Worker Version.');
  printSuccess(`Rolled back to ${target.id}.`);
}

async function confirmRollbackOrExit(): Promise<void> {
  const proceed = await confirm({ message: 'Proceed with rollback?' });
  if (isCancel(proceed) || !proceed) {
    cancel('Rollback cancelled.');
    process.exit(0);
  }
}

/** Say that a rollback was compared with a list that may no longer match the database. */
function warnSavedMigrations(binding: string): void {
  log.warn(
    `Void could not read D1 database ${binding}. It compared the deployment with the last saved list of migrations, which can be out of date.`,
  );
}

/** List migrations that the deployment may need and the database lacks, and ask. */
async function confirmMissingMigrations(missing: ReadonlyArray<string>): Promise<void> {
  log.warn(
    `The database doesn't list ${formatCount(missing.length, 'migration')} that this deployment may need:`,
  );
  for (const migration of missing) {
    log.message(`  ${dim('•')} ${migration}`);
  }
  log.message(
    dim('If their tables or columns are missing, requests that use them fail after the rollback.'),
  );
  await confirmRollbackOrExit();
}

/** List migrations the rollback will not revert and ask before continuing. */
async function confirmUnrevertedMigrations(
  migrationDiff: Array<string>,
  noun: 'deployment' | 'version',
  restoreFlag: string,
): Promise<void> {
  if (migrationDiff.length === 0) {
    return;
  }
  log.warn(
    `The current database has ${formatCount(migrationDiff.length, 'migration')} applied after this ${noun}:`,
  );
  for (const migration of migrationDiff) {
    log.message(`  ${dim('•')} ${migration}`);
  }
  log.message(
    dim(
      'Rolling back will NOT revert these migrations. The older code will run against the current schema.',
    ),
  );
  log.message(
    dim(
      `For D1, \`void db restore${restoreFlag} --bookmark <bookmark>\` undoes them with the restore point deploy printed before migrating. ` +
        'Restore points expire after 7 days on Workers Free and 30 days on Paid; undo older migrations with a new migration.',
    ),
  );
  await confirmRollbackOrExit();
}
