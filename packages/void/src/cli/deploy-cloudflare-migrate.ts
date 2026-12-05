import {
  canPreserveCloudflareTraffic,
  encodeCloudflareVersionMessage,
  readCloudflareTriggerConfig,
} from '@void/deploy-cloudflare';
import { runMySqlMigrations } from '../migrations/runner-mysql.ts';
import { runPgMigrations } from '../migrations/runner-pg.ts';
import {
  verifyGeneratedDeployConfig,
  verifyCloudflareDeployArtifact,
} from './deploy-artifact-validation.ts';
import { ensureCloudflareAuthSecret } from './deploy-cloudflare-auth.ts';
import type { CloudflareBuild } from './deploy-cloudflare-build.ts';
import { formatCloudflareActivationError } from './deploy-cloudflare-helpers.ts';
import type { CloudflareDeploySource, CloudflarePreflight } from './deploy-cloudflare-preflight.ts';
import { log } from './deploy-helpers.ts';
import { applyAndVerifyRemoteD1Migrations } from './deploy-migrations.ts';
import { CloudflareAuthSecretError } from './deploy-resources.ts';
import type { CloudflareDeployDeps } from './deploy-types.ts';
import type { CliLogger } from './log-file.ts';
import { getErrorMessage } from './output.ts';
import { readDeploymentPlatform } from './project.ts';
import { workersBuildsVersionSource } from './workers-builds.ts';
import type { WorkersBuildsContext } from './workers-builds.ts';
import { readWranglerPublishedTrafficSnapshot } from './wrangler.ts';

export type CloudflareMigration = Awaited<ReturnType<typeof prepareCloudflareWorkerMigrations>>;

type MigrationInput = {
  readonly root: string;
  readonly deps: CloudflareDeployDeps;
  readonly exit: (code: number) => never;
  readonly cliLog: CliLogger;
  readonly source: CloudflareDeploySource;
  readonly preflight: CloudflarePreflight;
  readonly build: CloudflareBuild;
  readonly skipMigrations?: boolean;
  readonly onD1Restore: (command: string) => void;
  readonly workersBuilds?: WorkersBuildsContext | null;
  /** A Preview reads Better Auth's secret from the Preview base config. */
  readonly preview?: boolean;
};

/** Verify the build and prepare migrations for the deploy's pre-upload check. */
export async function prepareCloudflareWorkerMigrations(input: MigrationInput): Promise<{
  workerWasMissingBeforeSecretProvisioning: boolean;
  initialAuthSecret: string | undefined;
  applyMigrations: (() => Promise<number>) | undefined;
  message: string;
}> {
  const { root, deps, exit, cliLog } = input;
  const { configPath, authEnabled, dialect } = input.source;
  const {
    accountId,
    workerName,
    verification,
    runWrangler,
    assertUploaderStillPinned,
    workersBuildsPlaceholderVersionId,
  } = input.preflight;
  const { migrations, d1MigrateToken, generatedConfigPath } = input.build;

  let workerWasMissingBeforeSecretProvisioning = false;
  let initialAuthSecret: string | undefined;
  const migrationHistory = input.skipMigrations
    ? null
    : migrations.map((migration) => migration.name);
  const message = encodeCloudflareVersionMessage(
    migrationHistory,
    {
      ...readCloudflareTriggerConfig(generatedConfigPath, configPath),
      ...(input.preflight.existingWorker ? { preserve: true } : {}),
    },
    { source: workersBuildsVersionSource(input.workersBuilds) },
  );

  // Activation would refuse this Worker anyway, so stop before the first remote change. A
  // Preview never changes production traffic.
  if (
    !input.preview &&
    input.preflight.existingWorker === null &&
    (authEnabled || (!input.skipMigrations && migrations.length > 0)) &&
    !(await canPreserveCloudflareTraffic({
      runWrangler,
      workerName,
      configPath: generatedConfigPath,
      sourceConfigPath: configPath,
      previousTrafficConfig: readWranglerPublishedTrafficSnapshot(configPath),
      ...(workersBuildsPlaceholderVersionId
        ? { adoptPlaceholderVersionId: workersBuildsPlaceholderVersionId }
        : {}),
    }))
  ) {
    log.error(
      formatCloudflareActivationError({
        ok: false,
        reason: 'traffic-preservation-unavailable',
        previousVersionId: null,
        rollback: 'not-needed',
      }),
    );
    return exit(1);
  }

  // Persistent Better Auth secret: adopted when present, otherwise generated once and verified,
  // before the first remote migration or upload.
  if (authEnabled && !input.preview) {
    // Without `secrets.required`, the next upload could drop a newly written secret.
    const inheritance = (deps.verifyDeployConfig ?? verifyGeneratedDeployConfig)(root, {
      ...verification,
      preparedConfigPath: input.build.preparedConfigPath,
    });
    if (!inheritance.ok) {
      log.error(
        [
          'deploy: the generated deploy config cannot preserve the Better Auth secret — refusing to deploy.',
          inheritance.reason,
        ]
          .filter(Boolean)
          .join('\n'),
      );
      return exit(1);
    }
    try {
      const authSecret = await (deps.ensureAuthSecret ?? ensureCloudflareAuthSecret)({
        root,
        configPath,
        accountId,
        workerName,
        runWrangler,
        beforeWranglerRun: assertUploaderStillPinned,
        ...(workersBuildsPlaceholderVersionId ? { replacesPlaceholder: true } : {}),
      });
      workerWasMissingBeforeSecretProvisioning = authSecret.workerWasMissing === true;
      initialAuthSecret = authSecret.candidateSecret;
      cliLog.info('cloudflare_auth_secret_ready', { created: authSecret.created });
    } catch (error) {
      if (error instanceof CloudflareAuthSecretError) {
        // The uploader check has already logged its own failure.
        if (error.reason !== 'uploader-changed') {
          log.error(error.message);
        }
        return exit(1);
      }
      throw error;
    }
  }

  verifyMigrationArtifact(input);

  if (input.skipMigrations) {
    log.info('Skipping database migrations.');
    cliLog.info('cloudflare_migrations_skipped');
  }

  return {
    workerWasMissingBeforeSecretProvisioning,
    initialAuthSecret,
    applyMigrations:
      !input.skipMigrations && (d1MigrateToken || (dialect !== 'sqlite' && migrations.length > 0))
        ? () => migrateCloudflareWorker(input)
        : undefined,
    message,
  };
}

function verifyMigrationArtifact(
  { root, preflight, build, deps, exit }: MigrationInput,
  generatedConfigPath = build.preparedConfigPath,
): void {
  if (
    !verifyCloudflareDeployArtifact(root, deps, {
      ...preflight.verification,
      requiredSecretNames: preflight.schemaFacts.requiredKeys,
      preparedConfigPath: generatedConfigPath,
    })
  ) {
    exit(1);
  }
}

async function migrateCloudflareWorker(input: MigrationInput): Promise<number> {
  const { root, deps, exit, cliLog } = input;
  const { configPath, dialect, migrationsDir } = input.source;
  const { runWrangler, assertUploaderStillPinned } = input.preflight;
  const { migrations, d1MigrateToken } = input.build;
  let appliedMigrations = 0;

  // Cloudflare never returns the Hyperdrive password, so the deploy environment provides the
  // production URL. A rerun skips migrations already recorded as finished. A failed PostgreSQL
  // file rolls back. A failed MySQL file rolls back its data changes, but MySQL commits DDL on
  // its own, so earlier statements of that file can stay applied.
  if (dialect !== 'sqlite' && migrations.length > 0) {
    const mysql = dialect === 'mysql';
    const label = mysql ? 'MySQL' : 'PostgreSQL';
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      log.error(`deploy: DATABASE_URL disappeared before ${label} migrations could run.`);
      return exit(1);
    }
    try {
      const applyMigrations = mysql
        ? (deps.applyMySqlMigrations ?? runMySqlMigrations)
        : (deps.applyPostgresMigrations ?? runPgMigrations);
      const applied = await applyMigrations(migrationsDir, databaseUrl);
      appliedMigrations = applied.length;
      cliLog.info(mysql ? 'cloudflare_mysql_migrations' : 'cloudflare_postgres_migrations', {
        applied: applied.length,
      });
      if (applied.length > 0) {
        log.step(`Applied ${applied.length} ${label} migration${applied.length === 1 ? '' : 's'}.`);
      }
    } catch (err) {
      log.error(`deploy: ${label} migrations failed — ${getErrorMessage(err)}`);
      return exit(1);
    }
  }

  const d1 = await applyAndVerifyRemoteD1Migrations(
    d1MigrateToken,
    configPath,
    runWrangler,
    assertUploaderStillPinned,
    input.preview
      ? 'preview'
      : readDeploymentPlatform(root) !== 'cloudflare'
        ? 'cloudflare-flag'
        : 'void',
  );
  if (!d1) {
    return exit(1);
  }
  if (d1.restoreCommand) {
    input.onD1Restore(d1.restoreCommand);
  }
  // Recheck the config selected for upload. The deploy pointer was resolved before migrations.
  verifyMigrationArtifact(input, input.build.generatedConfigPath);
  return appliedMigrations;
}
